'use strict';
/*
 * Engine tải nhiều part (segmented download) có resume.
 *
 * Nguyên lý (giống IDM):
 *  1. Probe: gửi GET với "Range: bytes=0-0".
 *     - 206 + Content-Range  -> server hỗ trợ resume, biết tổng kích thước.
 *     - 200                  -> không hỗ trợ Range: tải 1 luồng, không resume được.
 *  2. Chia file thành N segment [start, end]. Mỗi segment tải bằng 1 kết nối riêng
 *     với header "Range: bytes=<vị trí hiện tại>-<end>".
 *  3. Dữ liệu được gom thành khối ~1 MB rồi ghi xuống IndexedDB kèm offset.
 *     Vị trí đã ghi (seg.pos) được lưu lại -> tắt trình duyệt vẫn resume được.
 *  4. Chia part động: khi 1 kết nối xong sớm, nó "cắt đôi" phần còn lại của segment
 *     lớn nhất đang tải và nhận nửa sau -> các kết nối luôn bận cho tới cuối.
 *  5. Mất kết nối -> thử lại từ đúng byte đang dở (exponential backoff).
 *  6. Xong hết -> đọc các khối theo offset, ghép thành 1 Blob và lưu bằng
 *     downloads API của trình duyệt (saveBlob do bên ngoài truyền vào).
 *
 * File này không gọi trực tiếp API "browser.*" để có thể test bằng Node.
 */

const FLUSH_BYTES = 1024 * 1024;        // gom dữ liệu thành khối 1 MB trước khi ghi
const MIN_SEGMENT = 1024 * 1024;        // segment ban đầu không nhỏ hơn 1 MB
const MIN_SPLIT_REMAIN = 1024 * 1024;   // chỉ cắt đôi segment còn >= 1 MB
const SAVE_THROTTLE_MS = 1000;
const ACTIVE_STATUSES = new Set(['probing', 'downloading', 'assembling']);

class HttpError extends Error {
  constructor(message, fatal) {
    super(message);
    this.fatal = !!fatal; // lỗi không nên thử lại (403, 404, file đã đổi...)
  }
}

class DownloadManager {
  /**
   * @param {object} deps
   * @param {object} deps.db        - giao diện như DB trong db.js
   * @param {object} deps.settings  - object settings (đọc trực tiếp, có thể thay đổi lúc chạy)
   * @param {function} deps.saveBlob - async (task, blob) => id; resolve khi đã lưu xong file
   * @param {function} [deps.fetch]
   * @param {function} [deps.onEvent] - ({type:'completed'|'error', task})
   */
  constructor({ db, settings, saveBlob, fetch: fetchImpl, onEvent }) {
    this.db = db;
    this.settings = settings;
    this.saveBlob = saveBlob;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.onEvent = onEvent || (() => {});
    this.tasks = new Map();       // id -> task (được lưu DB)
    this.rts = new Map();         // id -> runtime của lần chạy hiện tại
    this.runs = new Map();        // id -> Promise của lần chạy hiện tại
    this.saveTimers = new Map();
    this.changeListeners = new Set();
    this.referrers = new Map();   // url -> referrer (main.js chèn header Referer)
    this.ticker = null;
  }

  /* ------------------------------------------------------------ lifecycle */

  async init() {
    const all = await this.db.getAllTasks();
    for (const t of all) {
      // trình duyệt bị tắt giữa chừng -> đưa về paused, người dùng bấm tiếp tục
      if (ACTIVE_STATUSES.has(t.status)) t.status = 'paused';
      for (const s of t.segments || []) s.received = s.pos;
      this.tasks.set(t.id, t);
      if (t.referrer) this.referrers.set(t.url, t.referrer);
    }
    this.ticker = setInterval(() => this.tick(), 1000);
    this.pump();
  }

  stop() {
    clearInterval(this.ticker);
    for (const t of this.saveTimers.values()) clearTimeout(t);
    for (const rt of this.rts.values()) this.abortRt(rt, true);
  }

  /** Tính tốc độ mỗi giây (trung bình trượt). */
  tick() {
    let any = false;
    for (const [id, rt] of this.rts) {
      const t = this.tasks.get(id);
      if (!t || t.status !== 'downloading') { rt.speed = 0; continue; }
      rt.speed = rt.speed ? rt.speed * 0.6 + rt.bytes * 0.4 : rt.bytes;
      rt.bytes = 0;
      any = true;
    }
    if (any) this.changed();
  }

