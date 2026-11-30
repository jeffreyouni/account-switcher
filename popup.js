import { getState, getAllState, getStatus, siteFromUrl } from './lib.js';
import { t, applyI18n } from './i18n.js';

const $ = (id) => document.getElementById(id);
const h = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

let tab = null;
let site = null;
let ctx = { all: [], cur: null, groupNames: [], q: '' };
let collapsed = new Set(); // collapsed group names (persisted)
let sel = -1; // keyboard-selected row index

// ---------- plumbing ----------
const send = (type, extra = {}) =>
  chrome.runtime
    .sendMessage({ type, site, tabId: tab ? tab.id : null, tabUrl: tab ? tab.url : null, ...extra })
    .then((r) => {
      if (!r || !r.ok) throw Object.assign(new Error((r && r.error) || t('errActionFailed')), { code: r && r.code });
      return r;
    });

let toastTimer;
// opts: `true` for an error, or { err, action: { label, fn } } for a toast with an undo button
function toast(text, opts = {}) {
  const o = opts === true ? { err: true } : opts || {};
  const box = $('toast');
  box.textContent = '';
  box.append(h('span', null, text));
  if (o.action) {
    const b = h('button', null, o.action.label);
    b.addEventListener('click', () => {
      box.hidden = true;
      guard(o.action.fn)();
    });
    box.append(b);
  }
  box.className = o.err ? 'err' : '';
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), o.action ? 7000 : o.err ? 5000 : 2600);
}
const guard = (fn) => async (...a) => {
  try {
    await fn(...a);
  } catch (e) {
    toast(e.message, true);
  }
};

const loadUi = async () => {
  try {
    const r = await chrome.storage.local.get('ui');
    collapsed = new Set((r.ui && r.ui.collapsed) || []);
  } catch {
    /* ignore */
  }
};
const saveUi = () => chrome.storage.local.set({ ui: { collapsed: [...collapsed] } }).catch(() => {});

function avatar(el, text, a = {}) {
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  const hue = Number.isInteger(a.color) ? a.color : hash % 360;
  el.style.background = `hsl(${hue} 55% 45%)`;
  el.textContent = a.emoji || ([...text.replace(/^\W+/, '')][0] || '?').toUpperCase();
}

// ---------- search ----------
const has = (text, q) => (text || '').toLowerCase().includes(q);
// A hit on the site or group name keeps all its accounts; otherwise filter by account name.
function visibleAccounts(o, q) {
  if (!q || has(o.site, q) || has(o.group, q)) return o.accounts;
  return o.accounts.filter((a) => has(a.name, q) || has(a.note, q));
}

// ---------- popover menu (group picker) ----------
function closeMenu() {
  const m = $('menu');
  m.hidden = true;
  m.textContent = '';
}
function placeMenu(anchor) {
  const m = $('menu');
  m.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth;
  m.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
  const below = r.bottom + 4;
  m.style.top = (below + m.offsetHeight > window.innerHeight ? Math.max(8, r.top - m.offsetHeight - 4) : below) + 'px';
}
const setGroup = guard(async (target, name) => {
  await send('setGroup', { site: target, name });
  closeMenu();
  await render();
});

function openGroupMenu(anchor, target, current) {
  const m = $('menu');
  m.textContent = '';
  const item = (label, { check, cls, onClick }) => {
    const b = h('button', 'mi' + (cls ? ' ' + cls : ''));
    b.append(h('span', 'ck', check ? '✓' : ''), h('span', null, label));
    b.addEventListener('click', onClick);
    m.append(b);
  };
  for (const g of ctx.groupNames) item(g, { check: g === current, onClick: () => setGroup(target, g) });
  if (current) item(t('menuUngroup'), { cls: 'muted', onClick: () => setGroup(target, '') });
  if (ctx.groupNames.length || current) m.append(h('div', 'sep'));
  item(t('menuNewGroup'), {
    onClick: (e) => {
      e.stopPropagation();
      m.textContent = '';
      const box = h('div', 'newg');
      const inp = h('input');
      inp.placeholder = t('phGroupName');
      inp.maxLength = 30;
      const ok = h('button', 'btn primary', t('btnCreate'));
      const go = () => inp.value.trim() && setGroup(target, inp.value.trim());
      ok.addEventListener('click', go);
      inp.addEventListener('keydown', (ev) => ev.key === 'Enter' && go());
      box.append(inp, ok);
      m.append(box);
      placeMenu(anchor);
      inp.focus();
    },
  });
  placeMenu(anchor);
}

