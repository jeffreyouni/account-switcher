// Backup file format, optional passphrase encryption and strict validation of imported data.
// Imported files are untrusted: everything is rebuilt field by field from a whitelist, and every
// cookie / storage origin must belong to the site it is filed under.

import { assertSite, baseDomain, siteFromUrl } from './lib.js';
import { t, AppError } from './i18n.js';

const FORMAT = 'cookie-switcher-backup';
const PBKDF2_ITER = 600_000;
const LIMITS = { sites: 200, accounts: 100, cookies: 400, storageKeys: 2000, storageChars: 1_000_000 };

// ---------- encryption (PBKDF2-SHA256 -> AES-256-GCM) ----------
const b64 = (buf) => {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(pass, salt, iter) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encrypt(text, pass, iter = PBKDF2_ITER) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(pass, salt, iter);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return { format: FORMAT, v: 1, encrypted: true, kdf: 'PBKDF2-SHA256', iter, salt: b64(salt), iv: b64(iv), data: b64(data) };
}

async function decrypt(file, pass) {
  const iter = Number(file.iter);
  if (!Number.isInteger(iter) || iter < 100_000 || iter > 5_000_000) throw new AppError('badCryptoParams');
  try {
    const key = await deriveKey(pass, unb64(file.salt), iter);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(file.iv) }, key, unb64(file.data));
    return new TextDecoder().decode(plain);
  } catch {
    throw new AppError('wrongPassphrase');
  }
}

// ---------- export ----------
// `data` comes from lib.exportData(). Returns the file content as a string.
export async function buildBackup(data, passphrase, iter) {
  const body = { format: FORMAT, v: 1, exportedAt: new Date().toISOString(), ...data };
  if (!passphrase) return JSON.stringify(body, null, 1);
  return JSON.stringify(await encrypt(JSON.stringify(body), passphrase, iter));
}

// ---------- import ----------
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => typeof v === 'string' && v.length <= max;
const SAMESITE = ['no_restriction', 'lax', 'strict', 'unspecified'];
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
// timestamps from a file are untrusted: a huge `lastUsed` would pin an account to the top forever
const cleanTime = (t) => (Number.isFinite(t) && t > 0 && t <= Date.now() + 86_400_000 ? t : null);

function cleanCookie(c, site) {
  if (!isObj(c) || !str(c.name, 4096) || !str(c.value, 8192) || !str(c.domain, 255) || !str(c.path, 2048)) return null;
  if (!c.path.startsWith('/') || !/^[a-z0-9.\-[\]:]+$/i.test(c.domain)) return null;
  const d = c.domain.replace(/^\./, '').toLowerCase();
  if (d !== site && !d.endsWith('.' + site)) return null; // must belong to the site it is filed under
  const out = {
    name: c.name,
    value: c.value,
    domain: c.domain,
    hostOnly: !!c.hostOnly,
    path: c.path,
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    sameSite: SAMESITE.includes(c.sameSite) ? c.sameSite : 'unspecified',
    session: !!c.session,
  };
  if (!out.session) {
    if (typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate)) out.expirationDate = c.expirationDate;
    else out.session = true;
  }
  if (c.partitionKey !== undefined) {
    // CHIPS: topLevelSite is a serialized site such as "https://example.com"; anything else is rejected
    const p = c.partitionKey;
    if (!isObj(p) || !str(p.topLevelSite, 255)) return null;
    let u;
    try {
      u = new URL(p.topLevelSite);
    } catch {
      return null;
    }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== p.topLevelSite) return null;
    if (p.hasCrossSiteAncestor !== undefined && typeof p.hasCrossSiteAncestor !== 'boolean') return null;
    out.partitionKey = { topLevelSite: p.topLevelSite };
    if (p.hasCrossSiteAncestor !== undefined) out.partitionKey.hasCrossSiteAncestor = p.hasCrossSiteAncestor;
  }
  return out;
}

