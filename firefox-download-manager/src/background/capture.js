'use strict';
/*
 * Bắt link tải (giống IDM):
 *  - Khi Firefox bắt đầu 1 download (click link, form, JS...), PDM huỷ download đó
 *    và tự tải lại bằng nhiều kết nối.
 *  - Menu chuột phải "Tải bằng PDM" cho link / video / audio / ảnh.
 */

function shouldCapture(item) {
  const s = Settings.values;
  if (!s.capture) return false;
  if (!/^https?:/i.test(item.url)) return false;     // blob:, data:, file: -> bỏ qua
  if (ownBlobUrls.has(item.url)) return false;
  if (bypassUrls.has(item.url)) { bypassUrls.delete(item.url); return false; }
  if (item.incognito) return false;                  // cookie riêng tư không dùng chung được
  if (item.totalBytes > 0 && item.totalBytes < (Number(s.minSizeMB) || 0) * 1024 * 1024) return false;

  const list = String(s.extensions || '').toLowerCase().split(/[\s,;]+/).filter(Boolean);
  if (list.length) {
    const ext = fileExt(basename(item.filename)) || fileExt(filenameFromUrl(item.finalUrl || item.url));
    if (!list.includes(ext)) return false;
  }
  return true;
}

browser.downloads.onCreated.addListener(async (item) => {
  await ready;
  if (!shouldCapture(item)) return;
  try {
    await browser.downloads.cancel(item.id);
    await browser.downloads.erase({ id: item.id });
  } catch (e) {
    console.warn('PDM: không huỷ được download của trình duyệt', e);
    return; // để trình duyệt tự tải tiếp
  }
  try {
    await manager.add({
      url: item.url,
      referrer: item.referrer || '',
      filename: basename(item.filename),
    });
  } catch (e) {
    console.error('PDM: không thêm được download', e);
  }
});

/* ---------------------------------------------------------------- context menu */

browser.contextMenus.removeAll().then(() => {
  browser.contextMenus.create({ id: 'pdm-link', title: 'Tải bằng PDM', contexts: ['link'] });
  browser.contextMenus.create({ id: 'pdm-media', title: 'Tải file này bằng PDM', contexts: ['video', 'audio', 'image'] });
});

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  await ready;
  const url = info.menuItemId === 'pdm-link' ? info.linkUrl : info.srcUrl;
  try {
    await manager.add({ url, referrer: info.pageUrl || (tab && tab.url) || '' });
  } catch (e) {
    browser.notifications.create({
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon.svg'),
      title: 'PDM không tải được link này',
      message: `${errorMessage(e)}\n${url}`,
    });
  }
});
