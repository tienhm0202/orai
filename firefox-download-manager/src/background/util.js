'use strict';
/* Helpers dùng chung (background + test). Không phụ thuộc API của trình duyệt. */

function uuid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** "bytes 0-99/1234" | "bytes * /1234" -> {start, end, total} */
function parseContentRange(header) {
  if (!header) return null;
  const m = /bytes\s+(?:(\d+)-(\d+)|\*)\s*\/\s*(\d+|\*)/i.exec(header);
  if (!m) return null;
  return {
    start: m[1] != null ? Number(m[1]) : null,
    end: m[2] != null ? Number(m[2]) : null,
    total: m[3] === '*' ? null : Number(m[3]),
  };
}

/** Header trả về là ByteString: tên file UTF-8 thường bị đọc thành latin1 -> sửa lại. */
function fixLatin1(s) {
  if (!/[\x80-\xff]/.test(s) || /[^\x00-\xff]/.test(s)) return s;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  } catch (_) {
    return s;
  }
}

function filenameFromDisposition(cd) {
  if (!cd) return '';
  let m = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(cd);
  if (m) {
    try {
      return decodeURIComponent(m[2].trim().replace(/^"|"$/g, ''));
    } catch (_) { /* fall through */ }
  }
  m = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(cd);
  if (m) return fixLatin1(m[1].replace(/\\(.)/g, '$1'));
  m = /filename\s*=\s*([^;]+)/i.exec(cd);
  if (m) return fixLatin1(m[1].trim());
  return '';
}

function filenameFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    try {
      return decodeURIComponent(last);
    } catch (_) {
      return last;
    }
  } catch (_) {
    return '';
  }
}

function basename(path) {
  return String(path || '').split(/[\\/]/).pop();
}

function fileExt(name) {
  const m = /\.([a-z0-9]{1,10})$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

function sanitizeFilename(name) {
  let s = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (RESERVED_NAMES.test(s)) s = '_' + s;
  if (s.length > 200) {
    const ext = fileExt(s);
    const keep = ext ? 199 - ext.length : 200;
    s = s.slice(0, keep) + (ext ? '.' + ext : '');
  }
  return s || 'download';
}

function errorMessage(e) {
  if (!e) return 'Lỗi không xác định';
  return e.message || String(e);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
