// Chạy: node --test test/
// Test engine bằng HTTP server thật + DB giả trong bộ nhớ (cùng interface với db.js).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const code = ['util.js', 'engine.js']
  .map((f) => fs.readFileSync(path.join(root, 'src/background', f), 'utf8'))
  .join('\n;\n');

function loadEngine() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch, Blob, URL, AbortController, TextDecoder, crypto: globalThis.crypto,
  });
  return vm.runInContext(code + '\n;({ DownloadManager, sanitizeFilename, filenameFromDisposition, parseContentRange })', ctx);
}

/* ------------------------------------------------------------- memory DB */

function memoryDB() {
  const tasks = new Map();
  const chunks = new Map();
  let key = 0;
  const clone = (o) => structuredClone(o);
  return {
    tasks, chunks,
    async putTask(t) { tasks.set(t.id, clone(t)); },
    async deleteTask(id) { tasks.delete(id); },
    async getAllTasks() { return [...tasks.values()].map(clone); },
    async addChunk(c) { chunks.set(++key, { ...c }); },
    async getChunks(taskId) { return [...chunks.values()].filter((c) => c.taskId === taskId); },
    async deleteChunks(taskId) { for (const [k, c] of chunks) if (c.taskId === taskId) chunks.delete(k); },
  };
}

/* ------------------------------------------------------------- server */

function startServer() {
  const files = new Map(); // path -> {data, etag, ranges, throttle, flaky}
  const stats = { requests: 0, bytesSent: 0, rangeRequests: [] };
  const server = http.createServer((req, res) => {
    stats.requests++;
    const f = files.get(req.url.split('?')[0]);
    if (!f) { res.writeHead(404); res.end(); return; }
    if (f.requireReferer && req.headers.referer !== f.requireReferer) { res.writeHead(403); res.end(); return; }
    const size = f.data.length;
    const headers = {
      'Content-Type': 'application/octet-stream',
      ETag: f.etag,
      'Content-Disposition': f.disposition || 'attachment',
    };
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = req.headers.range;
    const ifRange = req.headers['if-range'];
    if (f.ranges && range && (!ifRange || ifRange === f.etag)) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      headers['Accept-Ranges'] = 'bytes';
      stats.rangeRequests.push([start, end]);
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    let pos = start;
    const CH = 64 * 1024;
    const delay = f.slowStart && start === 0 ? f.slowStart : f.throttle;
    const pump = () => {
      while (pos <= end) {
        if (f.flaky && Math.random() < f.flaky && pos > start) { res.destroy(); return; }
        const n = Math.min(CH, end - pos + 1);
        const ok = res.write(f.data.subarray(pos, pos + n));
        pos += n;
        stats.bytesSent += n;
        if (delay) { setTimeout(pump, delay); return; }
        if (!ok) { res.once('drain', pump); return; }
      }
      res.end();
    };
    pump();
    res.on('close', () => { pos = end + 1; });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, files, stats, base, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) });
    });
  });
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const managers = [];
afterEach(() => { while (managers.length) managers.pop().stop(); });

function makeManager(db, opts = {}) {
  const { DownloadManager } = loadEngine();
  const saved = [];
  const settings = { connections: 8, maxConcurrent: 3, retries: 5, ...opts.settings };
  const m = new DownloadManager({
    db,
    settings,
    async saveBlob(task, blob) {
      saved.push({ task: { ...task }, data: Buffer.from(await blob.arrayBuffer()) });
      return saved.length;
    },
    fetch: opts.fetch,
  });
  managers.push(m);
  return { m, saved, settings };
}

function waitFor(m, id, statuses, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const check = () => {
      const t = m.tasks.get(id);
      if (t && statuses.includes(t.status)) { off(); clearTimeout(timer); resolve(t); }
    };
    const off = m.onChange(check);
    const timer = setTimeout(() => { off(); reject(new Error(`timeout, status=${m.tasks.get(id)?.status} err=${m.tasks.get(id)?.error}`)); }, timeout);
    check();
  });
}

