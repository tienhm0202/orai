'use strict';

const $ = (id) => document.getElementById(id);
const isTab = new URLSearchParams(location.search).has('tab');
if (isTab) document.body.classList.add('tab');

const STATUS_TEXT = {
  queued: 'Đang chờ', probing: 'Đang kết nối', downloading: 'Đang tải', assembling: 'Đang ghép file',
  paused: 'Tạm dừng', error: 'Lỗi', completed: 'Hoàn tất',
};

function fmtBytes(n) {
  if (n == null || isNaN(n)) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 100 ? 1 : 0)} ${u[i]}`;
}

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

const send = (cmd, extra = {}) => browser.runtime.sendMessage({ cmd, ...extra });

/* ---------------------------------------------------------------- render */

const items = new Map(); // id -> element
let settings = {};

function renderBar(el, t) {
  const bar = el.querySelector('.bar');
  const inner = el.querySelector('.bar-inner');
  const known = t.size != null && t.size > 0;
  bar.classList.toggle('indeterminate', !known && (t.status === 'downloading' || t.status === 'probing'));
  if (!known) {
    inner.innerHTML = '';
    if (t.status === 'completed') inner.style.background = 'var(--seg-done)';
    return;
  }
  inner.style.background = '';
  const frag = document.createDocumentFragment();
  t.segments.forEach((s, i) => {
    const left = (s.start / t.size) * 100;
    const width = (Math.max(0, s.received - s.start) / t.size) * 100;
    const seg = document.createElement('div');
    seg.className = 'seg ' + (t.status === 'completed' || s.done ? 'done' : i % 2 ? 'b' : 'a');
    seg.style.left = left + '%';
    seg.style.width = width + '%';
    frag.appendChild(seg);
    if (i > 0) {
      const gap = document.createElement('div');
      gap.className = 'seg-gap';
      gap.style.left = left + '%';
      frag.appendChild(gap);
    }
  });
  inner.replaceChildren(frag);
}

function button(label, title, onClick) {
  const b = document.createElement('button');
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function renderActions(el, t) {
  const box = el.querySelector('.actions');
  const key = t.status + (t.browserDownloadId != null);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  const btns = [];
  const id = t.id;
  switch (t.status) {
    case 'queued':
      btns.push(button('⏸', 'Tạm dừng', () => send('pause', { id })));
      btns.push(button('✕', 'Huỷ', () => send('remove', { id })));
      break;
    case 'probing':
    case 'downloading':
      btns.push(button('⏸', 'Tạm dừng', () => send('pause', { id })));
      btns.push(button('✕', 'Huỷ và xoá dữ liệu', () => send('remove', { id })));
      break;
    case 'paused':
      btns.push(button('▶', 'Tiếp tục', () => send('resume', { id })));
      btns.push(button('✕', 'Huỷ và xoá dữ liệu', () => send('remove', { id })));
      break;
    case 'error':
      btns.push(button('↻', 'Thử lại (tiếp tục từ chỗ dở)', () => send('resume', { id })));
      btns.push(button('⟲', 'Tải lại từ đầu', () => send('restart', { id })));
      btns.push(button('🦊', 'Để Firefox tự tải link này', () => send('browserDownload', { id })));
      btns.push(button('✕', 'Xoá', () => send('remove', { id })));
      break;
    case 'completed':
      if (t.browserDownloadId != null) {
        // downloads.open cần được gọi trực tiếp từ thao tác của người dùng -> gọi ngay tại popup
        btns.push(button('Mở', 'Mở file', () => browser.downloads.open(t.browserDownloadId).catch(alertErr)));
        btns.push(button('📁', 'Mở thư mục chứa file', () => browser.downloads.show(t.browserDownloadId).catch(alertErr)));
      }
      btns.push(button('✕', 'Xoá khỏi danh sách (không xoá file)', () => send('remove', { id })));
      break;
    default:
      break;
  }
  box.replaceChildren(...btns);
}

function alertErr(e) {
  const box = $('formError');
  box.textContent = e.message || String(e);
  box.hidden = false;
}

function infoText(t) {
  const pct = t.size ? Math.floor((t.downloaded / t.size) * 100) : null;
  const parts = [];
  if (t.status === 'completed') {
    parts.push(fmtBytes(t.size));
  } else {
    parts.push(t.size != null ? `${fmtBytes(t.downloaded)} / ${fmtBytes(t.size)}` : fmtBytes(t.downloaded));
    if (pct != null) parts.push(pct + '%');
  }
  if (t.status === 'downloading') {
    parts.push(fmtBytes(t.speed) + '/s');
    if (t.size && t.speed > 0) parts.push('còn ' + fmtTime((t.size - t.downloaded) / t.speed));
    if (t.resumable) parts.push(`${t.activeConnections} kết nối`);
  }
  if (t.probed && !t.resumable && t.status !== 'completed') parts.push('⚠ không hỗ trợ resume');
  return parts.join(' · ');
}

function render(tasks) {
  const list = $('list');
  const seen = new Set();
  tasks.forEach((t, index) => {
    seen.add(t.id);
    let el = items.get(t.id);
    if (!el) {
      el = $('itemTpl').content.firstElementChild.cloneNode(true);
      items.set(t.id, el);
    }
    if (list.children[index] !== el) list.insertBefore(el, list.children[index] || null);
    el.querySelector('.name').textContent = t.filename;
    el.querySelector('.name').title = t.filename;
    el.querySelector('.url').textContent = t.url;
    el.querySelector('.url').title = t.url;
    const st = el.querySelector('.status');
    st.textContent = STATUS_TEXT[t.status] || t.status;
    st.className = 'status ' + t.status;
    el.querySelector('.info').textContent = infoText(t);
    const err = el.querySelector('.error');
    err.hidden = !t.error;
    err.textContent = t.error || '';
    renderBar(el, t);
    renderActions(el, t);
  });
  for (const [id, el] of items) {
    if (!seen.has(id)) { el.remove(); items.delete(id); }
  }
  $('empty').hidden = tasks.length > 0;
}

/* ---------------------------------------------------------------- wiring */

const port = browser.runtime.connect({ name: 'pdm-ui' });
let firstState = true;
port.onMessage.addListener((msg) => {
  if (msg.type !== 'state') return;
  settings = msg.settings || {};
  if (firstState) {
    firstState = false;
    $('connections').value = settings.connections || 8;
    $('capture').checked = !!settings.capture;
  }
  render(msg.tasks);
});

$('addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('formError').hidden = true;
  const res = await send('add', { url: $('url').value, connections: Number($('connections').value) || undefined });
  if (res && res.ok) {
    $('url').value = '';
  } else {
    alertErr(new Error((res && res.error) || 'Không thêm được'));
  }
});

$('capture').addEventListener('change', async (e) => {
  const { settings: saved } = await browser.storage.local.get('settings');
  await browser.storage.local.set({ settings: { ...(saved || {}), capture: e.target.checked } });
});

$('pauseAll').addEventListener('click', () => send('pauseAll'));
$('resumeAll').addEventListener('click', () => send('resumeAll'));
$('clearCompleted').addEventListener('click', () => send('clearCompleted'));
$('openOptions').addEventListener('click', () => browser.runtime.openOptionsPage());
$('openTab').addEventListener('click', () => {
  browser.tabs.create({ url: browser.runtime.getURL('src/popup/popup.html?tab') });
  if (!isTab) window.close();
});
if (isTab) $('openTab').hidden = true;
