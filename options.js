import { exportData, getAllState } from './lib.js';
import { buildBackup, parseBackup } from './backup.js';
import { t, applyI18n } from './i18n.js';

applyI18n();

const $ = (id) => document.getElementById(id);
const say = (id, text, kind = '') => {
  const el = $(id);
  el.textContent = '';
  if (!text) return;
  const d = document.createElement('div');
  d.className = 'msg ' + kind;
  d.textContent = text;
  el.append(d);
};
const send = (type, extra = {}) =>
  chrome.runtime.sendMessage({ type, ...extra }).then((r) => {
    if (!r || !r.ok) throw Object.assign(new Error((r && r.error) || t('errActionFailed')), { code: r && r.code });
    return r;
  });

// ---------- export ----------
$('export').addEventListener('click', async () => {
  const pass = $('expPass').value;
  if (pass && pass !== $('expPass2').value) return say('expMsg', t('optPassMismatch'), 'err');
  if (pass && pass.length < 8) return say('expMsg', t('optPassTooShort'), 'err');
  $('export').disabled = true;
  say('expMsg', pass ? t('optEncrypting') : t('optExporting'));
  try {
    const data = await exportData();
    const text = await buildBackup(data, pass);
    const accounts = Object.values(data.sites).reduce((n, s) => n + Object.keys(s.accounts).length, 0);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = `cookie-switcher-backup-${new Date().toISOString().slice(0, 10)}${pass ? '-encrypted' : ''}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    say(
      'expMsg',
      t('optExported', Object.keys(data.sites).length, accounts, pass ? t('optEncryptedYes') : t('optEncryptedNo')),
      'ok',
    );
    $('expPass').value = $('expPass2').value = '';
  } catch (e) {
    say('expMsg', e.message, 'err');
  } finally {
    $('export').disabled = false;
  }
});

// ---------- import ----------
let pending = null; // validated data waiting for confirmation
$('file').addEventListener('change', () => {
  pending = null;
  $('doImport').disabled = true;
  say('impMsg', '');
});
$('preview').addEventListener('click', async () => {
  pending = null;
  $('doImport').disabled = true;
  const f = $('file').files[0];
  if (!f) return say('impMsg', t('optPickFile'), 'err');
  if (f.size > 50_000_000) return say('impMsg', t('optFileTooBig'), 'err');
  say('impMsg', t('optChecking'));
  try {
    const clean = await parseBackup(await f.text(), $('impPass').value);
    const accounts = Object.values(clean.sites).reduce((n, s) => n + Object.keys(s.accounts).length, 0);
    pending = clean;
    $('doImport').disabled = !accounts;
    say(
      'impMsg',
      t('optFileValid', Object.keys(clean.sites).length, accounts) +
        (clean.skipped ? '\n' + t('optSkipped', clean.skipped) : '') +
        '\n' + (accounts ? t('optClickImport') : t('optNothingToImport')),
      accounts ? 'ok' : 'err',
    );
  } catch (e) {
    say('impMsg', e.message, 'err');
    if (e.code === 'needPassphrase') $('impPass').focus();
  }
});
$('doImport').addEventListener('click', async () => {
  if (!pending) return;
  $('doImport').disabled = true;
  try {
    const r = await send('importData', { data: pending });
    $('impPass').value = '';
    say('impMsg', t('optImported', r.added, r.duplicates), 'ok');
    pending = null;
    await renderSites();
  } catch (e) {
    say('impMsg', e.message, 'err');
    $('doImport').disabled = false;
  }
});

// ---------- storage & per-site sync ----------
const mb = (n) => (n / 1048576).toFixed(2) + ' MB';
async function renderSites() {
  const bytes = await chrome.storage.local.getBytesInUse(null);
  const all = await getAllState();
  const accounts = all.reduce((n, s) => n + s.accounts.length, 0);
  $('usage').textContent = t('optUsage', all.length, accounts, mb(bytes));
  const body = document.querySelector('#sites tbody');
  body.textContent = '';
  for (const s of all) {
    const tr = document.createElement('tr');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = s.storageSync;
    cb.addEventListener('change', async () => {
      try {
        await send('setStorageSync', { site: s.site, on: cb.checked });
      } catch (e) {
        cb.checked = !cb.checked;
        alert(e.message);
      }
    });
    const c1 = document.createElement('td');
    c1.textContent = s.site;
    const c2 = document.createElement('td');
    c2.textContent = String(s.accounts.length);
    const c3 = document.createElement('td');
    c3.append(cb);
    tr.append(c1, c2, c3);
    body.append(tr);
  }
}

$('shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
renderSites();
