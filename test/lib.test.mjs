// Run: node test/lib.test.mjs   (mocks the chrome.* APIs with an in-memory cookie jar)
import assert from 'node:assert/strict';

const jar = [];
const store = {};
const calls = [];          // log of cookies.set/remove, to assert ordering
let failStorage = false;
let unsupportedPartitionKey = false; // model Chrome < 119: getAll rejects the partitionKey property
let greedyRemove = false;  // model chrome.cookies.remove deleting ALL same-named cookies matching the url
const fakeTabs = [];       // [{id,url,ls}] used by chrome.tabs.query / scripting.executeScript   // inject a storage.set failure (e.g. quota)
const host = (url) => new URL(url).hostname;
const matches = (c, h) => (c.hostOnly ? c.domain === h : h === c.domain.replace(/^\./, '') || h.endsWith(c.domain));

// chrome.i18n backed by the real English catalog ($1..$9 substitutions like Chrome does)
const EN = JSON.parse((await import('node:fs')).readFileSync(new URL('../_locales/en/messages.json', import.meta.url), 'utf8'));
globalThis.chrome = {
  i18n: {
    getMessage: (key, subs = []) => (EN[key] ? EN[key].message.replace(/\$(\d)/g, (_, i) => subs[i - 1] ?? '') : ''),
    getUILanguage: () => 'en',
  },
  tabs: { query: async () => fakeTabs.map((t) => ({ id: t.id, url: t.url })) },
  scripting: {
    executeScript: async ({ target, func, args = [] }) => {
      const t = fakeTabs.find((x) => x.id === target.tabId);
      if (!t || t.broken) throw new Error('Cannot access contents of the page');
      const ls = t.ls;
      globalThis.localStorage = {
        get length() { return Object.keys(ls).length; },
        key: (i) => Object.keys(ls)[i],
        getItem: (k) => (k in ls ? ls[k] : null),
        setItem: (k, v) => { ls[k] = String(v); },
        clear: () => { for (const k of Object.keys(ls)) delete ls[k]; },
      };
      globalThis.location = new URL(t.url);
      return [{ result: func(...args) }];
    },
  },
  storage: {
    local: {
      get: async (k) => ({ [k]: structuredClone(store[k]) }),
      set: async (o) => {
        if (failStorage) throw new Error('QUOTA_BYTES quota exceeded');
        return Object.assign(store, structuredClone(o));
      },
      remove: async (k) => delete store[k],
    },
  },
  cookies: {
    // models Chrome: no partitionKey -> unpartitioned only; {} -> every partition; {topLevelSite} -> that one
    getAll: async ({ domain, partitionKey }) => {
      if (unsupportedPartitionKey && partitionKey) throw new Error("Unexpected property: 'partitionKey'");
      return jar
        .filter((c) => c.domain.replace(/^\./, '') === domain || c.domain.replace(/^\./, '').endsWith('.' + domain))
        .filter((c) => (!partitionKey ? !c.partitionKey : partitionKey.topLevelSite === undefined || c.partitionKey?.topLevelSite === partitionKey.topLevelSite))
        .map((c) => structuredClone(c));
    },
    set: async (d) => {
      calls.push('set:' + d.name);
      if (d.partitionKey && !d.secure) return null; // Partitioned requires Secure
      const h = host(d.url);
      const hostOnly = !d.domain;
      const domain = d.domain || h;
      const pk = d.partitionKey ? structuredClone(d.partitionKey) : undefined;
      const i = jar.findIndex((c) => c.name === d.name && c.domain === domain && c.path === d.path && c.partitionKey?.topLevelSite === pk?.topLevelSite);
      if (i >= 0) jar.splice(i, 1);
      const c = {
        name: d.name, value: d.value, domain, hostOnly, path: d.path || '/', secure: !!d.secure,
        httpOnly: !!d.httpOnly, sameSite: d.sameSite || 'unspecified', session: !d.expirationDate,
        expirationDate: d.expirationDate,
      };
      if (pk) c.partitionKey = pk;
      jar.push(c);
      return c;
    },
    // remove() without partitionKey only touches unpartitioned cookies; with it, only that partition
    remove: async ({ url, name, partitionKey }) => {
      calls.push('remove:' + name + (partitionKey ? '@' + partitionKey.topLevelSite : ''));
      const h = host(url);
      const hit = (c) => c.name === name && matches(c, h) && c.partitionKey?.topLevelSite === partitionKey?.topLevelSite;
      if (greedyRemove) {
        for (let i = jar.length - 1; i >= 0; i--) if (hit(jar[i])) jar.splice(i, 1);
        return { url, name };
      }
      const i = jar.findIndex(hit);
      if (i >= 0) jar.splice(i, 1);
      return { url, name };
    },
  },
};

const L = await import('../lib.js');
const put = (name, value, domain, extra = {}) =>
  jar.push({ name, value, domain, hostOnly: !domain.startsWith('.'), path: '/', secure: true, httpOnly: true, sameSite: 'lax', session: false, expirationDate: 4102444800, ...extra });
const val = (name) => jar.find((c) => c.name === name)?.value;

// baseDomain
assert.equal(L.baseDomain('mail.zoho.com'), 'zoho.com');
assert.equal(L.baseDomain('mail.zohocloud.ca'), 'zohocloud.ca');
assert.equal(L.baseDomain('a.b.example.co.uk'), 'example.co.uk');
assert.equal(L.baseDomain('localhost'), 'localhost');
assert.equal(L.baseDomain('127.0.0.1'), '127.0.0.1');
assert.equal(L.siteFromUrl('chrome://extensions'), null);
assert.equal(L.siteFromUrl('https://accounts.zoho.com/signin'), 'zoho.com');

const S = 'zoho.com';
// unrelated site cookie must never be touched
put('other', 'keep', 'github.com');