// ---------- rows ----------
function startRename(row, a, target) {
  row.classList.add('editing');
  const nameEl = row.querySelector('.name');
  const inp = h('input', 'rn');
  inp.value = a.name;
  inp.maxLength = 30;
  nameEl.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    try {
      const n = inp.value.trim();
      if (commit && n && n !== a.name) await send('rename', { site: target, id: a.id, name: n });
    } catch (e) {
      toast(e.message, true);
    }
    await render(); // always restore the row, even when the rename failed
  };
  inp.addEventListener('click', (e) => e.stopPropagation());
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  inp.addEventListener('blur', () => finish(true));
}

function startDelete(row, a, target) {
  row.classList.add('confirming');
  const acts = row.querySelector('.acts');
  acts.textContent = '';
  const yes = h('button', 'mini danger', t('btnDelete'));
  const no = h('button', 'mini', t('btnCancel'));
  yes.addEventListener(
    'click',
    guard(async (e) => {
      e.stopPropagation();
      await send('remove', { site: target, id: a.id });
      toast(t('toastDeleted', a.name), {
        action: {
          label: t('btnUndo'),
          fn: async () => {
            await send('undelete', { site: target, id: a.id });
            toast(t('toastRestored'));
            await render();
          },
        },
      });
      await render();
    }),
  );
  no.addEventListener('click', (e) => {
    e.stopPropagation();
    render();
  });
  acts.append(h('span', 'cf', t('confirmDelete')), yes, no);
}

// After switching: report problems, otherwise offer to undo (back to the previous account,
// or to the login that was auto-stashed because it had no account yet).
async function afterSwitch(name, r, prevId, undoFn) {
  if (r.failed) return toast(t('toastRestoreFailed', r.failed), true);
  const undoId = prevId || r.stashedId;
  if (r.noop || !undoId) return toast(r.noop ? t('toastAlreadyCurrent', name) : t('toastSwitched', name));
  toast(t('toastSwitched', name), {
    action: {
      label: t('btnUndo'),
      fn: async () => {
        await undoFn(undoId);
        toast(t('toastUndone'));
        await render();
      },
    },
  });
}

// Expiry hint shown next to the account's meta line.
function expiryTag(ex) {
  const days = (ms) => Math.max(1, Math.ceil(ms / 86400000));
  if (!ex) return null;
  if (ex.state === 'expired') return { text: t('expiryExpired'), cls: 'bad', tip: t('expiryExpiredTip') };
  if (ex.state === 'soon') return { text: t('expirySoon', days(ex.until - Date.now())), cls: 'warn', tip: t('expirySoonTip') };
  if (ex.state === 'stale') return { text: t('expiryStale', Math.floor(ex.age / 86400000)), cls: 'warn', tip: t('expiryStaleTip') };
  return null;
}

const HUES = [0, 25, 45, 140, 175, 210, 260, 320];