  onChange(fn) {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  changed() {
    for (const fn of this.changeListeners) {
      try { fn(); } catch (e) { console.error(e); }
    }
  }

  /* ------------------------------------------------------------ public API */

  async add({ url, referrer = '', filename = '', connections } = {}) {
    url = String(url || '').trim();
    let parsed;
    try { parsed = new URL(url); } catch (_) { throw new Error('URL không hợp lệ'); }
    if (!/^https?:$/.test(parsed.protocol)) throw new Error('Chỉ hỗ trợ link http/https');
    const conn = Math.round(Number(connections) || Number(this.settings.connections) || 8);
    const task = {
      id: uuid(),
      url,
      referrer: referrer || '',
      filename: filename ? sanitizeFilename(filename) : '',
      size: null,
      resumable: false,
      probed: false,
      mime: '',
      etag: '',
      lastModified: '',
      status: 'queued',
      segments: [],
      nextSegId: 0,
      connections: Math.min(32, Math.max(1, conn)),
      createdAt: Date.now(),
      completedAt: null,
      error: null,
    };
    if (task.referrer) this.referrers.set(task.url, task.referrer);
    this.tasks.set(task.id, task);
    await this.save(task);
    this.changed();
    this.pump();
    return task.id;
  }

  async pause(id) {
    const t = this.tasks.get(id);
    if (!t) return;
    if (t.status === 'queued') {
      t.status = 'paused';
    } else if (t.status === 'probing' || t.status === 'downloading') {
      const rt = this.rts.get(id);
      if (rt) this.abortRt(rt, true);
      t.status = 'paused';
    } else {
      return;
    }
    await this.save(t);
    this.changed();
    this.pump();
  }

  async resume(id) {
    const t = this.tasks.get(id);
    if (!t || (t.status !== 'paused' && t.status !== 'error')) return;
    t.status = 'queued';
    t.error = null;
    await this.save(t);
    this.changed();
    this.pump();
  }

  /** Xoá dữ liệu đã tải và tải lại từ đầu. */
  async restart(id) {
    const t = this.tasks.get(id);
    if (!t || t.status === 'assembling') return;
    await this.pause(id);
    await this.waitIdle(id);
    await this.db.deleteChunks(id);
    Object.assign(t, {
      probed: false, size: null, resumable: false, segments: [], nextSegId: 0,
      etag: '', lastModified: '', error: null, completedAt: null, status: 'queued',
    });
    await this.save(t);
    this.changed();
    this.pump();
  }

  /** Huỷ + xoá khỏi danh sách (file đã lưu trên đĩa không bị xoá). */
  async remove(id) {
    const t = this.tasks.get(id);
    if (!t) return;
    await this.pause(id);
    await this.waitIdle(id);
    clearTimeout(this.saveTimers.get(id));
    this.saveTimers.delete(id);
    this.tasks.delete(id);
    this.rts.delete(id);
    this.referrers.delete(t.url);
    await this.db.deleteChunks(id);
    await this.db.deleteTask(id);
    this.changed();
  }

  async pauseAll() {
    for (const t of [...this.tasks.values()]) await this.pause(t.id);
  }

  async resumeAll() {
    for (const t of [...this.tasks.values()]) if (t.status === 'paused') await this.resume(t.id);
  }

  async clearCompleted() {
    for (const t of [...this.tasks.values()]) if (t.status === 'completed') await this.remove(t.id);
  }

  async waitIdle(id) {
    const p = this.runs.get(id);
    if (p) await p;
  }

  /* ------------------------------------------------------------ view */

  downloaded(t) {
    let n = 0;
    for (const s of t.segments) n += Math.max(0, (s.received ?? s.pos) - s.start);
    return n;
  }

  view(t) {
    const rt = this.rts.get(t.id);
    return {
      id: t.id,
      url: t.url,
      filename: t.filename || filenameFromUrl(t.url) || 'download',
      size: t.size,
      downloaded: t.status === 'completed' ? t.size : this.downloaded(t),
      status: t.status,
      error: t.error,
      resumable: t.resumable,
      probed: t.probed,
      connections: t.connections,
      activeConnections: t.segments.filter((s) => s.active).length,
      speed: rt && t.status === 'downloading' ? Math.round(rt.speed) : 0,
      segments: t.segments.map((s) => ({
        start: s.start, end: s.end, received: s.received ?? s.pos, done: s.done, active: !!s.active,
      })),
      createdAt: t.createdAt,
      completedAt: t.completedAt,
      browserDownloadId: t.browserDownloadId ?? null,
    };
  }

  snapshot() {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt).map((t) => this.view(t));
  }

