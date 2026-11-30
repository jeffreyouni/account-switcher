import * as L from './lib.js';
import { revalidateClean } from './backup.js';
import { t } from './i18n.js';

// ---- keep the active account's snapshot fresh (debounced) ----
const timers = new Map();
const firstChange = new Map(); // site -> time of the first unsaved change (for the max wait)
chrome.cookies.onChanged.addListener(({ cookie }) => {
  const site = L.baseDomain(cookie.domain);
  clearTimeout(timers.get(site));
  const t0 = firstChange.get(site) ?? Date.now();
  firstChange.set(site, t0);
  const wait = Math.max(0, Math.min(1000, 10000 - (Date.now() - t0))); // never postpone beyond ~10s
  timers.set(
    site,
    setTimeout(() => {
      timers.delete(site);
      firstChange.delete(site);
      L.autosave(site).catch((e) => {
        // surface real failures (quota, storage) instead of silently keeping a stale snapshot
        if (e.code !== 'invalidSite') L.setStatus(t('statusAutosaveFailed', site, e.message || e)).catch(() => {});
      });
    }, wait),
  );
});

// ---- badge: first characters of the active account name on the current tab ----
async function updateBadge(tabId, url) {
  try {
    const site = url && L.siteFromUrl(url);
    const name = site ? await L.activeName(site) : null;
    const problem = await L.getStatus(); // a recent failure outranks the account name
    await chrome.action.setBadgeBackgroundColor({ tabId, color: problem ? '#dc2626' : '#2563eb' });
    await chrome.action.setBadgeText({ tabId, text: problem ? '!' : name ? [...name].slice(0, 3).join('') : '' });
  } catch {
    /* tab may be gone */
  }
}
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t) updateBadge(tabId, t.url);
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' || info.url) {
    updateBadge(tabId, tab.url);
    const site = tab.url && L.siteFromUrl(tab.url);
    if (site && info.status === 'complete') L.touchUrl(site, new URL(tab.url).origin + '/').catch(() => {});
  }
});

// Switch an account of any site and bring up (or open) a tab for that site.
async function openSwitch({ site, id }) {
  const res = await L.switchTo(site, id);
  const all = await L.getAllState();
  const url = all.find((s) => s.site === site)?.url || `https://${site}/`;
  const tabs = await chrome.tabs.query({});
  const t = tabs.find((x) => x.url && L.siteFromUrl(x.url) === site);
  if (t) {
    await chrome.tabs.update(t.id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    if (!res.noop) await chrome.tabs.reload(t.id); // already that account: just bring the tab up
  } else {
    await chrome.tabs.create({ url });
  }
  return res;
}

// ---- optional: also wipe localStorage / IndexedDB / Cache Storage of every open origin of the site ----
async function clearStorage(site) {
  const tabs = await chrome.tabs.query({});
  const origins = new Set([`https://${site}`, `http://${site}`, `https://www.${site}`]);
  for (const t of tabs) {
    if (t.url && L.siteFromUrl(t.url) === site) origins.add(new URL(t.url).origin);
  }
  await chrome.browsingData.remove(
    { origins: [...origins] },
    { localStorage: true, indexedDB: true, cacheStorage: true },
  );
}
const withStorage = (p, { site, clearStorage: wipe }) =>
  p.then(async (res) => {
    if (wipe) {
      try {
        await clearStorage(site);
      } catch (e) {
        // the cookies are already cleared and undo is available, so report instead of failing the action
        await L.setStatus(t('statusStorageClearFailed', site, e.message || e)).catch(() => {});
      }
    }
    return res;
  });

async function reportFailure(site, res) {
  const parts = [];
  if (res.failed) parts.push(t('partCookiesFailed', res.failed));
  if (res.storageFailed) parts.push(t('partStorageFailed', res.storageFailed));
  await L.setStatus(t('statusPartial', site, parts.join(t('listSep')))).catch(() => {});
}

// ---- keyboard shortcuts: cycle accounts of the current tab's site ----
async function cycle(dir) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const site = tab && tab.url && L.siteFromUrl(tab.url);
  if (!site) return;
  const id = await L.nextAccount(site, dir);
  if (!id) return;
  const res = await L.switchTo(site, id);
  if (res.failed || res.storageFailed) await reportFailure(site, res);
  await chrome.tabs.reload(tab.id).catch(() => {});
  await updateBadge(tab.id, tab.url);
}
chrome.commands.onCommand.addListener((cmd) => {
  const fail = (e) => L.setStatus(t('statusShortcutFailed', e.message || e)).catch(() => {});
  if (cmd === 'next-account') cycle(1).catch(fail);
  else if (cmd === 'prev-account') cycle(-1).catch(fail);
});