// All per-account actions in one popover: rename, pin, colour, emoji, note, history, delete.
function openAccountMenu(anchor, row, a, target) {
  const m = $('menu');
  m.textContent = '';
  const only = target === site ? {} : { tabId: null, tabUrl: null };
  const setMeta = guard(async (meta) => {
    await send('setMeta', { site: target, id: a.id, meta, ...only });
    closeMenu();
    await render();
  });
  const item = (label, fn, cls) => {
    const b = h('button', 'mi' + (cls ? ' ' + cls : ''));
    b.append(h('span', 'ck'), h('span', null, label));
    b.addEventListener('click', () => {
      closeMenu();
      fn();
    });
    m.append(b);
  };
  const field = (placeholder, value, max, key) => {
    const box = h('div', 'newg');
    const inp = h('input');
    inp.placeholder = placeholder;
    inp.maxLength = max;
    inp.value = value;
    const ok = h('button', 'btn', t('btnOk'));
    const go = () => setMeta({ [key]: inp.value });
    ok.addEventListener('click', go);
    inp.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    box.append(inp, ok);
    m.append(box);
  };

  item(t('menuRename'), () => startRename(row, a, target));
  item(a.pinned ? t('menuUnpin') : t('menuPin'), () => setMeta({ pinned: !a.pinned }));
  m.append(h('div', 'sep'));
  const sw = h('div', 'swatches');
  const none = h('button', 'swatch none', t('btnDefaultColor'));
  none.addEventListener('click', () => setMeta({ color: null }));
  sw.append(none);
  for (const hue of HUES) {
    const b = h('button', 'swatch' + (a.color === hue ? ' on' : ''));
    b.style.background = `hsl(${hue} 55% 45%)`;
    b.title = t('titleSetColor');
    b.addEventListener('click', () => setMeta({ color: hue }));
    sw.append(b);
  }
  m.append(sw);
  field(t('phEmoji'), a.emoji, 4, 'emoji');
  field(t('phNote'), a.note, 80, 'note');
  m.append(h('div', 'sep'));
  if (a.history) {
    item(t('menuRestorePrev'), guard(async () => {
      const r = await send('restoreHistory', { site: target, id: a.id, ...only });
      toast(r.failed ? t('toastRestoredPrevPartial', r.failed) : t('toastRestoredPrev'), !!r.failed);
      await render();
    }));
  }
  item(t('menuDeleteEllipsis'), () => startDelete(row, a, target), 'danger');
  placeMenu(anchor);
}

// `opts.pickActive`: clicking the already-active account still runs onPick (used for other
// sites, where the click means "open that site").
function makeRow(a, isActive, target, onPick, opts = {}) {
  const row = h('div', 'row' + (isActive ? ' active' : ''));
  const av = h('div', 'av');
  avatar(av, a.name, a);
  const txt = h('div', 'txt');
  const meta = h('div', 'meta', a.note || (a.count ? t('metaCookies', a.count) : t('metaBlank')));
  const tag = expiryTag(a.expiry);
  if (tag) {
    const tg = h('span', 'tag ' + tag.cls, tag.text);
    tg.title = tag.tip;
    meta.append(' · ', tg);
  }
  txt.append(h('div', 'name', a.name), meta);
  const acts = h('div', 'acts');
  const more = h('button', 'ib', '⋯');
  more.title = t('titleMore');
  acts.append(more);
  row.append(av, txt);
  if (a.pinned) row.append(h('span', 'pin', '★'));
  if (isActive) row.append(h('span', 'badge', t('badgeCurrent')));
  row.append(acts);

  row.addEventListener(
    'click',
    guard(async () => {
      if ((isActive && !opts.pickActive) || row.classList.contains('editing') || row.classList.contains('confirming')) return;
      await onPick();
      await render();
    }),
  );
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    openAccountMenu(more, row, a, target);
  });
  return row;
}

// ---------- sections ----------
function groupChip(target, group) {
  const b = h('button', 'chip' + (group ? ' set' : ''), group || t('chipGroup'));
  b.title = t('titleSetGroup');
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    openGroupMenu(b, target, group);
  });
  return b;
}

function renderHeader() {
  const { cur } = ctx;
  if (!site) {
    $('site').textContent = t('headerTitle');
    $('hint').textContent = t('hintNotWebsite');
    avatar($('curAv'), '⇄');
    $('grp').hidden = true;
    return;
  }
  $('site').textContent = site;
  avatar($('curAv'), site);
  const activeAcc = cur.accounts.find((a) => a.id === cur.active);
  $('hint').textContent = activeAcc
    ? t('hintCurrent', activeAcc.name)
    : cur.liveCount
      ? t('hintSignedInUnsaved', cur.liveCount)
      : t('hintSignedOut');
  const g = $('grp');
  g.hidden = false;
  g.className = 'chip' + (cur.group ? ' set' : '');
  g.textContent = cur.group || t('chipGroup');
  g.title = t('titleSetGroup');
  g.onclick = (e) => {
    e.stopPropagation();
    openGroupMenu(g, site, cur.group);
  };
}

