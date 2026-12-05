'use strict';

const DEFAULT_SETTINGS = {
  capture: true,          // bắt download của trình duyệt
  connections: 8,         // số part / kết nối mỗi file
  maxConcurrent: 3,       // số file tải cùng lúc
  minSizeMB: 1,           // chỉ bắt file >= kích thước này (khi biết trước kích thước)
  extensions:
    '7z zip rar tar gz bz2 xz zst iso img dmg exe msi apk deb rpm appimage ' +
    'mp4 mkv avi mov wmv flv webm m4v mp3 flac wav aac ogg m4a opus ' +
    'pdf epub djvu doc docx xls xlsx ppt pptx psd ai torrent bin',
  retries: 5,             // số lần thử lại khi mất kết nối (mỗi part)
  saveAs: false,          // hỏi nơi lưu khi tải xong
  notify: true,           // thông báo khi xong
};

const Settings = {
  values: { ...DEFAULT_SETTINGS },
  async load() {
    const { settings } = await browser.storage.local.get('settings');
    Object.assign(this.values, DEFAULT_SETTINGS, settings || {});
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) {
        // giữ nguyên object để engine luôn đọc giá trị mới nhất
        Object.assign(this.values, DEFAULT_SETTINGS, changes.settings.newValue || {});
      }
    });
    return this.values;
  },
};
