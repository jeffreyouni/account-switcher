// Core logic: per-site cookie snapshots ("accounts") that can be swapped in one click.
// Data lives in chrome.storage.local:
//   sites:  { [site]: { active, url, accounts: { [id]: {name, cookies, savedAt, history[]} }, trash[] } }
//   groups: { [site]: groupName }   (display only)
//   status: { text, time }          (last problem worth telling the user about)
// `site` is the registrable domain (e.g. zoho.com, zohocloud.ca, example.co.uk).
//
// Safety rules every mutating function follows:
//   1. Persist what we are about to destroy BEFORE touching live cookies.
//   2. Switching writes the target cookies first and only then removes leftovers.
//   3. A snapshot is never overwritten with something that looks like a logout; when an
//      overwrite looks like a different login, the old snapshot is kept in `history`.

import { RULES, WILDCARDS, EXCEPTIONS } from './psl-data.js';
import { t, AppError } from './i18n.js';

const KEY = 'sites';
const GROUPS_KEY = 'groups';
const STATUS_KEY = 'status';
const HISTORY_MAX = 3;
const TRASH_MAX = 5;
const RULE_SET = new Set(RULES.split(' '));
const WILD_SET = new Set(WILDCARDS.split(' '));
const EXC_SET = new Set(EXCEPTIONS.split(' '));

// Registrable domain per the Public Suffix List: mail.zoho.com -> zoho.com, a.github.io ->
// a.github.io, x.co.uk -> x.co.uk. IPs, localhost and unknown single labels map to themselves.
export function baseDomain(hostname) {
  const h = hostname.toLowerCase().replace(/^\.|\.$/g, '');
  if (!h.includes('.') || h.includes(':') || /^\d+(\.\d+){3}$/.test(h)) return h;
  const labels = h.split('.');
  let suffixLen = 1; // default rule "*": the last label is the suffix
  for (let i = 0; i < labels.length; i++) {
    const cand = labels.slice(i).join('.');
    if (EXC_SET.has(cand)) {
      suffixLen = labels.length - i - 1;
      break;
    }
    if (RULE_SET.has(cand) || (i + 1 < labels.length && WILD_SET.has(labels.slice(i + 1).join('.')))) {
      suffixLen = labels.length - i;
      break;
    }
  }
  if (labels.length <= suffixLen) return h; // the hostname is itself a public suffix
  return labels.slice(-(suffixLen + 1)).join('.');
}

export function siteFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return baseDomain(u.hostname);
  } catch {
    return null;
  }
}

// A bad `site` (empty/null/odd) could make cookies.getAll match every cookie in the browser.
export function assertSite(site) {
  if (typeof site !== 'string' || !/^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)$/i.test(site)) {
    throw new AppError('invalidSite');
  }
  return site.toLowerCase();
}