const until = async (fn, timeout = 10000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeout) throw new Error('until timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/* ------------------------------------------------------------- tests */

test('helpers', () => {
  const { sanitizeFilename, filenameFromDisposition, parseContentRange } = loadEngine();
  assert.equal(sanitizeFilename('a/b:c*?.zip'), 'a_b_c__.zip');
  assert.equal(sanitizeFilename('  ..hidden. '), 'hidden');
  assert.equal(sanitizeFilename('CON.txt'), '_CON.txt');
  assert.equal(filenameFromDisposition(`attachment; filename*=UTF-8''T%E1%BA%A3i%20v%E1%BB%81.zip`), 'Tải về.zip');
  assert.equal(filenameFromDisposition('attachment; filename="x \\"y\\".bin"'), 'x "y".bin');
  // UTF-8 bị đọc thành latin1 trong header
  const latin1 = Buffer.from('Tải.zip', 'utf8').toString('latin1');
  assert.equal(filenameFromDisposition(`attachment; filename="${latin1}"`), 'Tải.zip');
  assert.equal(parseContentRange('bytes 0-0/1234').total, 1234);
  assert.equal(parseContentRange('bytes */99').total, 99);
});

test('tải nhiều part, ghép đúng dữ liệu, có chia part động', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const data = crypto.randomBytes(12 * 1024 * 1024 + 12345);
  srv.files.set('/big.bin', { data, etag: '"v1"', ranges: true, slowStart: 15, disposition: `attachment; filename="big file.bin"` });
  const db = memoryDB();
  const { m, saved } = makeManager(db, { settings: { connections: 6 } });
  await m.init();
  const id = await m.add({ url: srv.base + '/big.bin' });
  const t = await waitFor(m, id, ['completed', 'error']);
  assert.equal(t.status, 'completed', t.error);
  assert.equal(saved[0].task.filename, 'big file.bin');
  assert.equal(sha(saved[0].data), sha(data));
  assert.ok(t.segments.length > 6, `chia part động: ${t.segments.length} segment`);
  assert.equal(db.chunks.size, 0, 'dọn dữ liệu tạm sau khi xong');
  m.stop();
});

test('pause / resume không tải lại phần đã có', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const data = crypto.randomBytes(8 * 1024 * 1024);
  srv.files.set('/f.bin', { data, etag: '"v1"', ranges: true, throttle: 2 });
  const db = memoryDB();
  const { m, saved } = makeManager(db, { settings: { connections: 4 } });
  await m.init();
  const id = await m.add({ url: srv.base + '/f.bin' });
  await until(() => m.downloaded(m.tasks.get(id)) > 3 * 1024 * 1024);
  await m.pause(id);
  await m.waitIdle(id);
  const t1 = m.tasks.get(id);
  assert.equal(t1.status, 'paused');
  const have = t1.segments.reduce((a, s) => a + (s.pos - s.start), 0);
  assert.ok(have > 2 * 1024 * 1024, 'đã lưu dữ liệu khi pause');
  const sentBefore = srv.stats.bytesSent;
  await m.resume(id);
  const t = await waitFor(m, id, ['completed', 'error']);
  assert.equal(t.status, 'completed', t.error);
  assert.equal(sha(saved[0].data), sha(data));
  const sentAfter = srv.stats.bytesSent - sentBefore;
  assert.ok(sentAfter <= data.length - have + 1024 * 1024, `chỉ tải phần còn thiếu (${sentAfter} bytes)`);
  m.stop();
});

test('resume sau khi "tắt trình duyệt" (tạo manager mới từ DB)', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const data = crypto.randomBytes(6 * 1024 * 1024 + 7);
  srv.files.set('/r.bin', { data, etag: '"v1"', ranges: true, throttle: 2 });
  const db = memoryDB();
  const a = makeManager(db, { settings: { connections: 4 } });
  await a.m.init();
  const id = await a.m.add({ url: srv.base + '/r.bin' });
  await until(() => a.m.downloaded(a.m.tasks.get(id)) > 2 * 1024 * 1024);
  // tắt đột ngột: không pause, chỉ ghi lại trạng thái hiện có trong DB
  await a.m.save(a.m.tasks.get(id));
  const snapshot = memoryDB();
  for (const [k, v] of db.tasks) snapshot.tasks.set(k, structuredClone(v));
  for (const v of db.chunks.values()) await snapshot.addChunk(v);
  a.m.stop();
  await a.m.waitIdle(id);

  const b = makeManager(snapshot, { settings: { connections: 4 } });
  await b.m.init();
  assert.equal(b.m.tasks.get(id).status, 'paused');
  await b.m.resume(id);
  const t = await waitFor(b.m, id, ['completed', 'error']);
  assert.equal(t.status, 'completed', t.error);
  assert.equal(sha(b.saved[0].data), sha(data));
  b.m.stop();
});