  /* ------------------------------------------------------------ persistence */

  serialize(t) {
    return {
      ...t,
      segments: t.segments.map(({ id, start, end, pos, done }) => ({ id, start, end, pos, done })),
    };
  }

  async save(t) {
    clearTimeout(this.saveTimers.get(t.id));
    this.saveTimers.delete(t.id);
    if (!this.tasks.has(t.id)) return;
    await this.db.putTask(this.serialize(t));
  }

  scheduleSave(t) {
    if (this.saveTimers.has(t.id)) return;
    this.saveTimers.set(t.id, setTimeout(() => {
      this.saveTimers.delete(t.id);
      this.save(t).catch((e) => console.error('save failed', e));
    }, SAVE_THROTTLE_MS));
  }

  /* ------------------------------------------------------------ scheduling */

  pump() {
    const all = [...this.tasks.values()];
    let active = all.filter((t) => ACTIVE_STATUSES.has(t.status)).length;
    const queued = all.filter((t) => t.status === 'queued').sort((a, b) => a.createdAt - b.createdAt);
    const max = Math.max(1, Number(this.settings.maxConcurrent) || 1);
    for (const t of queued) {
      if (active >= max) break;
      active++;
      this.launch(t);
    }
  }

  launch(t) {
    t.status = t.probed ? 'downloading' : 'probing';
    t.error = null;
    const rt = { stopped: false, failed: null, controllers: new Set(), bytes: 0, speed: 0 };
    this.rts.set(t.id, rt);
    // đợi lần chạy trước (nếu đang dọn dẹp) xong hẳn rồi mới chạy -> không ghi chồng dữ liệu
    const prev = this.runs.get(t.id) || Promise.resolve();
    const run = prev.then(() => this.run(t, rt)).catch((e) => console.error(e));
    this.runs.set(t.id, run);
    run.then(() => { if (this.runs.get(t.id) === run) this.runs.delete(t.id); });
    this.changed();
  }

  abortRt(rt, stopped) {
    if (stopped) rt.stopped = true;
    for (const c of rt.controllers) c.abort();
  }

  async run(t, rt) {
    try {
      if (rt.stopped) return;
      if (!t.probed) {
        t.status = 'probing';
        this.changed();
        await this.probe(t, rt);
        if (rt.stopped) return;
      }
      t.status = 'downloading';
      this.changed();

      const allDone = t.segments.length > 0 && t.segments.every((s) => s.done);
      if (!allDone) {
        if (!t.resumable) {
          // không resume được -> luôn tải lại từ đầu bằng 1 kết nối
          await this.db.deleteChunks(t.id);
          const end = t.size != null ? t.size - 1 : null;
          t.segments = [{ id: 0, start: 0, end, pos: 0, done: end === -1 }];
          t.nextSegId = 1;
        } else if (!t.segments.length) {
          this.plan(t);
        }
      }
      for (const s of t.segments) { s.received = s.pos; s.active = false; }
      await this.save(t);

      await this.download(t, rt);
      if (rt.stopped) return;
      if (rt.failed) throw rt.failed;
      if (t.segments.some((s) => !s.done)) throw new Error('Tải chưa hoàn tất');

      await this.assemble(t, rt);
    } catch (e) {
      if (rt.stopped) return;
      t.status = 'error';
      t.error = errorMessage(e);
      this.onEvent({ type: 'error', task: t });
    } finally {
      this.abortRt(rt, false);
      for (const s of t.segments) s.active = false;
      await this.save(t).catch(() => {});
      this.changed();
      this.pump();
    }
  }

  /* ------------------------------------------------------------ probe */