function renderCurrent() {
  const box = $('curSec');
  box.textContent = '';
  if (!site) return;
  const { cur, q } = ctx;
  if (cur.liveCount && !cur.active) {
    const b = h('div', 'banner', t('bannerUnsaved'));
    b.addEventListener('click', () => $('name').focus());
    box.append(b);
  }
  if (!cur.accounts.length) {
    box.append(
      h('div', 'empty', cur.liveCount ? t('emptyNoAccounts') : t('emptySignInFirst')),
    );
    return;
  }
  for (const a of visibleAccounts({ ...cur, site }, q)) {
    box.append(
      makeRow(a, a.id === cur.active, site, async () => {
        const prev = cur.active;
        const r = await send('switchTo', { id: a.id });
        await afterSwitch(a.name, r, prev, (id) => send('switchTo', { id }));
      }),
    );
  }
}

function startGroupRename(head, name) {
  const label = head.querySelector('.gname');
  const inp = h('input');
  inp.value = name;
  inp.maxLength = 30;
  label.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    try {
      const n = inp.value.trim();
      if (commit && n !== name) await send('renameGroup', { from: name, to: n });
    } catch (e) {
      toast(e.message, true);
    }
    await render();
  };
  inp.addEventListener('click', (e) => e.stopPropagation());
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  inp.addEventListener('blur', () => finish(true));
}

function renderOthers() {
  const box = $('others');
  box.textContent = '';
  const { all, q } = ctx;
  const buckets = new Map(); // group name ('' = none) -> [{o, accounts}]
  for (const o of all.filter((x) => x.site !== site)) {
    const accounts = visibleAccounts(o, q);
    if (!accounts.length) continue;
    const key = o.group || '';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ o, accounts });
  }
  const names = [...buckets.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b));
  if (buckets.has('')) names.push('');
  const grouped = names.some(Boolean);
  if (!grouped && names.length && site) box.append(h('div', 'title', t('titleOtherSites')));

  for (const name of names) {
    const items = buckets.get(name);
    const isCollapsed = grouped && name && collapsed.has(name) && !q;
    if (grouped) {
      const head = h('div', 'grp');
      const total = items.reduce((n, x) => n + x.accounts.length, 0);
      head.append(h('span', 'chev', name ? (isCollapsed ? '▶' : '▼') : ''));
      head.append(h('span', 'gname', name || t('groupUngrouped')), h('span', 'cnt', `· ${total}`), h('span', 'sp'));
      if (name) {
        const ren = h('button', 'ib', '✎');
        ren.title = t('titleRenameGroup');
        ren.addEventListener('click', (e) => {
          e.stopPropagation();
          startGroupRename(head, name);
        });
        head.append(ren);
        head.addEventListener('click', () => {
          if (collapsed.has(name)) collapsed.delete(name);
          else collapsed.add(name);
          saveUi();
          render();
        });
      }
      box.append(head);
    }
    if (isCollapsed) continue;
    for (const { o, accounts } of items) {
      const sec = h('div', 'sec' + (name ? ' ing' : ''));
      sec.append(h('span', null, o.site), groupChip(o.site, o.group));
      const wrap = h('div', grouped ? 'grouped' : '');
      for (const a of accounts) {
        const open = (id) => send('openSwitch', { site: o.site, id, tabId: null, tabUrl: null });
        wrap.append(
          makeRow(
            a,
            a.id === o.active,
            o.site,
            async () => afterSwitch(a.name, await open(a.id), o.active, open),
            { pickActive: true },
          ),
        );
      }
      box.append(sec, wrap);
    }
  }
}

function renderFooter() {
  $('foot').hidden = !site;
  if (!site) return;
  const live = ctx.cur.liveCount > 0;
  $('save').disabled = !live;
  $('save').title = live ? t('titleSave') : t('titleSaveDisabled');
  $('sync').checked = !!ctx.cur.storageSync;
}