// ---- serialize every read-modify-write so autosave and switching never interleave ----
let queue = Promise.resolve();
function locked(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function loadSites() {
  const r = await chrome.storage.local.get(KEY);
  return Object.assign(Object.create(null), r[KEY] || {}); // null prototype: 'constructor' etc. are plain keys
}
// Errors (e.g. quota) propagate to the caller on purpose.
const persist = (sites) => chrome.storage.local.set({ [KEY]: sites });

function entry(sites, site) {
  if (!sites[site]) sites[site] = { active: null, accounts: {} };
  return sites[site];
}

const newId = () => 'a_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---- cookie helpers ----
const bare = (d) => d.replace(/^\./, '').toLowerCase();
const cookieUrl = (c) => `http${c.secure ? 's' : ''}://${bare(c.domain)}${c.path}`;
// Partitioned (CHIPS) cookies: the same name/domain/path can exist once per top-level site, so the
// partition is part of the identity. Unpartitioned cookies keep their old key (stored data stays valid).
const partOf = (c) => {
  const p = c.partitionKey;
  return p && typeof p.topLevelSite === 'string' ? { topLevelSite: p.topLevelSite, ...(typeof p.hasCrossSiteAncestor === 'boolean' && { hasCrossSiteAncestor: p.hasCrossSiteAncestor }) } : null;
};
const partKey = (c) => {
  const p = partOf(c);
  return p ? `|p:${p.topLevelSite}|${p.hasCrossSiteAncestor ? 1 : 0}` : '';
};
const keyOf = (c) => `${c.name}|${c.hostOnly ? 'h' : 'd'}|${bare(c.domain)}|${c.path}${partKey(c)}`;
// Order-independent identity of a cookie list. chrome.storage returns object keys alphabetically
// sorted, so comparing JSON.stringify() output would call identical snapshots different.
const cookieSig = (list) =>
  list
    .map((c) => [keyOf(c), c.value, !!c.secure, !!c.httpOnly, c.sameSite || '', !!c.session, c.expirationDate || 0].join('\u0001'))
    .sort()
    .join('\u0002');
const inSite = (c, site) => bare(c.domain) === site || bare(c.domain).endsWith('.' + site);

// All cookies of the site, including partitioned ones in every partition (`partitionKey: {}` means
// "any partition"; without it Chrome only returns unpartitioned cookies). Chrome < 119 rejects the
// property, in which case partitioned cookies are simply not visible and we fall back.
async function getAllCookies(site) {
  try {
    return await chrome.cookies.getAll({ domain: site, partitionKey: {} });
  } catch {
    return chrome.cookies.getAll({ domain: site });
  }
}

async function snapshot(site) {
  site = assertSite(site);
  const all = await getAllCookies(site);
  return all
    .filter((c) => inSite(c, site))
    .map((c) => {
      const o = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        hostOnly: c.hostOnly,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        session: c.session,
        expirationDate: c.expirationDate,
      };
      const p = partOf(c);
      if (p) o.partitionKey = p;
      return o;
    });
}

// Remove every live cookie of the site except those whose key is in `keep`.
async function clearSite(site, keep) {
  site = assertSite(site);
  const all = await getAllCookies(site);
  await Promise.all(
    all
      .filter((c) => inSite(c, site) && !(keep && keep.has(keyOf(c))))
      .map(async (c) => {
        const d = { url: cookieUrl(c), name: c.name };
        const p = partOf(c);
        if (p) d.partitionKey = p; // without it remove() only touches the unpartitioned cookie
        try {
          await chrome.cookies.remove(d);
        } catch {
          // same http-localhost scheme quirk as in restore()
          if (p) await chrome.cookies.remove({ ...d, url: d.url.replace(/^https:/, 'http:') }).catch(() => null);
        }
      }),
  );
}

// Write cookies; returns how many failed and the keys that are now live.
async function restore(site, cookies) {
  const now = Date.now() / 1000;
  const ok = new Set();
  let failed = 0;
  for (const c of cookies) {
    if (!inSite(c, site)) {
      failed++; // a stored cookie must never write outside the site it belongs to
      continue;
    }
    if (!c.session && c.expirationDate && c.expirationDate < now) continue;
    const d = {
      url: cookieUrl(c),
      name: c.name,
      value: c.value,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
    };
    if (!c.hostOnly) d.domain = c.domain;
    const p = partOf(c);
    if (p) d.partitionKey = p;
    if (!c.session && c.expirationDate) d.expirationDate = c.expirationDate;
    try {
      let r = null;
      try {
        r = await chrome.cookies.set(d);
      } catch (e) {
        if (!p) throw e;
        // Chromium accepts Secure cookies on http://localhost, so a partitioned cookie can belong to an
        // http top-level site while cookieUrl() says https; the scheme mismatch is rejected. Retry once with http.
        r = await chrome.cookies.set({ ...d, url: d.url.replace(/^https:/, 'http:') });
      }
      if (r) ok.add(keyOf(c));
      else failed++;
    } catch {
      failed++;
    }
  }
  return { failed, ok };
}