  async probe(t, rt) {
    const ctrl = new AbortController();
    rt.controllers.add(ctrl);
    try {
      const resp = await this.fetch(t.url, {
        headers: { Range: 'bytes=0-0' },
        credentials: 'include',
        cache: 'no-store',
        signal: ctrl.signal,
      });
      const h = resp.headers;
      const encoding = (h.get('content-encoding') || 'identity').toLowerCase();
      const encoded = encoding !== 'identity';

      if (resp.status === 206) {
        const cr = parseContentRange(h.get('content-range'));
        t.size = cr ? cr.total : null;
        t.resumable = t.size != null && t.size > 0 && !encoded;
      } else if (resp.status === 416) {
        const cr = parseContentRange(h.get('content-range'));
        t.size = cr && cr.total === 0 ? 0 : null;
        t.resumable = false;
      } else if (resp.ok) {
        const len = h.get('content-length');
        t.size = len != null && !encoded ? Number(len) : null;
        t.resumable = false;
      } else {
        throw new HttpError(`HTTP ${resp.status} ${resp.statusText || ''}`.trim(), true);
      }
      t.etag = h.get('etag') || '';
      t.lastModified = h.get('last-modified') || '';
      t.mime = (h.get('content-type') || '').split(';')[0].trim();
      if (!t.filename) {
        t.filename = sanitizeFilename(
          filenameFromDisposition(h.get('content-disposition')) ||
          filenameFromUrl(resp.url || t.url) ||
          filenameFromUrl(t.url),
        );
      }
      t.probed = true;
    } finally {
      rt.controllers.delete(ctrl);
      ctrl.abort(); // chỉ cần header, huỷ phần body
    }
  }

  /* ------------------------------------------------------------ segments */

  plan(t) {
    const n = Math.max(1, Math.min(t.connections, Math.ceil(t.size / MIN_SEGMENT)));
    const base = Math.floor(t.size / n);
    t.segments = [];
    for (let i = 0; i < n; i++) {
      const start = i * base;
      const end = i === n - 1 ? t.size - 1 : start + base - 1;
      t.segments.push({ id: i, start, end, pos: start, done: false });
    }
    t.nextSegId = n;
  }

  /** Cắt đôi phần còn lại của segment đang tải lớn nhất, trả về nửa sau. */
  split(t) {
    let best = null;
    let bestRemain = 0;
    for (const s of t.segments) {
      if (s.done || s.end == null) continue;
      const remain = s.end - s.received + 1;
      if (remain > bestRemain) { best = s; bestRemain = remain; }
    }
    if (!best || bestRemain < MIN_SPLIT_REMAIN) return null;
    const mid = best.received + Math.floor(bestRemain / 2);
    const seg = { id: t.nextSegId++, start: mid, end: best.end, pos: mid, received: mid, done: false, active: false };
    best.end = mid - 1; // kết nối của "best" sẽ tự dừng khi tới byte này
    t.segments.push(seg);
    t.segments.sort((a, b) => a.start - b.start);
    this.scheduleSave(t);
    return seg;
  }