function applySel() {
  const rs = [...document.querySelectorAll('#main .row')];
  rs.forEach((r, i) => r.classList.toggle('sel', i === sel));
  if (rs[sel]) rs[sel].scrollIntoView({ block: 'nearest' });
}

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const q = $('q').value.trim().toLowerCase();
  const [all, cur, status] = await Promise.all([getAllState(), site ? getState(site) : null, getStatus()]);
  if (seq !== renderSeq) return; // a newer render started meanwhile; its result wins
  const groupNames = [...new Set(all.map((x) => x.group).concat(cur && cur.group).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
  ctx = { all, cur, groupNames, q };
  $('status').hidden = !status;
  if (status) $('status').textContent = t('statusDismiss', status.text);
  renderHeader();
  renderCurrent();
  renderOthers();
  renderFooter();
  $('none').hidden = !q || !!document.querySelector('#main .row');
  sel = Math.min(sel, document.querySelectorAll('#main .row').length - 1);
  applySel();
}

// ---------- footer actions ----------
function setupFooter() {
  $('save').addEventListener(
    'click',
    guard(async () => {
      await send('saveCurrent', { name: $('name').value.trim() });
      $('name').value = '';
      toast(t('toastSaved'));
      await render();
    }),
  );
  $('sync').addEventListener(
    'change',
    guard(async () => {
      await send('setStorageSync', { on: $('sync').checked });
      toast($('sync').checked ? t('toastSyncOn') : t('toastSyncOff'));
    }),
  );
  $('gear').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('name').addEventListener('keydown', (e) => e.key === 'Enter' && !$('save').disabled && $('save').click());

  // Confirm panel: a one-shot onOk callback, shown in place of the action buttons.
  let onOk = null;
  const showConfirm = (text, ok) => {
    onOk = ok;
    $('confirmText').textContent = text || '';
    $('confirm').hidden = !ok;
    $('actions').hidden = !!ok;
  };
  $('confirmNo').addEventListener('click', () => showConfirm());
  $('confirmOk').addEventListener(
    'click',
    guard(async () => {
      const fn = onOk;
      showConfirm();
      if (fn) await fn();
    }),
  );
  const wipeNote = t('wipeNote');

  const doBlank = async () => {
    const prev = ctx.cur.active;
    const r = await send('newBlank', { name: $('name').value.trim(), clearStorage: $('wipe').checked });
    $('name').value = '';
    const undoId = prev || r.stashedId;
    toast(t('toastBlankDone'), undoId && {
      action: {
        label: t('btnUndo'),
        fn: async () => {
          await send('switchTo', { id: undoId, discard: r.id });
          toast(t('toastUndone'));
          await render();
        },
      },
    });
    await render();
  };
  $('blank').addEventListener(
    'click',
    guard(async () => {
      if ($('wipe').checked) showConfirm(t('confirmBlankWipe', site, wipeNote), doBlank);
      else await doBlank();
    }),
  );

  $('clear').addEventListener('click', () =>
    showConfirm(
      $('wipe').checked
        ? t('confirmClearWipe', site, wipeNote)
        : t('confirmClear', site),
      async () => {
        const prev = ctx.cur.active;
        const r = await send('clear', { clearStorage: $('wipe').checked });
        const undoId = prev || r.stashedId;
        toast(r.stashed ? t('toastClearedStashed', r.stashed) : t('toastCleared'), undoId && {
          action: {
            label: t('btnUndo'),
            fn: async () => {
              await send('switchTo', { id: undoId });
              toast(t('toastUndone'));
              await render();
            },
          },
        });
        await render();
      },
    ),
  );
}

// ---------- keyboard ----------
function setupKeys() {
  $('q').addEventListener('input', () => {
    sel = -1;
    render();
  });
  $('q').addEventListener('keydown', (e) => {
    const rs = [...document.querySelectorAll('#main .row')];
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      sel = Math.min(rs.length - 1, sel + 1);
      applySel();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      sel = Math.max(0, sel - 1);
      applySel();
    } else if (e.key === 'Enter') {
      const r = sel >= 0 ? rs[sel] : $('q').value.trim() ? rs.find((x) => !x.classList.contains('active')) : null;
      if (r) r.click();
    } else if (e.key === 'Escape') {
      if (!$('menu').hidden) return;
      if ($('q').value) {
        $('q').value = '';
        sel = -1;
        render();
      } else window.close();
    }
  });
  document.addEventListener('click', (e) => {
    if (!$('menu').hidden && !$('menu').contains(e.target)) closeMenu();
  });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('menu').hidden && closeMenu());
}

async function init() {
  applyI18n();
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  site = tab && siteFromUrl(tab.url || '');
  await loadUi();
  setupFooter();
  setupKeys();
  $('status').addEventListener(
    'click',
    guard(async () => {
      await send('clearStatus');
      await render();
    }),
  );
  await render();
  $('q').focus();
}
init();
