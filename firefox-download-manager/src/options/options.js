'use strict';

const form = document.getElementById('form');
const NUMBERS = ['connections', 'maxConcurrent', 'retries', 'minSizeMB'];

function fill(values) {
  for (const [k, v] of Object.entries(values)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v;
  }
}

function read() {
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') out[k] = el.checked;
    else if (NUMBERS.includes(k)) {
      const n = Number(el.value);
      out[k] = isFinite(n) && el.value !== '' ? Math.max(Number(el.min) || 0, Math.min(Number(el.max) || Infinity, n)) : DEFAULT_SETTINGS[k];
    } else out[k] = el.value;
  }
  return out;
}

let savedTimer;
async function save() {
  await browser.storage.local.set({ settings: read() });
  const s = document.getElementById('saved');
  s.hidden = false;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { s.hidden = true; }, 1200);
}

browser.storage.local.get('settings').then(({ settings }) => fill({ ...DEFAULT_SETTINGS, ...(settings || {}) }));
form.addEventListener('change', save);
document.getElementById('reset').addEventListener('click', async () => {
  fill(DEFAULT_SETTINGS);
  await save();
});