// ---- right-click a link: open it after switching to a chosen account ----
let menuTimer;
let menuSig = '';
let menuQueue = Promise.resolve();
const createMenu = (props) =>
  new Promise((resolve, reject) =>
    chrome.contextMenus.create(props, () => (chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve())),
  );
function buildMenus() {
  // one rebuild at a time: overlapping removeAll/create calls would produce duplicate-id errors
  const run = menuQueue.then(async () => {
    const all = await L.getAllState();
    const items = all.flatMap((s) => s.accounts.map((a) => ({ site: s.site, id: a.id, name: a.name }))).slice(0, 30);
    const sig = JSON.stringify(items);
    if (sig === menuSig) return; // autosave rewrites storage often; only rebuild when the list changed
    await chrome.contextMenus.removeAll();
    if (items.length) {
      await createMenu({ id: 'cs-link', title: t('menuOpenLink'), contexts: ['link'] });
      for (const it of items) {
        await createMenu({
          id: `cs-open|${it.site}|${it.id}`,
          parentId: 'cs-link',
          title: `${it.site} · ${it.name}`,
          contexts: ['link'],
        });
      }
    }
    menuSig = sig; // only after everything was created, so a failed rebuild is retried
  });
  menuQueue = run.catch(() => {}); // a failed rebuild must not poison later ones
  return menuQueue;
}
const scheduleMenus = () => {
  clearTimeout(menuTimer);
  menuTimer = setTimeout(buildMenus, 400);
};
chrome.runtime.onInstalled.addListener(scheduleMenus);
chrome.runtime.onStartup.addListener(scheduleMenus);
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.sites) scheduleMenus();
});
chrome.contextMenus.onClicked.addListener(async (info) => {
  const m = String(info.menuItemId);
  if (!m.startsWith('cs-open|') || !info.linkUrl) return;
  const [, rawSite, id] = m.split('|');
  try {
    const site = L.assertSite(rawSite);
    const res = await L.switchTo(site, id);
    if (res.failed || res.storageFailed) await reportFailure(site, res);
    await chrome.tabs.create({ url: info.linkUrl });
  } catch (e) {
    await L.setStatus(t('statusOpenLinkFailed', e.message || e)).catch(() => {});
  }
});

// ---- popup commands ----
const actions = {
  saveCurrent: ({ site, name }) => L.saveCurrentAs(site, name),
  newBlank: (m) => withStorage(L.newBlank(m.site, m.name), m),
  clear: (m) => withStorage(L.clearCurrent(m.site), m),
  switchTo: ({ site, id, discard }) => L.switchTo(site, id, { discard }),
  openSwitch,
  setGroup: ({ site, name }) => L.setGroup(site, name),
  renameGroup: ({ from, to }) => L.renameGroup(from, to),
  rename: ({ site, id, name }) => L.renameAccount(site, id, name),
  remove: ({ site, id }) => L.deleteAccount(site, id),
  undelete: ({ site, id }) => L.undeleteAccount(site, id),
  restoreHistory: ({ site, id }) => L.restoreHistory(site, id),
  clearStatus: () => L.clearStatus().then(() => ({})),
  setMeta: ({ site, id, meta }) => L.setAccountMeta(site, id, meta),
  setStorageSync: ({ site, on }) => L.setStorageSync(site, on),
  importData: ({ data }) => L.mergeImported(revalidateClean(data)),
};
// these never touch live cookies of the tab, so the tab must not be reloaded
const NO_RELOAD = ['saveCurrent', 'rename', 'remove', 'undelete', 'setGroup', 'renameGroup', 'clearStatus', 'setMeta', 'setStorageSync', 'importData'];

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false; // only this extension's own pages may drive cookie swaps
  if (typeof msg?.type !== 'string' || !Object.hasOwn(actions, msg.type)) return false;
  const fn = actions[msg.type];
  Promise.resolve()
    .then(() => fn(msg)) // a synchronous throw (e.g. failed validation) must still reach sendResponse
    .then(async (res) => {
      if (msg.tabUrl && msg.tabId != null) {
        const s = L.siteFromUrl(msg.tabUrl);
        if (s === msg.site) await L.touchUrl(s, new URL(msg.tabUrl).origin + '/').catch(() => {});
      }
      if (res && (res.failed || res.storageFailed)) await reportFailure(msg.site, res);
      if (msg.tabId != null && !NO_RELOAD.includes(msg.type) && !(res && res.noReload)) {
        await chrome.tabs.reload(msg.tabId).catch(() => {});
      }
      if (msg.tabId != null) {
        const t = await chrome.tabs.get(msg.tabId).catch(() => null);
        if (t) updateBadge(msg.tabId, t.url);
      }
      sendResponse({ ok: true, ...res });
    })
    .catch((e) => sendResponse({ ok: false, error: String(e.message || e), code: e.code }));
  return true;
});