// Make the live cookies equal `cookies`: write first, then drop leftovers, so other tabs
// never see an empty jar in between.
// chrome.cookies.remove({url,name}) may also delete other same-named cookies that match the URL,
// so after cleaning up we verify and re-write anything we had just restored that went missing.
async function applySnapshot(site, cookies) {
  const { failed, ok } = await restore(site, cookies);
  await clearSite(site, ok);
  const live = new Set((await snapshot(site)).map(keyOf));
  const lost = cookies.filter((c) => ok.has(keyOf(c)) && !live.has(keyOf(c)));
  if (!lost.length) return failed;
  const again = await restore(site, lost);
  return failed + again.failed;
}

// ---- optional localStorage snapshots (per-site opt-in) ----
// Only origins that currently have an open tab are reachable; sessionStorage is tab-bound and
// IndexedDB is not practical, so neither is handled.
const STORAGE_ORIGIN_MAX = 1_000_000; // characters per origin

async function siteTabs(site) {
  try {
    const tabs = await chrome.tabs.query({});
    return tabs.filter((t) => t.id != null && t.url && siteFromUrl(t.url) === site);
  } catch {
    return [];
  }
}

async function captureStorage(site) {
  const out = {};
  for (const t of await siteTabs(site)) {
    try {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          try {
            const data = {};
            for (let i = 0; i < localStorage.length; i++) {
              const k = localStorage.key(i);
              data[k] = localStorage.getItem(k);
            }
            return { origin: location.origin, data };
          } catch {
            return null;
          }
        },
      });
      const v = r && r.result;
      if (v && JSON.stringify(v.data).length <= STORAGE_ORIGIN_MAX) out[v.origin] = v.data;
    } catch {
      /* discarded tabs and error pages are not scriptable */
    }
  }
  return Object.keys(out).length ? out : null;
}

// Replace localStorage of every open tab of the site with the saved data (or clear it).
async function applyStorage(site, data) {
  let failed = 0;
  for (const t of await siteTabs(site)) {
    let origin;
    try {
      origin = new URL(t.url).origin;
    } catch {
      continue;
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId: t.id },
        args: [(data && data[origin]) || {}],
        func: (items) => {
          localStorage.clear();
          for (const [k, v] of Object.entries(items)) localStorage.setItem(k, v);
        },
      });
    } catch {
      failed++;
    }
  }
  return failed;
}

// ---- snapshot bookkeeping ----
function overlap(oldC, freshC) {
  const fresh = new Set(freshC.map(keyOf));
  return oldC.filter((c) => fresh.has(keyOf(c))).length / oldC.length;
}

function pushHistory(a, cookies, reason) {
  if (!cookies.length) return;
  a.history = [{ cookies, savedAt: a.savedAt || Date.now(), reason }, ...(a.history || [])].slice(0, HISTORY_MAX);
}

// Cookies that carry the login: HttpOnly ones, or ones whose name says so. Trackers, consent and
// preference cookies survive a logout; these do not.
const AUTH_NAME = /(sess|sid|token|auth|login|jwt|ticket|credential|bearer)/i;
const isAuthish = (c) => c.httpOnly || AUTH_NAME.test(c.name);

// Fold the live cookies into a saved account, unless that would destroy a good login.
// Returns true when the account was changed.
function mergeLive(a, fresh) {
  if (!fresh.length) return false; // nothing live: keep what we have
  const old = a.cookies;
  const oldAuth = old.filter(isAuthish).map(keyOf);
  if (oldAuth.length && !fresh.some(isAuthish)) return false; // every login cookie is gone: a logout
  if (old.length >= 4 && fresh.length < old.length / 2) return false; // looks like a logout
  const freshKeys = new Set(fresh.map(keyOf));
  const authReplaced = oldAuth.length > 0 && oldAuth.every((k) => !freshKeys.has(k));
  // a different login: keep the old snapshot recoverable
  if ((old.length >= 2 && overlap(old, fresh) < 0.5) || authReplaced) pushHistory(a, old, 'auto');
  a.cookies = fresh;
  a.savedAt = Date.now();
  return true;
}