// logged in as A
put('sid', 'A1', '.zoho.com');
put('csrf', 'A-csrf', 'mail.zoho.com');
let r = await L.saveCurrentAs(S, '工作');
assert.ok(r.id);
let st = await L.getState(S);
assert.equal(st.accounts.length, 1);
assert.equal(st.active, r.id);
const idA = r.id;

// new blank -> cookies cleared, A kept
r = await L.newBlank(S, '个人');
const idB = r.id;
assert.equal(val('sid'), undefined);
assert.equal(val('csrf'), undefined);
assert.equal(val('other'), 'keep');

// log in as B, autosave captures it
put('sid', 'B1', '.zoho.com');
put('csrf', 'B-csrf', 'mail.zoho.com');
await L.autosave(S);

// switch to A
await L.switchTo(S, idA);
assert.equal(val('sid'), 'A1');
assert.equal(val('csrf'), 'A-csrf');
assert.equal((await L.getState(S)).active, idA);

// session refreshed under A, then switch to B and back: refreshed value must persist
jar.find((c) => c.name === 'sid').value = 'A2';
await L.switchTo(S, idB);
assert.equal(val('sid'), 'B1');
await L.switchTo(S, idA);
assert.equal(val('sid'), 'A2');
assert.equal(val('other'), 'keep');

// autosave must not wipe a saved login when all cookies vanish (logout)
jar.splice(0, jar.length, ...jar.filter((c) => c.domain === 'github.com'));
await L.autosave(S);
await L.switchTo(S, idB);
await L.switchTo(S, idA);
assert.equal(val('sid'), 'A2');

// unsaved login is stashed, not destroyed, when creating a new blank account
await L.deleteAccount(S, idA); // active -> null, cookies stay
assert.equal((await L.getState(S)).active, null);
put('sid', 'C1', '.zoho.com');
await L.newBlank(S, 'D');
assert.equal(val('sid'), undefined);
st = await L.getState(S);
assert.ok(st.accounts.some((a) => a.name.startsWith('Account ')), 'auto-stashed account exists');

// expired cookies are not restored
const sites = structuredClone(store.sites);
const first = Object.values(sites[S].accounts).find((a) => a.name.startsWith('Account '));
first.cookies.push({ name: 'old', value: 'x', domain: 'mail.zoho.com', hostOnly: true, path: '/', secure: true, httpOnly: false, sameSite: 'lax', session: false, expirationDate: 1 });
store.sites = sites;
const stashedId = Object.entries(sites[S].accounts).find(([, a]) => a === first)[0];
await L.switchTo(S, stashedId);
assert.equal(val('old'), undefined);
assert.equal(val('sid'), 'C1');

// clearCurrent: keeps the login (stashed or in the active account), clears cookies, leaves no active account
{
  const T = 'clear.test';
  put('sid', 'X1', '.clear.test');
  put('other2', 'keep', 'github.com');
  let c = await L.clearCurrent(T); // nothing saved yet -> auto-stashed
  assert.ok(c.stashed, 'unsaved login stashed');
  assert.equal(jar.some((k) => k.domain.endsWith('clear.test')), false);
  let s2 = await L.getState(T);
  assert.equal(s2.active, null);
  assert.equal(s2.accounts.length, 1);
  await L.switchTo(T, s2.accounts[0].id); // the cleared login is restorable
  const xv = () => jar.find((k) => k.name === 'sid' && k.domain === '.clear.test')?.value;
  assert.equal(xv(), 'X1');
  jar.find((k) => k.name === 'sid' && k.domain === '.clear.test').value = 'X2'; // refreshed while active
  c = await L.clearCurrent(T);
  assert.equal(c.stashed, null, 'active account reused, no extra stash');
  await L.switchTo(T, (await L.getState(T)).accounts[0].id);
  assert.equal(xv(), 'X2');
  assert.equal(val('other2'), 'keep');
}

// cross-domain list: every site with accounts, with an openable url
{
  const all = await L.getAllState();
  const sitesSeen = all.map((x) => x.site);
  assert.ok(sitesSeen.includes('zoho.com') && sitesSeen.includes('clear.test'));
  const z = all.find((x) => x.site === 'zoho.com');
  assert.equal(z.url, 'https://mail.zoho.com/', 'url guessed from host-only cookie');
  await L.touchUrl('zoho.com', 'https://mail.zoho.com/zm/');
  assert.equal((await L.getAllState()).find((x) => x.site === 'zoho.com').url, 'https://mail.zoho.com/zm/');
  await L.touchUrl('never-saved.com', 'https://x.never-saved.com/'); // untracked site is ignored
  assert.ok(!(await L.getAllState()).some((x) => x.site === 'never-saved.com'));
}

// groups: display-only merge of domains
{
  await L.setGroup('zoho.com', 'Zoho');
  await L.setGroup('clear.test', ' Zoho ');
  let all = await L.getAllState();
  assert.equal(all.find((x) => x.site === 'zoho.com').group, 'Zoho');
  assert.equal(all.find((x) => x.site === 'clear.test').group, 'Zoho', 'name is trimmed');
  assert.equal((await L.getState('zoho.com')).group, 'Zoho');
  await L.setGroup('clear.test', '');
  assert.equal((await L.getAllState()).find((x) => x.site === 'clear.test').group, null);
}

// renameGroup moves every site of the group; empty name dissolves it
{
  await L.setGroup('zoho.com', 'Zoho');
  await L.setGroup('clear.test', 'Zoho');
  await L.renameGroup('Zoho', 'ZohoMail');
  let all = await L.getAllState();
  assert.equal(all.find((x) => x.site === 'zoho.com').group, 'ZohoMail');
  assert.equal(all.find((x) => x.site === 'clear.test').group, 'ZohoMail');
  await L.renameGroup('ZohoMail', '');
  all = await L.getAllState();
  assert.ok(all.every((x) => x.group === null));
}