test('server không hỗ trợ Range -> 1 kết nối, vẫn tải đúng', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const data = crypto.randomBytes(3 * 1024 * 1024 + 1);
  srv.files.set('/norange.bin', { data, etag: '"v1"', ranges: false });
  const db = memoryDB();
  const { m, saved } = makeManager(db);
  await m.init();
  const id = await m.add({ url: srv.base + '/norange.bin' });
  const t = await waitFor(m, id, ['completed', 'error']);
  assert.equal(t.status, 'completed', t.error);
  assert.equal(t.resumable, false);
  assert.equal(t.segments.length, 1);
  assert.equal(sha(saved[0].data), sha(data));
  m.stop();
});

test('kết nối chập chờn -> tự thử lại và vẫn đúng dữ liệu', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const data = crypto.randomBytes(5 * 1024 * 1024);
  srv.files.set('/flaky.bin', { data, etag: '"v1"', ranges: true, flaky: 0.02 });
  const db = memoryDB();
  const { m, saved } = makeManager(db, { settings: { connections: 4, retries: 50 } });
  await m.init();
  const id = await m.add({ url: srv.base + '/flaky.bin' });
  const t = await waitFor(m, id, ['completed', 'error'], 60000);
  assert.equal(t.status, 'completed', t.error);
  assert.equal(sha(saved[0].data), sha(data));
  m.stop();
});

test('file trên server bị thay đổi khi resume -> báo lỗi, tải lại từ đầu thì đúng', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const data = crypto.randomBytes(6 * 1024 * 1024);
  const file = { data, etag: '"v1"', ranges: true, throttle: 2 };
  srv.files.set('/c.bin', file);
  const db = memoryDB();
  const { m, saved } = makeManager(db, { settings: { connections: 3 } });
  await m.init();
  const id = await m.add({ url: srv.base + '/c.bin' });
  await until(() => m.downloaded(m.tasks.get(id)) > 1024 * 1024);
  await m.pause(id);
  await m.waitIdle(id);
  const data2 = crypto.randomBytes(6 * 1024 * 1024);
  file.data = data2;
  file.etag = '"v2"';
  file.throttle = 0;
  await m.resume(id);
  let t = await waitFor(m, id, ['completed', 'error']);
  assert.equal(t.status, 'error');
  assert.match(t.error, /thay đổi/);
  await m.restart(id);
  t = await waitFor(m, id, ['completed', 'error']);
  assert.equal(t.status, 'completed', t.error);
  assert.equal(sha(saved[0].data), sha(data2));
  m.stop();
});

test('404 -> lỗi ngay, không thử lại', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const db = memoryDB();
  const { m } = makeManager(db);
  await m.init();
  const id = await m.add({ url: srv.base + '/missing' });
  const t = await waitFor(m, id, ['completed', 'error']);
  assert.equal(t.status, 'error');
  assert.match(t.error, /404/);
  m.stop();
});

test('giới hạn số file tải cùng lúc', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  const data = crypto.randomBytes(2 * 1024 * 1024);
  srv.files.set('/q.bin', { data, etag: '"v1"', ranges: true, throttle: 3 });
  const db = memoryDB();
  const { m, saved } = makeManager(db, { settings: { maxConcurrent: 2, connections: 2 } });
  await m.init();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await m.add({ url: `${srv.base}/q.bin?${i}` }));
  let maxActive = 0;
  const off = m.onChange(() => {
    const n = [...m.tasks.values()].filter((t) => ['probing', 'downloading', 'assembling'].includes(t.status)).length;
    maxActive = Math.max(maxActive, n);
  });
  for (const id of ids) await waitFor(m, id, ['completed', 'error'], 30000);
  off();
  assert.equal(maxActive, 2);
  assert.equal(saved.length, 4);
  for (const s of saved) assert.equal(sha(s.data), sha(data));
  m.stop();
});

test('file rỗng', async (ctx) => {
  const srv = await startServer();
  ctx.after(() => srv.close());
  srv.files.set('/empty', { data: Buffer.alloc(0), etag: '"e"', ranges: true });
  const db = memoryDB();
  const { m, saved } = makeManager(db);
  await m.init();
  const id = await m.add({ url: srv.base + '/empty' });
  const t = await waitFor(m, id, ['completed', 'error']);
  assert.equal(t.status, 'completed', t.error);
  assert.equal(saved[0].data.length, 0);
  m.stop();
});