  async download(t, rt) {
    const workers = t.resumable ? t.connections : 1;
    const worker = async () => {
      while (!rt.stopped && !rt.failed) {
        let seg = t.segments.find((s) => !s.done && !s.active);
        if (!seg && t.resumable) seg = this.split(t);
        if (!seg) return;
        seg.active = true;
        try {
          await this.runSegment(t, seg, rt);
        } catch (e) {
          if (!rt.failed && !rt.stopped) {
            rt.failed = e;
            this.abortRt(rt, false); // 1 part lỗi hẳn -> dừng cả task
          }
          return;
        } finally {
          seg.active = false;
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
  }

  async runSegment(t, seg, rt) {
    let attempt = 0;
    for (;;) {
      if (rt.stopped || rt.failed) return;
      if (seg.end != null && seg.received > seg.end) { seg.done = true; return; }
      const before = seg.received;
      try {
        await this.fetchSegment(t, seg, rt);
        if (seg.done || rt.stopped || rt.failed) return;
        throw new Error('Kết nối bị đóng trước khi tải xong');
      } catch (e) {
        if (rt.stopped || rt.failed) return;
        if (e.fatal || !t.resumable) throw e;
        if (seg.received > before) attempt = 0; // có tiến triển -> reset bộ đếm
        attempt++;
        if (attempt > (Number(this.settings.retries) || 0)) throw e;
        await sleep(Math.min(1000 * 2 ** (attempt - 1), 15000));
      }
    }
  }

  async fetchSegment(t, seg, rt) {
    const ctrl = new AbortController();
    rt.controllers.add(ctrl);
    seg.received = seg.pos;
    let flushed = seg.pos; // offset của byte đầu tiên trong buffer
    const parts = [];
    let bufBytes = 0;

    const flush = async () => {
      if (!bufBytes) return;
      const blob = new Blob(parts);
      const offset = flushed;
      const n = bufBytes;
      parts.length = 0;
      bufBytes = 0;
      flushed += n;
      await this.db.addChunk({ taskId: t.id, offset, size: n, blob });
      seg.pos = offset + n;
      this.scheduleSave(t);
    };

    const headers = {};
    if (t.resumable) {
      headers.Range = `bytes=${seg.received}-${seg.end}`;
      // If-Range: file trên server đổi -> server trả 200 thay vì 206 -> phát hiện được
      if (t.etag && !t.etag.startsWith('W/')) headers['If-Range'] = t.etag;
      else if (t.lastModified) headers['If-Range'] = t.lastModified;
    }

    try {
      const resp = await this.fetch(t.url, {
        headers, credentials: 'include', cache: 'no-store', signal: ctrl.signal,
      });
      if (t.resumable) {
        if (resp.status === 200) throw new HttpError('File trên server đã thay đổi – cần tải lại từ đầu', true);
        if (resp.status !== 206) {
          const retryable = resp.status >= 500 || resp.status === 408 || resp.status === 429;
          throw new HttpError(`HTTP ${resp.status} ${resp.statusText || ''}`.trim(), !retryable);
        }
        const cr = parseContentRange(resp.headers.get('content-range'));
        if (cr && (cr.start !== seg.received || (cr.total != null && cr.total !== t.size))) {
          throw new HttpError('Server trả về sai đoạn dữ liệu (Content-Range không khớp)', true);
        }
      } else if (!resp.ok) {
        throw new HttpError(`HTTP ${resp.status} ${resp.statusText || ''}`.trim(), resp.status < 500);
      }

      const reader = resp.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let chunk = value;
        if (seg.end != null) {
          const remain = seg.end - seg.received + 1; // seg.end có thể bị thu nhỏ do split()
          if (remain <= 0) break;
          if (chunk.byteLength > remain) chunk = chunk.subarray(0, remain);
        }
        parts.push(chunk);
        bufBytes += chunk.byteLength;
        seg.received += chunk.byteLength;
        rt.bytes += chunk.byteLength;
        if (bufBytes >= FLUSH_BYTES) await flush();
        if (seg.end != null && seg.received > seg.end) break;
      }

      if (seg.end == null) {
        // không biết trước kích thước: stream kết thúc = xong
        await flush();
        t.size = seg.received;
        seg.end = seg.received - 1;
        seg.done = true;
      } else if (seg.received > seg.end) {
        await flush();
        seg.done = true;
      }
    } finally {
      rt.controllers.delete(ctrl);
      ctrl.abort(); // đóng kết nối nếu dừng sớm
      try {
        await flush(); // dữ liệu đã nhận vẫn hợp lệ -> lưu lại để resume
      } catch (e) {
        console.error('flush failed', e);
      }
    }
  }

  /* ------------------------------------------------------------ assemble */

  async assemble(t, rt) {
    t.status = 'assembling';
    this.changed();
    const chunks = await this.db.getChunks(t.id);
    chunks.sort((a, b) => a.offset - b.offset || b.size - a.size);
    const parts = [];
    let pos = 0;
    for (const c of chunks) {
      const end = c.offset + c.size;
      if (end <= pos) continue; // trùng lặp (có thể xảy ra nếu bị tắt ngang lúc ghi)
      if (c.offset > pos) throw new Error(`Thiếu dữ liệu tại byte ${pos} – hãy tải lại từ đầu`);
      parts.push(c.offset < pos ? c.blob.slice(pos - c.offset) : c.blob);
      pos = end;
    }
    if (t.size != null && pos !== t.size) {
      throw new Error(`Kích thước không khớp (${pos}/${t.size}) – hãy tải lại từ đầu`);
    }
    const blob = new Blob(parts, { type: t.mime || 'application/octet-stream' });
    const id = await this.saveBlob(t, blob);
    t.browserDownloadId = id;
    t.size = pos;
    t.status = 'completed';
    t.completedAt = Date.now();
    await this.db.deleteChunks(t.id);
    this.onEvent({ type: 'completed', task: t });
  }
}