// ================= batch 1: data-safety behaviour =================
{
  const D = 'safe.test';
  const dom = '.safe.test';
  const sidOf = () => jar.find((k) => k.name === 'sid' && k.domain === dom)?.value;
  const live = (n, v, extra = {}) => put(n, v, dom, extra);
  const wipeSite = () => jar.splice(0, jar.length, ...jar.filter((c) => !c.domain.endsWith('safe.test')));

  // --- assertSite: bad input must never reach cookies.getAll ---
  for (const bad of ['', null, undefined, 'a b', '../x', '.a.com', 'a.com/', 'a.com.']) {
    assert.throws(() => L.assertSite(bad), { code: 'invalidSite' }, `reject ${JSON.stringify(bad)}`);
  }
  assert.equal(L.assertSite('Zoho.COM'), 'zoho.com');
  assert.equal(L.assertSite('[::1]'), '[::1]');
  await assert.rejects(L.saveCurrentAs('', 'x'), { code: 'invalidSite' });
  await assert.rejects(L.clearCurrent(null), { code: 'invalidSite' });
  await assert.rejects(L.switchTo('', 'a'), { code: 'invalidSite' });

  // --- switch: target cookies are written BEFORE leftovers are removed, shared ones are not removed ---
  live('sid', 'A1'); live('shared', 'same'); live('onlyA', '1');
  const A = (await L.saveCurrentAs(D, 'A')).id;
  const B = (await L.newBlank(D, 'B')).id;
  live('sid', 'B1'); live('shared', 'same'); live('onlyB', '2');
  await L.autosave(D);
  calls.length = 0;
  await L.switchTo(D, A);
  assert.equal(sidOf(), 'A1');
  assert.ok(jar.some((c) => c.name === 'onlyA') && !jar.some((c) => c.name === 'onlyB'));
  const firstRemove = calls.findIndex((c) => c.startsWith('remove:'));
  const lastSet = calls.map((c) => c.startsWith('set:')).lastIndexOf(true);
  assert.ok(lastSet < firstRemove, 'all sets happen before the first remove: ' + calls.join(','));
  assert.ok(!calls.includes('remove:shared'), 'a cookie present in both accounts is never removed');
  assert.ok(!calls.includes('remove:sid'), 'overwritten cookie is replaced in place, not removed');

  // --- persist before destroy: a storage failure must leave live cookies untouched ---
  live('sid', 'A-refreshed');
  jar.splice(jar.findIndex((c) => c.name === 'sid' && c.domain === dom), 1); // drop dup
  const before = JSON.stringify(jar);
  failStorage = true;
  calls.length = 0;
  await assert.rejects(L.switchTo(D, B), /quota/i);
  await assert.rejects(L.newBlank(D, 'C'), /quota/i);
  await assert.rejects(L.clearCurrent(D), /quota/i);
  failStorage = false;
  assert.equal(JSON.stringify(jar), before, 'cookies untouched when persisting failed');
  assert.equal(calls.length, 0, 'no cookie write/remove was attempted: ' + calls.join(','));

  // --- self-switch is a no-op that keeps rotated tokens ---
  wipeSite(); live('sid', 'T1'); live('k2', 'v'); live('k3', 'v'); live('k4', 'v');
  const S1 = (await L.saveCurrentAs(D, 'S1')).id;
  jar.find((c) => c.name === 'sid' && c.domain === dom).value = 'T2-rotated'; // refreshed, not yet autosaved
  calls.length = 0;
  const r1 = await L.switchTo(D, S1);
  assert.equal(r1.noop, true);
  assert.equal(r1.noReload, true);
  assert.equal(calls.length, 0, 'no cookie touched');
  assert.equal(sidOf(), 'T2-rotated', 'rotated token not rolled back');
  // ...but if the live jar is empty (logged out) switching to the same account restores it
  wipeSite();
  const r2 = await L.switchTo(D, S1);
  assert.ok(!r2.noop);
  assert.equal(sidOf(), 'T1');

  // --- autosave never overwrites a good login with a logout ---
  const snapOf = async () => {
    const sites = store.sites[D];
    return sites.accounts[sites.active].cookies.length;
  };
  assert.equal(await snapOf(), 4);
  wipeSite(); live('tracker', 'x'); // logout leaves just one tracking cookie (4 -> 1)
  await L.autosave(D);
  assert.equal(await snapOf(), 4, 'shrink to <50% is ignored');
  // switching away from the logged-out state must not clobber it either
  const S2 = (await L.newBlank(D, 'S2')).id;
  assert.equal(store.sites[D].accounts[S1].cookies.length, 4, 'saved login survived newBlank');
  await L.switchTo(D, S1);
  assert.equal(sidOf(), 'T1');

  // --- autosave overwrite that looks like a different login keeps the old one in history ---
  wipeSite(); live('sid', 'ME'); live('csrf', 'c'); live('lang', 'en');
  const U = (await L.saveCurrentAs(D, 'U')).id;
  wipeSite(); live('token', 'OTHER'); live('uid', '9'); live('pref', 'x'); // user logs in as someone else by hand
  await L.autosave(D);
  let u = store.sites[D].accounts[U];
  assert.equal(u.cookies.some((c) => c.name === 'token'), true, 'new login is saved');
  assert.equal(u.history.length, 1, 'old snapshot kept');
  assert.ok(u.history[0].cookies.some((c) => c.name === 'sid'));
  // value-only refreshes do NOT create history
  jar.find((c) => c.name === 'token').value = 'OTHER2';
  await L.autosave(D);
  assert.equal(store.sites[D].accounts[U].history.length, 1);
  // restoreHistory swaps and applies to live cookies for the active account
  const rh = await L.restoreHistory(D, U);
  assert.equal(rh.noReload, false);
  assert.ok(jar.some((c) => c.name === 'sid' && c.value === 'ME'));
  assert.ok(!jar.some((c) => c.name === 'token'));
  assert.ok(store.sites[D].accounts[U].history[0].cookies.some((c) => c.name === 'token'), 'swap keeps the other version');
  await assert.rejects(L.restoreHistory(D, 'nope'), { code: 'noHistory' });
  // history is capped
  for (let i = 0; i < 6; i++) {
    wipeSite(); live('a' + i, '1'); live('b' + i, '1'); live('c' + i, '1');
    await L.autosave(D);
  }
  assert.ok(store.sites[D].accounts[U].history.length <= 3, 'history capped at 3');

  // --- delete goes to a trash and can be undone ---
  const delId = (await L.saveCurrentAs(D, 'Del')).id;
  await L.deleteAccount(D, delId);
  assert.equal((await L.getState(D)).accounts.some((a) => a.id === delId), false);
  await L.undeleteAccount(D, delId);
  assert.equal((await L.getState(D)).accounts.some((a) => a.id === delId), true);
  await assert.rejects(L.undeleteAccount(D, delId), { code: 'nothingToRestore' });
  for (let i = 0; i < 7; i++) {
    const id = (await L.saveCurrentAs(D, 'T' + i)).id;
    await L.deleteAccount(D, id);
  }
  assert.ok(store.sites[D].trash.length <= 5, 'trash capped at 5');

  // --- stashedId lets the UI undo a switch of an unsaved login ---
  wipeSite(); live('sid', 'UNSAVED'); live('x', '1');
  store.sites[D].active = null;
  const sw = await L.switchTo(D, S1);
  assert.ok(sw.stashedId, 'unsaved login was stashed');
  await L.switchTo(D, sw.stashedId);
  assert.equal(sidOf(), 'UNSAVED', 'undo brings the unsaved login back');

  // --- restore refuses cookies that do not belong to the site ---
  store.sites[D].accounts[S1].cookies.push({ name: 'evil', value: '1', domain: 'evil.com', hostOnly: true, path: '/', secure: true, httpOnly: false, sameSite: 'lax', session: true });
  const bad = await L.switchTo(D, S1);
  assert.equal(bad.failed, 1);
  assert.ok(!jar.some((c) => c.domain === 'evil.com'), 'nothing written outside the site');

  // --- status roundtrip ---
  await L.setStatus('boom');
  assert.equal((await L.getStatus()).text, 'boom');
  await L.clearStatus();
  assert.equal(await L.getStatus(), null);
}