// If cookies exist but no account is active, keep them as an auto-named account
// so a switch never destroys a login the user has not saved.
function stashUnsaved(e, cookies) {
  const n = Object.keys(e.accounts).length + 1;
  const id = newId();
  e.accounts[id] = { name: t('defaultAccountName', n), cookies, savedAt: Date.now(), lastUsed: Date.now() };
  e.active = id;
  return id;
}

// Returns the id of an auto-stashed account when the live login had no account, else null.
// `storage` (optional) is the captured localStorage; it is only stored when the cookies were
// accepted, so a logged-out page cannot overwrite a saved login's storage either.
function persistCurrent(e, cookies, storage) {
  if (e.active && e.accounts[e.active]) {
    const a = e.accounts[e.active];
    if (mergeLive(a, cookies) && storage) a.storage = { ...(a.storage || {}), ...storage };
    return null;
  }
  // Anonymous leftovers (csrf, tracking, consent) are not worth an account of their own.
  if (!cookies.some(isAuthish)) return null;
  const id = stashUnsaved(e, cookies);
  if (storage) e.accounts[id].storage = storage;
  return id;
}

// ---- expiry detection ----
// Judged on persistent cookies (auth cookies are mostly HttpOnly). Session-only snapshots cannot
// be judged by cookie dates, so old ones are flagged as possibly stale instead.
export function expiryInfo(cookies, savedAt, now = Date.now()) {
  if (!cookies.length) return { state: 'empty' };
  const sec = now / 1000;
  const persistent = cookies.filter((c) => !c.session && c.expirationDate);
  const pool = persistent.filter((c) => c.httpOnly).length ? persistent.filter((c) => c.httpOnly) : persistent;
  if (pool.length) {
    const until = Math.max(...pool.map((c) => c.expirationDate)) * 1000; // longest-lived ~ refresh token
    if (until <= now) return { state: 'expired', until };
    if (until - now < 3 * 86400_000) return { state: 'soon', until };
    return { state: 'ok', until };
  }
  const age = now - (savedAt || now);
  return age > 14 * 86400_000 ? { state: 'stale', age } : { state: 'session', age };
}

// ---- public API ----
const accountView = (id, a) => ({
  id,
  name: a.name,
  count: a.cookies.length,
  savedAt: a.savedAt,
  history: (a.history || []).length,
  color: Number.isInteger(a.color) ? a.color : null,
  emoji: a.emoji || '',
  note: a.note || '',
  pinned: !!a.pinned,
  lastUsed: a.lastUsed || a.savedAt || 0,
  expiry: expiryInfo(a.cookies, a.savedAt),
});
// pinned first, then most recently used, then name
const sortViews = (list) =>
  list.sort((x, y) => Number(y.pinned) - Number(x.pinned) || y.lastUsed - x.lastUsed || x.name.localeCompare(y.name));

export async function getState(site) {
  const sites = await loadSites();
  const e = sites[site] || { active: null, accounts: {} };
  return {
    site,
    group: (await getGroups())[site] || null,
    storageSync: !!e.storage,
    active: e.active && e.accounts[e.active] ? e.active : null,
    accounts: sortViews(Object.entries(e.accounts).map(([id, a]) => accountView(id, a))),
    liveCount: (await snapshot(site)).length,
  };
}

// Account and group names are capped here too, not only in the UI (the cap matches backup import).
const NAME_MAX = 30;
const clampName = (v) => (typeof v === 'string' ? v.trim().slice(0, NAME_MAX) : '');

export function saveCurrentAs(site, name) {
  return locked(async () => {
    site = assertSite(site);
    const sites = await loadSites();
    const e = entry(sites, site);
    const cookies = await snapshot(site);
    if (!cookies.length) throw new AppError('noCookies');
    const id = newId();
    e.accounts[id] = {
      name: clampName(name) || t('defaultAccountName', Object.keys(e.accounts).length + 1),
      cookies,
      savedAt: Date.now(),
      lastUsed: Date.now(),
    };
    if (e.storage) {
      const st = await captureStorage(site);
      if (st) e.accounts[id].storage = st;
    }
    e.active = id;
    await persist(sites);
    return { id };
  });
}

