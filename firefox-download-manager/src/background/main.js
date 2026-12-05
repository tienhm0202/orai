'use strict';
/* Nối engine với API của Firefox: lưu file, Referer, badge, thông báo, giao tiếp với popup. */

const ownBlobUrls = new Set();     // blob: URL do chính extension tạo (không bắt lại)
const bypassUrls = new Set();      // URL người dùng muốn trình duyệt tự tải
const pendingSaves = new Map();    // downloadId -> {resolve, reject, url}

/* ---------------------------------------------------------------- lưu file */

function finishSave(id, error) {
  const p = pendingSaves.get(id);
  if (!p) return;
  pendingSaves.delete(id);
  // để trình duyệt đọc xong blob rồi mới giải phóng
  setTimeout(() => { URL.revokeObjectURL(p.url); ownBlobUrls.delete(p.url); }, 30000);
  if (error) p.reject(new Error('Lưu file thất bại: ' + error));
  else p.resolve(id);
}

browser.downloads.onChanged.addListener((delta) => {
  if (!pendingSaves.has(delta.id) || !delta.state) return;
  if (delta.state.current === 'complete') finishSave(delta.id, null);
  else if (delta.state.current === 'interrupted') finishSave(delta.id, (delta.error && delta.error.current) || 'interrupted');
});

async function saveBlob(task, blob) {
  const url = URL.createObjectURL(blob);
  ownBlobUrls.add(url);
  let id;
  try {
    id = await browser.downloads.download({
      url,
      filename: task.filename || 'download',
      saveAs: !!Settings.values.saveAs,
      conflictAction: 'uniquify',
    });
  } catch (e) {
    URL.revokeObjectURL(url);
    ownBlobUrls.delete(url);
    throw e;
  }
  return new Promise((resolve, reject) => {
    pendingSaves.set(id, { resolve, reject, url });
    browser.downloads.search({ id }).then(([item]) => {
      if (item && item.state === 'complete') finishSave(id, null);
      else if (item && item.state === 'interrupted') finishSave(id, item.error || 'interrupted');
    });
  });
}

/* ---------------------------------------------------------------- engine */

const manager = new DownloadManager({
  db: DB,
  settings: Settings.values,
  saveBlob,
  onEvent({ type, task }) {
    if (!Settings.values.notify) return;
    if (type === 'completed') {
      browser.notifications.create('pdm-' + task.id, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('icons/icon.svg'),
        title: 'Tải xong',
        message: task.filename,
      });
    } else if (type === 'error') {
      browser.notifications.create('pdm-' + task.id, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('icons/icon.svg'),
        title: 'Lỗi tải xuống',
        message: `${task.filename || task.url}\n${task.error}`,
      });
    }
  },
});

/* ------------------------------------------- chèn Referer cho request của PDM */
// fetch() không cho đặt header Referer -> sửa ở tầng webRequest. Nhiều host chặn
// tải nếu thiếu Referer. Chỉ áp dụng cho request xuất phát từ chính extension.

const ownOrigin = browser.runtime.getURL('');
const refererByRequest = new Map();

function isOwnRequest(d) {
  return (d.originUrl && d.originUrl.startsWith(ownOrigin)) || (d.documentUrl && d.documentUrl.startsWith(ownOrigin));
}

browser.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    if (!isOwnRequest(d)) return {};
    const ref = refererByRequest.get(d.requestId) || manager.referrers.get(d.url);
    if (!ref) return {};
    refererByRequest.set(d.requestId, ref); // giữ qua các lần redirect
    const headers = d.requestHeaders.filter((h) => h.name.toLowerCase() !== 'referer');
    headers.push({ name: 'Referer', value: ref });
    return { requestHeaders: headers };
  },
  { urls: ['<all_urls>'] },
  ['blocking', 'requestHeaders'],
);
const forgetRequest = (d) => refererByRequest.delete(d.requestId);
browser.webRequest.onCompleted.addListener(forgetRequest, { urls: ['<all_urls>'] });
browser.webRequest.onErrorOccurred.addListener(forgetRequest, { urls: ['<all_urls>'] });

/* ---------------------------------------------------------------- UI */

const ports = new Set();
let dirty = true;

function state() {
  return { type: 'state', tasks: manager.snapshot(), settings: Settings.values };
}

function updateBadge(tasks) {
  const n = tasks.filter((t) => ['queued', 'probing', 'downloading', 'assembling'].includes(t.status)).length;
  browser.browserAction.setBadgeText({ text: n ? String(n) : '' });
  browser.browserAction.setBadgeBackgroundColor({ color: '#1f6feb' });
}

setInterval(() => {
  if (!dirty) return;
  dirty = false;
  const s = state();
  updateBadge(s.tasks);
  for (const p of ports) p.postMessage(s);
}, 400);

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== 'pdm-ui') return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  port.postMessage(state());
});

browser.runtime.onMessage.addListener((msg) => {
  const { cmd, id } = msg || {};
  switch (cmd) {
    case 'add': return manager.add(msg).then((taskId) => ({ ok: true, id: taskId }), (e) => ({ ok: false, error: errorMessage(e) }));
    case 'pause': return manager.pause(id);
    case 'resume': return manager.resume(id);
    case 'restart': return manager.restart(id);
    case 'remove': return manager.remove(id);
    case 'pauseAll': return manager.pauseAll();
    case 'resumeAll': return manager.resumeAll();
    case 'clearCompleted': return manager.clearCompleted();
    case 'browserDownload': {
      // cho trình duyệt tự tải (vd. link cần POST/đăng nhập mà PDM không tải được)
      const t = manager.tasks.get(id);
      if (!t) return undefined;
      bypassUrls.add(t.url);
      return browser.downloads.download({ url: t.url, filename: t.filename || undefined })
        .then(() => manager.remove(id))
        .catch((e) => { bypassUrls.delete(t.url); return { ok: false, error: errorMessage(e) }; });
    }
    default: return undefined;
  }
});

/* ---------------------------------------------------------------- start */

const ready = (async () => {
  await Settings.load();
  manager.onChange(() => { dirty = true; });
  await manager.init();
  dirty = true;
})().catch((e) => console.error('PDM init failed', e));