// ================= batch 2 =================
{
  // --- public suffix list ---
  const bd = L.baseDomain;
  assert.equal(bd('x.github.io'), 'x.github.io');
  assert.equal(bd('deep.x.github.io'), 'x.github.io');
  assert.equal(bd('foo.vercel.app'), 'foo.vercel.app');
  assert.equal(bd('www.baidu.com.cn'), 'baidu.com.cn');
  assert.equal(bd('a.b.ck'), 'a.b.ck');
  assert.equal(bd('www.ck'), 'www.ck');
  assert.equal(bd('github.io'), 'github.io');
  assert.equal(bd('Mail.ZOHO.com.'), 'zoho.com');
  assert.equal(bd('a.b.unknowntld'), 'b.unknowntld');
  assert.equal(L.siteFromUrl('https://accounts.zohocloud.ca/signin'), 'zohocloud.ca');

  // --- expiry detection ---
  const now = Date.UTC(2026, 10, 30);
  const ck = (o) => ({ name: 'n', value: 'v', domain: 'x.com', hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'lax', session: false, ...o });
  const day = 86400;
  assert.equal(L.expiryInfo([], 0, now).state, 'empty');
  assert.equal(L.expiryInfo([ck({ expirationDate: now / 1000 - 10 })], now, now).state, 'expired');
  assert.equal(L.expiryInfo([ck({ expirationDate: now / 1000 + day })], now, now).state, 'soon');
  assert.equal(L.expiryInfo([ck({ expirationDate: now / 1000 + 30 * day })], now, now).state, 'ok');
  // auth cookies (HttpOnly) decide; a short-lived non-HttpOnly cookie does not
  assert.equal(L.expiryInfo([ck({ expirationDate: now / 1000 + 30 * day }), ck({ httpOnly: false, expirationDate: now / 1000 - 5 })], now, now).state, 'ok');
  // the longest-lived auth cookie wins (refresh token) even if another one expired
  assert.equal(L.expiryInfo([ck({ expirationDate: now / 1000 - 5 }), ck({ expirationDate: now / 1000 + 60 * day })], now, now).state, 'ok');
  assert.equal(L.expiryInfo([ck({ session: true })], now - 20 * 86400_000, now).state, 'stale');
  assert.equal(L.expiryInfo([ck({ session: true })], now - 86400_000, now).state, 'session');

  // --- account appearance, pinning, recency order ---
  const M = 'meta.test';
  const mput = (n, v) => put(n, v, '.meta.test');
  mput('sid', '1'); mput('k', '1');
  const m1 = (await L.saveCurrentAs(M, 'Beta')).id;
  const m2 = (await L.newBlank(M, 'Alpha')).id;
  mput('sid', '2'); mput('k', '2');
  await L.autosave(M);
  let st = await L.getState(M);
  assert.equal(st.accounts[0].id, m2, 'most recently used first');
  await L.setAccountMeta(M, m1, { pinned: true, color: 210, emoji: '🏢x', note: ' work mail ' });
  st = await L.getState(M);
  assert.equal(st.accounts[0].id, m1, 'pinned first');
  assert.equal(st.accounts[0].emoji, '🏢x'.length === 3 ? '🏢x' : '🏢x', 'emoji kept (max 2 code points)');
  assert.equal([...st.accounts[0].emoji].length, 2);
  assert.equal(st.accounts[0].note, 'work mail');
  assert.equal(st.accounts[0].color, 210);
  await L.setAccountMeta(M, m1, { color: 999, note: 'x'.repeat(200) });
  st = await L.getState(M);
  assert.equal(st.accounts.find((a) => a.id === m1).color, 210, 'invalid hue ignored');
  assert.equal(st.accounts.find((a) => a.id === m1).note.length, 80, 'note capped');
  await L.setAccountMeta(M, m1, { color: null, emoji: '', note: '', pinned: false });
  const cleaned = st = await L.getState(M);
  assert.equal(cleaned.accounts.find((a) => a.id === m1).pinned, false);
  await assert.rejects(L.setAccountMeta(M, 'nope', { pinned: true }), { code: 'accountNotFound' });
  assert.ok(st.accounts.every((a) => a.expiry && a.expiry.state), 'expiry attached to every account');

  // --- cycling with the keyboard shortcut (name order, wraps) ---
  await L.switchTo(M, m2); // Alpha active
  assert.equal(await L.nextAccount(M, 1), m1, 'Alpha -> Beta');
  await L.switchTo(M, m1);
  assert.equal(await L.nextAccount(M, 1), m2, 'wraps Beta -> Alpha');
  assert.equal(await L.nextAccount(M, -1), m2, 'prev of Beta is Alpha');
  assert.equal(await L.nextAccount('nobody.test', 1), null);

  // --- localStorage sync (opt-in per site) ---
  const SS = 'ls.test';
  const sput = (n, v) => put(n, v, '.ls.test');
  const tab = { id: 7, url: 'https://app.ls.test/home', ls: { token: 'A-token', theme: 'dark' } };
  fakeTabs.push(tab);
  sput('sid', 'A'); sput('k', '1'); sput('c3', '1'); sput('c4', '1'); // >=4 cookies so the logout guard applies
  const a1 = (await L.saveCurrentAs(SS, 'A')).id; // sync is off: nothing captured
  assert.equal(store.sites[SS].accounts[a1].storage, undefined);
  await L.setStorageSync(SS, true);
  assert.equal((await L.getState(SS)).storageSync, true);
  const b1 = (await L.newBlank(SS, 'B')).id; // captures A's storage, then clears the open tab's
  assert.deepEqual(store.sites[SS].accounts[a1].storage, { 'https://app.ls.test': { token: 'A-token', theme: 'dark' } });
  assert.deepEqual(tab.ls, {}, 'new blank account starts with empty localStorage');
  tab.ls.token = 'B-token'; sput('sid', 'B'); sput('k', '2');
  await L.switchTo(SS, a1); // captures B, restores A
  assert.deepEqual(tab.ls, { token: 'A-token', theme: 'dark' });
  assert.deepEqual(store.sites[SS].accounts[b1].storage, { 'https://app.ls.test': { token: 'B-token' } });
  await L.switchTo(SS, b1);
  assert.deepEqual(tab.ls, { token: 'B-token' }, 'A leftovers are cleared');
  // unscriptable tab is tolerated and reported
  tab.broken = true;
  const rb = await L.switchTo(SS, a1);
  assert.equal(rb.storageFailed, 1);
  assert.equal(rb.failed, 0);
  tab.broken = false;
  // a logout (cookies rejected by the shrink guard) must not overwrite the saved storage
  fakeTabs.length = 0;
  fakeTabs.push({ id: 8, url: 'https://app.ls.test/', ls: { junk: '1' } });
  jar.splice(0, jar.length, ...jar.filter((c) => !c.domain.endsWith('ls.test')));
  sput('tracker', 'x');
  await L.switchTo(SS, b1); // persistCurrent(A) sees a logged-out jar
  assert.deepEqual(store.sites[SS].accounts[a1].storage['https://app.ls.test'], { token: 'A-token', theme: 'dark' }, 'storage kept');
  fakeTabs.length = 0;
}