function cleanStorage(st, site) {
  if (!isObj(st)) return null;
  const out = {};
  for (const [origin, items] of Object.entries(st)) {
    let u;
    try {
      u = new URL(origin);
    } catch {
      continue;
    }
    if (u.origin !== origin || siteFromUrl(origin) !== site || !isObj(items)) continue;
    const keys = Object.keys(items);
    if (keys.length > LIMITS.storageKeys) continue;
    const clean = {};
    for (const k of keys) if (typeof items[k] === 'string') clean[k] = items[k];
    if (JSON.stringify(clean).length <= LIMITS.storageChars) out[origin] = clean;
  }
  return Object.keys(out).length ? out : null;
}

function cleanAccount(a, site) {
  if (!isObj(a) || !Array.isArray(a.cookies) || a.cookies.length > LIMITS.cookies) return null;
  const cookies = a.cookies.map((c) => cleanCookie(c, site));
  if (cookies.some((c) => !c)) return null; // one foreign cookie makes the whole account untrustworthy
  const out = {
    name: (typeof a.name === 'string' && a.name.trim().slice(0, 30)) || t('defaultAccountNameShort'),
    cookies,
    savedAt: cleanTime(a.savedAt) ?? Date.now(),
  };
  if (cleanTime(a.lastUsed)) out.lastUsed = cleanTime(a.lastUsed);
  if (Number.isInteger(a.color) && a.color >= 0 && a.color < 360) out.color = a.color;
  if (typeof a.emoji === 'string' && a.emoji) out.emoji = [...a.emoji].slice(0, 2).join('');
  if (typeof a.note === 'string' && a.note.trim()) out.note = a.note.trim().slice(0, 80);
  if (a.pinned) out.pinned = true;
  const st = cleanStorage(a.storage, site);
  if (st) out.storage = st;
  return out;
}

// Rebuilds {sites, groups} from untrusted input; returns {sites, groups, skipped}.
export function validateBackup(obj) {
  if (!isObj(obj) || obj.format !== FORMAT || obj.v !== 1) throw new AppError('notBackup');
  if (!isObj(obj.sites)) throw new AppError('noAccountData');
  const sites = Object.create(null);
  let skipped = 0;
  const siteEntries = Object.entries(obj.sites);
  skipped += Math.max(0, siteEntries.length - LIMITS.sites); // entries beyond the limit are dropped, say so
  for (const [rawSite, e] of siteEntries.slice(0, LIMITS.sites)) {
    let site;
    try {
      site = assertSite(rawSite);
    } catch {
      skipped++;
      continue;
    }
    if (baseDomain(site) !== site || !isObj(e) || !isObj(e.accounts)) {
      skipped++;
      continue;
    }
    const accounts = {};
    const acctEntries = Object.entries(e.accounts);
    skipped += Math.max(0, acctEntries.length - LIMITS.accounts);
    for (const [id, a] of acctEntries.slice(0, LIMITS.accounts)) {
      const clean = /^[A-Za-z0-9_-]{1,40}$/.test(id) && !RESERVED_IDS.has(id) ? cleanAccount(a, site) : null;
      if (clean) accounts[id] = clean;
      else skipped++;
    }
    if (!Object.keys(accounts).length) continue;
    const entry = { accounts, storage: !!e.storage };
    if (typeof e.url === 'string' && siteFromUrl(e.url) === site) entry.url = new URL(e.url).origin + '/';
    sites[site] = entry;
  }
  const groups = {};
  if (isObj(obj.groups)) {
    for (const [s, g] of Object.entries(obj.groups)) if (sites[s] && str(g, 30) && g.trim()) groups[s] = g.trim();
  }
  return { sites, groups, skipped };
}

// Re-validates data that already went through validateBackup (the background worker does not trust its callers).
export function revalidateClean(data) {
  if (!isObj(data)) throw new AppError('notBackup');
  return validateBackup({ format: FORMAT, v: 1, sites: data.sites, groups: data.groups });
}

// Text of a backup file (plain or encrypted) -> validated data. an error with code `needPassphrase` tells the UI to ask.
export async function parseBackup(text, passphrase) {
  let file;
  try {
    file = JSON.parse(text);
  } catch {
    throw new AppError('notJson');
  }
  if (isObj(file) && file.encrypted) {
    if (!passphrase) {
      throw new AppError('needPassphrase');
    }
    try {
      file = JSON.parse(await decrypt(file, passphrase));
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('unparseable');
    }
  }
  return validateBackup(file);
}