export function newBlank(site, name) {
  return locked(async () => {
    site = assertSite(site);
    const sites = await loadSites();
    const e = entry(sites, site);
    const cap = e.storage ? await captureStorage(site) : null;
    const stashedId = persistCurrent(e, await snapshot(site), cap);
    await persist(sites); // 1. the login we are about to wipe is safe on disk
    await clearSite(site);
    if (e.storage) await applyStorage(site, {});
    const id = newId();
    e.accounts[id] = {
      name: name || t('defaultAccountName', Object.keys(e.accounts).length + 1),
      cookies: [],
      savedAt: Date.now(),
      lastUsed: Date.now(),
    };
    e.active = id;
    await persist(sites);
    return { id, stashedId };
  });
}

// Clear the site's cookies so a new account can log in. The login being cleared is kept
// (in the active account, or auto-stashed), and no account stays active afterwards.
export function clearCurrent(site) {
  return locked(async () => {
    site = assertSite(site);
    const sites = await loadSites();
    const e = entry(sites, site);
    const cap = e.storage ? await captureStorage(site) : null;
    const stashedId = persistCurrent(e, await snapshot(site), cap);
    const stashed = stashedId ? e.accounts[stashedId].name : null;
    await persist(sites); // 1. persist first
    await clearSite(site);
    if (e.storage) await applyStorage(site, {});
    e.active = null;
    await persist(sites);
    return { stashed, stashedId };
  });
}

// `opts.discard`: id of a just-created blank account to drop instead of saving into it, provided
// nothing that looks like a login was written to it meanwhile (used by "undo new account").
export function switchTo(site, id, opts = {}) {
  return locked(async () => {
    site = assertSite(site);
    const sites = await loadSites();
    const e = entry(sites, site);
    const a = e.accounts[id];
    if (!a) throw new AppError('accountNotFound');
    let stashedId = null;
    if (e.active === id) {
      // Already this account: the live cookies ARE its latest state. Touching them would
      // roll back tokens refreshed since the last autosave.
      if ((await snapshot(site)).length) return { failed: 0, noop: true, noReload: true };
    } else {
      const live = await snapshot(site);
      if (opts.discard && e.active === opts.discard && e.accounts[opts.discard] && !live.some(isAuthish)) {
        delete e.accounts[opts.discard]; // an empty/anonymous blank account: just drop it
        e.active = null;
      } else {
        const cap = e.storage ? await captureStorage(site) : null;
        stashedId = persistCurrent(e, live, cap);
      }
    }
    a.lastUsed = Date.now();
    await persist(sites); // 1. persist before changing anything
    const failed = await applySnapshot(site, a.cookies);
    const storageFailed = e.storage ? await applyStorage(site, a.storage) : 0;
    e.active = id;
    await persist(sites);
    return { failed, stashedId, storageFailed };
  });
}

export function renameAccount(site, id, name) {
  return locked(async () => {
    const sites = await loadSites();
    const n = clampName(name);
    if (sites[site]?.accounts[id] && n) {
      sites[site].accounts[id].name = n;
      await persist(sites);
    }
    return {};
  });
}

// Deleting moves the account to a small trash so it can be undone.
export function deleteAccount(site, id) {
  return locked(async () => {
    const sites = await loadSites();
    const e = sites[site];
    if (e?.accounts[id]) {
      e.trash = [{ id, account: e.accounts[id], deletedAt: Date.now() }, ...(e.trash || [])].slice(0, TRASH_MAX);
      delete e.accounts[id];
      if (e.active === id) e.active = null;
      await persist(sites);
    }
    return {};
  });
}

export function undeleteAccount(site, id) {
  return locked(async () => {
    const sites = await loadSites();
    const e = sites[site];
    const t = e && (e.trash || []).find((x) => x.id === id);
    if (!t) throw new AppError('nothingToRestore');
    if (!e.accounts[id]) e.accounts[id] = t.account;
    e.trash = e.trash.filter((x) => x.id !== id);
    await persist(sites);
    return { noReload: true };
  });
}