// ---------- backup: validation, encryption, merge ----------
{
  const B = await import('../backup.js');
  const data = await L.exportData();
  assert.ok(!JSON.stringify(data).includes('"history"'), 'history is not exported');
  assert.ok(!JSON.stringify(data).includes('"trash"'), 'trash is not exported');
  const text = await B.buildBackup(data);
  const plain = await B.parseBackup(text);
  assert.equal(plain.skipped, 1, 'only the account poisoned earlier in this test file (foreign cookie) is rejected');
  assert.deepEqual(Object.keys(plain.sites).sort(), Object.keys(data.sites).sort());

  // encrypted round trip
  const enc = await B.buildBackup(data, 'correct horse battery');
  const encObj = JSON.parse(enc);
  assert.equal(encObj.encrypted, true);
  assert.ok(!enc.includes('sid'), 'ciphertext does not leak cookie names');
  await assert.rejects(B.parseBackup(enc), { code: 'needPassphrase' });
  await assert.rejects(B.parseBackup(enc, 'wrong passphrase'), { code: 'wrongPassphrase' });
  const dec = await B.parseBackup(enc, 'correct horse battery');
  assert.deepEqual(Object.keys(dec.sites).sort(), Object.keys(data.sites).sort());
  // tampering is detected (AES-GCM)
  const tampered = { ...encObj, data: encObj.data.slice(0, -6) + (encObj.data.endsWith('AAAAAA') ? 'BBBBBB' : 'AAAAAA') };
  await assert.rejects(B.parseBackup(JSON.stringify(tampered), 'correct horse battery'), { code: 'wrongPassphrase' });
  // absurd KDF parameters are refused (no CPU-burning import)
  await assert.rejects(B.parseBackup(JSON.stringify({ ...encObj, iter: 999_999_999 }), 'x'), { code: 'badCryptoParams' });

  // hostile files
  const base = JSON.parse(text);
  const evil = structuredClone(base);
  const site = Object.keys(evil.sites)[0];
  const acct = Object.values(evil.sites[site].accounts)[0];
  acct.cookies.push({ name: 'x', value: 'y', domain: 'evil.com', hostOnly: true, path: '/', secure: true });
  evil.sites['../etc'] = { accounts: {} };
  evil.sites['sub.zoho.com'] = { accounts: { b: { name: 'n', cookies: [] } } }; // not the registrable domain
  evil.sites['ok.test'] = { accounts: { 'bad id!': { name: 'n', cookies: [] }, fine: { name: ' <b>x</b> '.repeat(10), cookies: [], color: 'red', pinned: 1 } } };
  const v = await B.parseBackup(JSON.stringify(evil));
  assert.ok(!(site in v.sites) || !Object.values(v.sites[site].accounts).some((a) => a.cookies.some((c) => c.domain === 'evil.com')), 'foreign cookie never survives');
  assert.ok(!('../etc' in v.sites) && !('sub.zoho.com' in v.sites), 'bad / non-registrable site keys are dropped');
  assert.ok(v.skipped >= 3);
  assert.ok(v.sites['ok.test'].accounts.fine.name.length <= 30);
  assert.equal(v.sites['ok.test'].accounts.fine.color, undefined);
  assert.equal(v.sites['ok.test'].accounts.fine.pinned, true);
  assert.ok(!('bad id!' in v.sites['ok.test'].accounts));
  // storage origins must belong to the site
  const evil2 = structuredClone(base);
  const s2 = 'ls.test';
  evil2.sites = { [s2]: { accounts: { z: { name: 'z', cookies: [], storage: { 'https://app.ls.test': { a: '1', n: 5 }, 'https://evil.com': { a: '1' }, 'not a url': { a: '1' } } } } } };
  const v2 = await B.parseBackup(JSON.stringify(evil2));
  assert.deepEqual(v2.sites[s2].accounts.z.storage, { 'https://app.ls.test': { a: '1' } }, 'only same-site string values kept');
  await assert.rejects(B.parseBackup('not json'), /JSON/);
  await assert.rejects(B.parseBackup('{"format":"other"}'), { code: 'notBackup' });
  await assert.rejects(B.parseBackup('{"format":"cookie-switcher-backup","v":1}'), { code: 'noAccountData' });

  // merge: nothing is overwritten; clashes become renamed copies; identical content is skipped
  const before = JSON.stringify(store.sites);
  const same = await L.mergeImported(plain);
  assert.equal(same.added, 0, 'importing your own export adds nothing');
  assert.ok(same.duplicates > 0);
  assert.equal(JSON.stringify(store.sites), before, 'nothing changed');
  const changed = structuredClone(plain);
  const [csite, ce] = Object.entries(changed.sites)[0];
  const [cid, cacct] = Object.entries(ce.accounts)[0];
  cacct.cookies = [{ ...cacct.cookies[0] || { name: 'q', value: '1', domain: csite, hostOnly: true, path: '/', secure: true, httpOnly: false, sameSite: 'lax', session: true }, value: 'DIFFERENT' }];
  const names0 = Object.values(store.sites[csite].accounts).map((a) => a.name);
  const merged = await L.mergeImported(changed);
  assert.ok(merged.added >= 1);
  const names1 = Object.values(store.sites[csite].accounts).map((a) => a.name);
  assert.ok(names1.length > names0.length && names1.some((n) => n.includes('(imported)')), 'clash imported as renamed copy');
  assert.ok(store.sites[csite].accounts[cid], 'original kept');
  // fresh import into an empty profile restores everything
  const keep = structuredClone(store.sites);
  for (const k of Object.keys(store.sites)) delete store.sites[k];
  delete store.groups;
  const r = await L.mergeImported(plain);
  assert.ok(r.added > 0);
  assert.deepEqual(Object.keys(store.sites).sort(), Object.keys(plain.sites).sort());
  store.sites = keep;
}

// ================= review fixes =================
{
  const R = 'fix.test';
  const dot = '.fix.test';
  const wipe = () => jar.splice(0, jar.length, ...jar.filter((c) => !c.domain.endsWith('fix.test')));
  const cookie = (name, value, o = {}) => put(name, value, o.domain || dot, o);
  const val = (name, domain) => jar.find((c) => c.name === name && (!domain || c.domain === domain))?.value;

  // --- 1. greedy cookies.remove must not cost us cookies we just wrote ---
  wipe();
  cookie('sid', 'A-host', { domain: 'www.fix.test' });          // A: host-only sid on www
  cookie('a2', '1'); cookie('a3', '1'); cookie('a4', '1');
  const gA = (await L.saveCurrentAs(R, 'A')).id;
  wipe();
  cookie('sid', 'B-domain');                                    // B: domain sid on .fix.test
  cookie('b2', '1'); cookie('b3', '1'); cookie('b4', '1');
  const gB = (await L.saveCurrentAs(R, 'B')).id;
  await L.switchTo(R, gA);
  greedyRemove = true;
  const sw = await L.switchTo(R, gB);                           // removing A's www sid also matches B's .fix.test sid
  greedyRemove = false;
  assert.equal(sw.failed, 0, 'no failures reported');
  assert.equal(val('sid', dot), 'B-domain', 'B login survived the greedy cleanup (re-written after verification)');
  assert.ok(!jar.some((c) => c.name === 'sid' && c.domain === 'www.fix.test'), 'A leftover is gone');
  assert.ok(['b2', 'b3', 'b4'].every((n) => jar.some((c) => c.name === n)), 'all of B is live');

  // --- 2. a logout that leaves only tracking cookies must not overwrite the login ---
  wipe();
  cookie('SESSION', 'tok', { httpOnly: true });
  cookie('csrf', 'c', { httpOnly: true });
  for (let i = 0; i < 9; i++) cookie('ga_' + i, 'x', { httpOnly: false }); // 11 cookies, 2 auth
  const lo = (await L.saveCurrentAs(R, 'LO')).id;
  wipe();
  for (let i = 0; i < 9; i++) cookie('ga_' + i, 'x', { httpOnly: false }); // after logout: 9 trackers, count >= 11/2, overlap high
  await L.autosave(R);
  const kept = store.sites[R].accounts[lo];
  assert.ok(kept.cookies.some((c) => c.name === 'SESSION'), 'login kept although the count did not halve');
  const other = (await L.newBlank(R, 'Other')).id;
  assert.ok(store.sites[R].accounts[lo].cookies.some((c) => c.name === 'SESSION'), 'still there after newBlank');
  // a different login (auth cookies replaced, trackers unchanged) keeps the old snapshot in history
  await L.switchTo(R, lo);
  wipe();
  cookie('NEWSESSION', 'tok2', { httpOnly: true });
  for (let i = 0; i < 9; i++) cookie('ga_' + i, 'x', { httpOnly: false });
  await L.autosave(R);
  const swapped = store.sites[R].accounts[lo];
  assert.ok(swapped.cookies.some((c) => c.name === 'NEWSESSION'));
  assert.ok((swapped.history || []).some((h) => h.cookies.some((c) => c.name === 'SESSION')), 'old login recoverable');

  // --- 4. anonymous leftovers are not stashed as accounts; discard drops an untouched blank account ---
  wipe();
  store.sites[R].active = null;
  const live0 = Object.keys(store.sites[R].accounts).length;
  cookie('trk', '1', { httpOnly: false }); cookie('pref', 'en', { httpOnly: false });
  await L.switchTo(R, lo);
  assert.equal(Object.keys(store.sites[R].accounts).length, live0, 'no junk account created from anonymous cookies');
  const blank = (await L.newBlank(R, 'Blank')).id;
  cookie('csrf_anon', 'x', { httpOnly: false }); // the site hands out an anonymous cookie after the reload
  const undone = await L.switchTo(R, lo, { discard: blank });
  assert.equal(store.sites[R].accounts[blank], undefined, 'blank account dropped');
  assert.equal(undone.stashedId, null);
  // but if a real login landed in the blank account, it is kept
  const blank2 = (await L.newBlank(R, 'Blank2')).id;
  cookie('SESSION', 'real-login', { httpOnly: true });
  await L.switchTo(R, lo, { discard: blank2 });
  assert.ok(store.sites[R].accounts[blank2], 'account that received a login is kept');
  assert.ok(store.sites[R].accounts[blank2].cookies.some((c) => c.value === 'real-login'));

  // --- 5. restoreHistory folds unsaved live cookies in first ---
  wipe();
  cookie('SESSION', 'one', { httpOnly: true }); cookie('k1', '1'); cookie('k2', '1');
  const rh = (await L.saveCurrentAs(R, 'RH')).id;
  wipe();
  cookie('OTHERAUTH', 'two', { httpOnly: true }); cookie('k9', '1'); cookie('k8', '1');
  await L.autosave(R); // different login -> history has "one"
  cookie('fresh_unsaved', 'zzz', { httpOnly: true }); // not autosaved yet
  await L.restoreHistory(R, rh);
  const hist = store.sites[R].accounts[rh].history;
  assert.ok(hist.some((h) => h.cookies.some((c) => c.name === 'fresh_unsaved')), 'unsaved cookie ended up in history, not lost');

  // --- site names that collide with Object.prototype keys ---
  for (const weird of ['constructor', 'toString', 'hasOwnProperty']) {
    assert.deepEqual((await L.getState(weird)).accounts, [], weird + ' behaves like any other empty site');
  }
  put('sid', '1', 'constructor', { hostOnly: true });
  await L.saveCurrentAs('constructor', 'weird');
  assert.equal((await L.getState('constructor')).accounts.length, 1);
  assert.equal((await L.getAllState()).some((x) => x.site === 'constructor'), true);
  jar.splice(0, jar.length, ...jar.filter((c) => c.domain !== 'constructor'));
}