// Swap the account's snapshot with its previous version; if it is the active account the
// live cookies follow.
export function restoreHistory(site, id) {
  return locked(async () => {
    site = assertSite(site);
    const sites = await loadSites();
    const e = sites[site];
    const a = e && e.accounts[id];
    if (!a || !(a.history || []).length) throw new AppError('noHistory');
    if (e.active === id) mergeLive(a, await snapshot(site)); // keep not-yet-autosaved cookies recoverable
    const [prev, ...rest] = a.history;
    a.history = rest;
    pushHistory(a, a.cookies, 'swap');
    a.cookies = prev.cookies;
    a.savedAt = prev.savedAt;
    await persist(sites);
    const live = e.active === id;
    const failed = live ? await applySnapshot(site, a.cookies) : 0;
    return { failed, noReload: !live };
  });
}

// Called (debounced) when cookies of a tracked site change: keep the active snapshot fresh.
export function autosave(site) {
  return locked(async () => {
    site = assertSite(site);
    const sites = await loadSites();
    const e = sites[site];
    if (!e || !e.active || !e.accounts[e.active]) return;
    if (mergeLive(e.accounts[e.active], await snapshot(site))) await persist(sites);
  });
}

// Remember where each tracked site lives (e.g. https://mail.zoho.com/) so accounts of other
// domains can be opened straight from the popup.
export function touchUrl(site, url) {
  return locked(async () => {
    const sites = await loadSites();
    const e = sites[site];
    if (!e || !Object.keys(e.accounts).length || e.url === url) return;
    e.url = url;
    await persist(sites);
  });
}

function guessUrl(site, e) {
  if (e.url) return e.url;
  for (const a of Object.values(e.accounts)) {
    const c = a.cookies.find((k) => k.hostOnly);
    if (c) return `https://${c.domain}/`;
  }
  return `https://${site}/`;
}

// ---- groups: purely a display grouping of domains (e.g. zoho.com + zohocloud.ca -> "Zoho") ----
export async function getGroups() {
  const r = await chrome.storage.local.get(GROUPS_KEY);
  return Object.assign(Object.create(null), r[GROUPS_KEY] || {});
}

export function setGroup(site, name) {
  return locked(async () => {
    const g = await getGroups();
    const n = clampName(name);
    if (n) g[site] = n;
    else delete g[site];
    await chrome.storage.local.set({ [GROUPS_KEY]: g });
    return {};
  });
}

// Rename a group for all its sites at once (empty `to` dissolves the group).
export function renameGroup(from, to) {
  return locked(async () => {
    const g = await getGroups();
    const n = clampName(to);
    for (const site of Object.keys(g)) {
      if (g[site] !== from) continue;
      if (n) g[site] = n;
      else delete g[site];
    }
    await chrome.storage.local.set({ [GROUPS_KEY]: g });
    return {};
  });
}

// Every site that has saved accounts, for the cross-domain list.
export async function getAllState() {
  const sites = await loadSites();
  const groups = await getGroups();
  return Object.entries(sites)
    .filter(([, e]) => Object.keys(e.accounts).length)
    .map(([site, e]) => ({
      site,
      group: groups[site] || null,
      url: guessUrl(site, e),
      storageSync: !!e.storage,
      active: e.active && e.accounts[e.active] ? e.active : null,
      accounts: sortViews(Object.entries(e.accounts).map(([id, a]) => accountView(id, a))),
    }))
    .sort((a, b) => a.site.localeCompare(b.site));
}

export async function activeName(site) {
  const sites = await loadSites();
  const e = sites[site];
  return e && e.active && e.accounts[e.active] ? e.accounts[e.active].name : null;
}