// backup hardening
{
  const B = await import('../backup.js');
  const mk = (accounts) => JSON.stringify({ format: 'cookie-switcher-backup', v: 1, sites: { 'h.test': { accounts } } });
  const okAcct = { name: 'x', cookies: [] };
  const raw = '{"__proto__x":{"name":"x","cookies":[]},"__proto__":{"name":"p","cookies":[]},"constructor":{"name":"c","cookies":[]},"prototype":{"name":"p","cookies":[]},"good":{"name":"g","cookies":[],"lastUsed":9e15,"savedAt":-5}}';
  const v = await B.parseBackup(`{"format":"cookie-switcher-backup","v":1,"sites":{"h.test":{"accounts":${raw}}}}`);
  const ids = Object.keys(v.sites['h.test'].accounts);
  assert.deepEqual(ids.sort(), ['__proto__x', 'good'].sort(), 'reserved ids dropped');
  assert.equal(v.sites['h.test'].accounts.good.lastUsed, undefined, 'absurd lastUsed dropped');
  assert.ok(v.sites['h.test'].accounts.good.savedAt > 0, 'negative savedAt replaced');
  assert.ok(v.skipped >= 3);
  const many = {};
  for (let i = 0; i < 105; i++) many['id' + i] = okAcct;
  const v2 = await B.parseBackup(mk(many));
  assert.equal(Object.keys(v2.sites['h.test'].accounts).length, 100);
  assert.equal(v2.skipped, 5, 'accounts beyond the limit are counted as skipped');
}

// duplicate detection must not depend on key order or cookie order (chrome.storage sorts keys)
{
  const D2 = 'order.test';
  put('sid', 'v', '.order.test'); put('k2', 'x', '.order.test');
  await L.saveCurrentAs(D2, 'O');
  const data = await L.exportData();
  const shuffled = structuredClone(data);
  for (const a of Object.values(shuffled.sites[D2].accounts)) {
    a.cookies = a.cookies.reverse().map((c) => Object.fromEntries(Object.entries(c).sort(([x], [y]) => x.localeCompare(y))));
  }
  const rr = await L.mergeImported(shuffled);
  assert.equal(rr.added >= 0, true);
  assert.equal(Object.values(store.sites[D2].accounts).some((a) => a.name.includes('(imported)')), false, 'reordered identical account is a duplicate, not an "(imported)" copy');
  jar.splice(0, jar.length, ...jar.filter((c) => !c.domain.endsWith('order.test')));
}

// ---- partitioned (CHIPS) cookies ----
{
  const P = 'chips.test';
  const own = { topLevelSite: 'https://chips.test', hasCrossSiteAncestor: false };
  const emb = { topLevelSite: 'https://host.example', hasCrossSiteAncestor: true };
  const pput = (name, value, partitionKey) => put(name, value, '.chips.test', { sameSite: 'no_restriction', partitionKey });
  jar.splice(0, jar.length);
  put('sid', 'A', '.chips.test');                 // unpartitioned login
  pput('pck', 'A-own', own);                      // first-party partitioned
  pput('pck', 'A-emb', emb);                      // same name embedded elsewhere: separate cookie
  const a = (await L.saveCurrentAs(P, 'A')).id;
  const saved = store.sites[P].accounts[a].cookies;
  assert.equal(saved.length, 3, 'partitioned cookies are part of the snapshot');
  assert.deepEqual(saved.find((c) => c.value === 'A-emb').partitionKey, emb);
  assert.equal(saved.find((c) => c.name === 'sid').partitionKey, undefined, 'unpartitioned cookie gets no partitionKey');

  // second account with different values, then switch back and forth
  const b = (await L.newBlank(P, 'B')).id;
  assert.equal(jar.filter((c) => c.domain.endsWith('chips.test')).length, 0, 'clearing removes partitioned cookies too');
  put('sid', 'B', '.chips.test'); pput('pck', 'B-own', own);
  await L.autosave(P);
  await L.switchTo(P, a);
  const live = jar.filter((c) => c.domain.endsWith('chips.test'));
  assert.equal(live.length, 3);
  assert.equal(live.find((c) => c.value === 'A-own').partitionKey.topLevelSite, 'https://chips.test');
  assert.equal(live.find((c) => c.value === 'A-emb').partitionKey.hasCrossSiteAncestor, true);
  assert.ok(!live.some((c) => c.value.startsWith('B')), 'no leftovers of the other account');
  await L.switchTo(P, b);
  const liveB = jar.filter((c) => c.domain.endsWith('chips.test'));
  assert.deepEqual(liveB.map((c) => c.value).sort(), ['B', 'B-own'], 'embedded partition of A is gone, B has only its own');
  assert.ok(liveB.find((c) => c.value === 'B-own').partitionKey, 'partition survives the switch');

  // greedy remove must not delete a cookie in another partition
  greedyRemove = true;
  await L.switchTo(P, a);
  greedyRemove = false;
  assert.equal(jar.filter((c) => c.domain.endsWith('chips.test')).length, 3, 'all three restored under greedy remove');

  assert.equal(calls.some((x) => x === 'remove:pck'), false, 'partitioned cookies are always removed with their partitionKey');

  // old Chrome (getAll rejects partitionKey): falls back to unpartitioned cookies only, nothing crashes
  unsupportedPartitionKey = true;
  put('sid', 'O', '.old.test'); put('pck', 'O-p', '.old.test', { partitionKey: own });
  const o = (await L.saveCurrentAs('old.test', 'x')).id;
  unsupportedPartitionKey = false;
  assert.deepEqual(store.sites['old.test'].accounts[o].cookies.map((c) => c.name), ['sid'], 'old Chrome: only unpartitioned cookies are saved');

  // backup import: partitionKey is validated
  const B = await import('../backup.js');
  const mkb = (pk) => JSON.stringify({ format: 'cookie-switcher-backup', v: 1, sites: { [P]: { accounts: { x: { name: 'x', cookies: [{ name: 'n', value: 'v', domain: '.chips.test', path: '/', secure: true, partitionKey: pk }] } } } } });
  const okImp = await B.parseBackup(mkb({ topLevelSite: 'https://host.example', hasCrossSiteAncestor: true, junk: 1 }));
  assert.deepEqual(okImp.sites[P].accounts.x.cookies[0].partitionKey, { topLevelSite: 'https://host.example', hasCrossSiteAncestor: true }, 'unknown keys stripped');
  for (const bad of ['host.example', 'javascript:alert(1)', 'https://host.example/path', { topLevelSite: 5 }, { topLevelSite: 'ftp://x.test' }, { topLevelSite: 'https://host.example', hasCrossSiteAncestor: 'yes' }, null]) {
    const r = await B.parseBackup(mkb(bad));
    assert.ok(!r.sites[P] || Object.keys(r.sites[P].accounts).length === 0, 'rejected: ' + JSON.stringify(bad));
  }
  // round trip keeps the partition
  const exp = await B.parseBackup(await B.buildBackup(await L.exportData()));
  assert.ok(Object.values(exp.sites[P].accounts).some((acc) => acc.cookies.some((c) => c.partitionKey?.topLevelSite === 'https://host.example')), 'export/import keeps partitionKey');
  jar.splice(0, jar.length);
}

console.log('all tests passed');