// ---- status: something went wrong that the user should hear about ----
export const setStatus = (text) => chrome.storage.local.set({ [STATUS_KEY]: { text, time: Date.now() } });
export async function getStatus() {
  const r = await chrome.storage.local.get(STATUS_KEY);
  const s = r[STATUS_KEY];
  return s && Date.now() - s.time < 10 * 60 * 1000 ? s : null;
}
export const clearStatus = () => chrome.storage.local.remove(STATUS_KEY);

// ---- account appearance / pinning ----
export function setAccountMeta(site, id, meta) {
  return locked(async () => {
    const sites = await loadSites();
    const a = sites[site] && sites[site].accounts[id];
    if (!a) throw new AppError('accountNotFound');
    if ('color' in meta) {
      if (meta.color === null) delete a.color;
      else if (Number.isInteger(meta.color) && meta.color >= 0 && meta.color < 360) a.color = meta.color;
    }
    if ('emoji' in meta) {
      const em = [...String(meta.emoji || '').trim()].slice(0, 2).join('');
      if (em) a.emoji = em;
      else delete a.emoji;
    }
    if ('note' in meta) {
      const n = String(meta.note || '').trim().slice(0, 80);
      if (n) a.note = n;
      else delete a.note;
    }
    if ('pinned' in meta) {
      if (meta.pinned) a.pinned = true;
      else delete a.pinned;
    }
    await persist(sites);
    return {};
  });
}

// ---- per-site switch: opt in to localStorage snapshots ----
export function setStorageSync(site, on) {
  return locked(async () => {
    site = assertSite(site);
    const sites = await loadSites();
    entry(sites, site).storage = !!on;
    await persist(sites);
    return {};
  });
}

// Next/previous account of a site by name order (stable, unlike the recency order of the popup).
export async function nextAccount(site, dir = 1) {
  const sites = await loadSites();
  const e = sites[site];
  if (!e) return null;
  const ids = Object.keys(e.accounts).sort((x, y) => e.accounts[x].name.localeCompare(e.accounts[y].name));
  if (!ids.length || (ids.length === 1 && e.active === ids[0])) return null;
  const i = ids.indexOf(e.active);
  if (i < 0) return dir > 0 ? ids[0] : ids[ids.length - 1];
  return ids[(i + dir + ids.length) % ids.length];
}

// ---- backup plumbing (validation and encryption live in backup.js) ----
export async function exportData() {
  const sites = await loadSites();
  const out = {};
  for (const [site, e] of Object.entries(sites)) {
    if (!Object.keys(e.accounts).length) continue;
    out[site] = { url: e.url, storage: !!e.storage, accounts: {} };
    for (const [id, a] of Object.entries(e.accounts)) {
      const { history, ...rest } = a; // history/trash are local safety nets, not part of a backup
      out[site].accounts[id] = rest;
    }
  }
  return { sites: out, groups: await getGroups() };
}

// Merge validated data in. Nothing existing is overwritten: an id clash with different content is
// imported as a renamed copy, identical content is skipped.
export function mergeImported({ sites: incoming, groups: incomingGroups }) {
  return locked(async () => {
    const sites = await loadSites();
    let added = 0;
    let duplicates = 0;
    for (const [site, ie] of Object.entries(incoming)) {
      const e = entry(sites, site);
      if (e.storage === undefined && ie.storage) e.storage = true;
      if (!e.url && ie.url) e.url = ie.url;
      for (const [id, acct] of Object.entries(ie.accounts)) {
        let nid = id;
        const clash = e.accounts[id];
        if (clash) {
          if (cookieSig(clash.cookies) === cookieSig(acct.cookies)) {
            duplicates++;
            continue;
          }
          nid = newId();
          acct.name = t('importedName', acct.name).slice(0, 30);
        }
        e.accounts[nid] = acct;
        added++;
      }
    }
    await persist(sites);
    const g = await getGroups();
    for (const [site, name] of Object.entries(incomingGroups || {})) if (!g[site]) g[site] = name;
    await chrome.storage.local.set({ [GROUPS_KEY]: g });
    return { added, duplicates };
  });
}
