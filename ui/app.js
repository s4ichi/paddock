import { md, esc } from '/md.js';

const POLL_MS = 2000;
const MOTION_MS = 220;
const HEADERS = { 'x-paddock': '1', 'content-type': 'application/json' };
const USER_LABEL = { done: 'Done', snoozed: 'Snoozed', muted: 'Muted' };
const KEYS = [
  ['↑↓ j k C-n C-p', 'Select a row (also: click a row)'],
  ['Enter', 'Open the URL, or run the first action (also: double-click a row)'],
  ['o', 'Open the URL'],
  ['f l', 'Open or close the details'],
  ['d', 'Done'],
  ['s S', 'Snooze for 3 hours / until 9:00 tomorrow'],
  ['C-m', 'Mute for good'],
  ['u', 'Restore a hidden row'],
  ['p', 'Pin or unpin'],
  ['e', 'Note'],
  ['C-z', 'Undo the last change'],
  ['a', 'Actions of this row'],
  ['n', 'New: actions of a source'],
  ['H', 'Show or hide hidden items'],
  ['C-h', 'This help'],
];

let board = null;
let skew = 0;
let sel = null;
let showAll = false;
let notice = null;
let overlay = null;
const open = new Set();
const details = new Map();
const undos = [];
const motion = new Map(); // 動きの名前 → 始めた時刻。render が要素を作り直しても続きから動かす

const $ = (id) => document.getElementById(id);
const items = () => (board ? board.groups.flatMap((g) => g.sections.flatMap((s) => s.items)) : []);
const selected = () => items().find((i) => i.id === sel);

function begin(name) { motion.set(name, Date.now()); }
/** 動いている間は [class, 経った時間だけ先へ進める style]。止まっていれば空 */
function moving(name) {
  const t = motion.get(name), e = Date.now() - (t ?? 0);
  if (t == null || e >= MOTION_MS) { motion.delete(name); return ['', '']; }
  return [' in', ` style="--t:-${e}ms"`];
}
const classed = (cls, name) => { const [m, t] = moving(name); return `class="${cls}${m}"${t}`; };

async function post(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: HEADERS, body: JSON.stringify(body ?? {}) });
    return { http: r.status, body: await r.json().catch(() => ({})) };
  } catch (e) { return { http: 0, body: { error: String(e) } }; }
}

function age(ms) {
  if (ms == null) return '';
  const d = (Date.now() + skew - ms) / 864e5;
  if (d < 0) return '';
  return d < 1 / 24 ? Math.round(d * 1440) + 'm' : d < 1 ? Math.round(d * 24) + 'h' : Math.round(d) + 'd';
}
const clock = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const tag = (c) => `<span class="tag${c.tone ? ' ' + c.tone : ''}">${esc(c.text)}</span>`;
const link = (url, label) => (/^https?:\/\//.test(url ?? '') ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label));

function rowHtml(i) {
  const off = i.hidden ?? USER_LABEL[i.user.status];
  const lead = [off ? tag({ text: off, tone: 'dim' }) : '', i.user.pinned ? tag({ text: 'pin', tone: 'info' }) : '', ...(i.tags ?? []).map(tag)].filter(Boolean).join(' ');
  const linked = i.linked.map((l) => `<span class="tag ${l.tone ?? 'dim'}" title="${esc(l.title)}">${esc((l.name ?? l.section) + (l.state ? ': ' + l.state : ''))}</span>`).join(' ');
  const meta = [...(i.badges ?? []).map((b) => `<span class="${b.tone ?? ''}">${esc(b.text)}</span>`), age(i.at)].filter(Boolean).join(' ');
  return `<div class="row${i.id === sel ? ' sel' : ''}${off ? ' dimmed' : ''}" data-id="${i.id}">`
    + `<span class="dot ${i.tone ?? ''}"></span>`
    + `<span class="name">${i.name ? link(i.url, i.name) : ''}</span>`
    + `<span class="text">${lead ? lead + ' ' : ''}${i.name ? esc(i.title) : link(i.url, i.title)}`
    + (i.summary ? ` <span class="sub">${esc(i.summary)}</span>` : '')
    + (i.user.note ? ` <span class="sub">✎ ${esc(i.user.note)}</span>` : '')
    + (linked ? ' ' + linked : '') + '</span>'
    + `<span class="meta">${meta}</span></div>`
    + (open.has(i.id) ? detailHtml(i) : '');
}

function detailHtml(i) {
  const parts = [];
  const d = details.get(i.id);
  if (i.details.length) {
    if (!d || d.at !== i.updated_at) parts.push('<p class="sub">Loading…</p>');
    else for (const x of d.item.details) parts.push((x.title ? `<h4 class="part">${esc(x.title)}</h4>` : '') + md(x.md));
  }
  if (i.linked.length) parts.push('<p class="sub">Related: ' + i.linked.map((l) => esc([l.name, l.title, l.state].filter(Boolean).join(' · '))).join(' / ') + '</p>');
  if (i.user.note) parts.push('<p class="sub">Note: ' + esc(i.user.note) + '</p>');
  if ((i.actions ?? []).length) parts.push('<p class="sub">Actions (a): ' + i.actions.map((a) => esc(a.label)).join(' / ') + '</p>');
  const review = `<div class="review">${parts.join('') || '<p class="sub">No details</p>'}</div>`;
  const [m, t] = moving('open:' + i.id);
  return m ? `<div class="fold"${t}>${review}</div>` : review;
}

function render() {
  if (!board) return;
  const h = [];
  const shown = new Set();
  const sources = new Map(board.sources.map((s) => [s.id, s]));
  const sourceLines = (ids) => {
    const top = [], bottom = [];
    for (const id of ids) {
      const s = sources.get(id);
      if (!s || shown.has(id)) continue;
      shown.add(id);
      if (!s.ok) top.push(`<div class="err">${esc(s.title)}: ${esc(s.error ?? 'failed')} (last updated ${esc(clock(s.last_sync_at))})</div>`);
      else if (s.stale) top.push(`<div class="err">${esc(s.title)}: last updated ${esc(clock(s.last_sync_at))}, later than expected</div>`);
      const counts = (o, label) => Object.entries(o).map(([k, n]) => `${label ? label(k) : k} ${n}`).join(' / ');
      const hidden = [counts(s.hidden), counts(s.user_hidden, (k) => USER_LABEL[k] ?? k)].filter(Boolean).join(' · ');
      if (hidden) bottom.push(`<p class="sub">${esc(s.title)} hidden: ${esc(hidden)}</p>`);
      if (s.note) bottom.push(`<p class="sub">${esc(s.note)}</p>`);
    }
    return { top, bottom };
  };
  for (const g of board.groups) {
    const lines = sourceLines([...new Set(g.sections.map((s) => s.source))]);
    const sections = g.sections.filter((s) => s.items.length);
    if (!sections.length && !lines.top.length && !lines.bottom.length) continue;
    h.push(`<h1>${esc(g.title)}</h1>`, ...lines.top);
    for (const s of sections) {
      h.push(`<h2 class="${s.tone ?? ''}">${esc(s.title)} ${s.items.length}</h2>`);
      for (const i of s.items) h.push(rowHtml(i));
    }
    h.push(...lines.bottom);
  }
  const rest = sourceLines(board.sources.map((s) => s.id));
  h.push(...rest.top, ...rest.bottom);
  if (!h.length) h.push('<p class="empty">Nothing here yet. Items appear when a connector writes them.</p>');
  $('main').innerHTML = h.join('');

  const heads = board.groups.flatMap((g) => g.sections).filter((s) => s.headline)
    .map((s) => `<span class="count ${s.tone ?? ''}"><b>${s.items.length}</b>${esc(s.title)}</span>`).join('');
  $('head').innerHTML = '<b class="brand">Paddock</b>' + heads + '<span class="spacer"></span>'
    + (notice ? `<span ${classed(notice.bad ? 'bad' : 'ok', 'notice')}>${esc(notice.text)}</span>` : '')
    + (showAll ? '<span class="warn">Showing hidden</span>' : '')
    + '<span class="dim"><kbd>C-h</kbd> help</span>'
    + '<button class="theme" title="Switch light / dark">◐</button>';

  for (const i of items()) if (open.has(i.id) && i.details.length && details.get(i.id)?.at !== i.updated_at) loadDetails(i);
}

const loading = new Set();
async function loadDetails(i) {
  const k = i.id + ':' + i.updated_at;
  if (loading.has(k)) return;
  loading.add(k);
  try {
    const r = await fetch('/api/v1/items/' + i.id);
    if (r.ok) { details.set(i.id, { at: i.updated_at, item: await r.json() }); render(); }
  } finally { loading.delete(k); }
}

function say(text, bad = false) {
  notice = { text, bad };
  begin('notice');
  render();
  setTimeout(() => { if (notice && notice.text === text) { notice = null; render(); } }, 5000);
}

async function poll(force = false) {
  try {
    const q = new URLSearchParams();
    if (board && !force) { q.set('rev', board.rev); q.set('boot', board.boot); }
    if (showAll) q.set('all', '1');
    const r = await fetch('/api/v1/board?' + q);
    if (r.status === 304) return;
    const b = await r.json();
    if (board && b.boot !== board.boot) return location.reload();
    board = b;
    skew = b.now - Date.now();
    render();
  } catch {}
}

const rows = () => [...document.querySelectorAll('.row')];
function move(d) {
  const r = rows();
  if (!r.length) return;
  const n = r.findIndex((e) => Number(e.dataset.id) === sel);
  sel = Number(r[Math.max(0, Math.min(r.length - 1, n < 0 ? 0 : n + d))].dataset.id);
  render();
  reveal();
}
function reveal() {
  const el = document.querySelector('.row.sel');
  if (!el) return;
  if (sel === Number(rows()[0].dataset.id)) return window.scrollTo({ top: 0 });
  const top = $('head').offsetHeight + 8, r = el.getBoundingClientRect();
  if (r.top < top) window.scrollBy({ top: r.top - top });
  else if (r.bottom > window.innerHeight - 8) window.scrollBy({ top: r.bottom - window.innerHeight + 8 });
}
function toggle(id) {
  if (open.has(id)) open.delete(id); else { open.add(id); begin('open:' + id); }
  render();
}

async function openUrl(path, body, url) {
  const r = await post(path, body);
  if (r.body.fallback || r.http === 400) window.open(r.body.url ?? url, '_blank', 'noopener');
  else if (r.http !== 200) say('Cannot open: ' + (r.body.error ?? r.http), true);
}

async function setUser(i, body, label) {
  const r = rows(), n = r.findIndex((e) => Number(e.dataset.id) === i.id);
  const next = r[n + 1] ?? r[n - 1];
  const prev = Object.fromEntries(Object.keys(body).map((k) => [k, i.user[k]]));
  if ('status' in body) prev.snooze_until = i.user.snooze_until;
  const res = await post(`/api/v1/items/${i.id}/user`, body);
  if (res.http !== 200) return say('Cannot: ' + (res.body.error ?? res.http), true);
  undos.push({ id: i.id, name: i.name ?? i.title, label, prev });
  await poll(true);
  if (!selected() && next) sel = Number(next.dataset.id);
  say(`${i.name ?? i.title}: ${label}`);
}
async function undo() {
  const u = undos.pop();
  if (!u) return say('Nothing to undo');
  const res = await post(`/api/v1/items/${u.id}/user`, u.prev);
  if (res.http !== 200) return say('Cannot undo: ' + (res.body.error ?? res.http), true);
  await poll(true);
  if (items().some((i) => i.id === u.id)) sel = u.id;
  say(`${u.name}: Undone (${u.label})`);
  reveal();
}
function snoozeUntil(tomorrow) {
  if (!tomorrow) return Date.now() + skew + 3 * 3600e3;
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
  return d.getTime() + skew;
}

async function runAction(target, action, values, confirmed = false) {
  if ((action.fields ?? []).length && !values) return showForm(action.label, action.fields, (v) => runAction(target, action, v));
  const path = target.item ? `/api/v1/items/${target.item.id}/actions/${action.id}` : `/api/v1/sources/${target.source}/actions/${action.id}`;
  if (confirmed) say(`${action.label}: Running…`);
  const r = await post(path, { values: values ?? {}, confirmed });
  if (r.http === 409 && r.body.need_confirm) return showConfirm(r.body.need_confirm, () => runAction(target, action, values ?? {}, true));
  if (r.http !== 200) return say('Cannot: ' + (r.body.error ?? r.http), true);
  const c = r.body;
  if (c.status === 'failed') say(`${action.label}: failed (${c.error})`, true);
  else say(`${action.label}: done`);
  poll(true);
}
function primary(i) {
  if (i.url) openUrl(`/api/v1/items/${i.id}/open`, {}, i.url);
  else if ((i.actions ?? []).length) runAction({ item: i }, i.actions[0]);
}

const box = () => `<div ${classed('box', 'box')}>`;
function close() { overlay = null; $('overlay').hidden = true; $('overlay').innerHTML = ''; }
function showList(title, options) {
  if (!options.length) return say('No actions');
  overlay = { kind: 'list', options, at: 0 };
  begin('box');
  const draw = () => {
    $('overlay').innerHTML = `${box()}<h3>${esc(title)}</h3>`
      + options.map((o, n) => `<div class="opt${n === overlay.at ? ' sel' : ''}" data-n="${n}"><span class="dim">${n + 1}</span><span>${esc(o.label)}</span><span class="sub">${esc(o.hint ?? '')}</span></div>`).join('')
      + '<div class="hint">Number or ↑↓ + Enter to choose · Esc to cancel</div></div>';
  };
  overlay.draw = draw;
  overlay.pick = (n) => { const o = options[n]; if (!o) return; close(); o.run(); };
  draw();
  $('overlay').hidden = false;
}
function showForm(title, fields, submit) {
  overlay = { kind: 'form', submit: () => {
    const values = {};
    for (const f of fields) values[f.name] = $('f-' + f.name).value;
    const missing = fields.find((f) => f.required && !values[f.name].trim());
    if (missing) return $('f-' + missing.name).focus();
    close();
    submit(values);
  } };
  begin('box');
  $('overlay').innerHTML = `${box()}<h3>${esc(title)}</h3>`
    + fields.map((f) => `<label for="f-${esc(f.name)}">${esc(f.label)}${f.required ? ' *' : ''}</label>` + (f.multiline
      ? `<textarea id="f-${esc(f.name)}" placeholder="${esc(f.placeholder ?? '')}">${esc(f.value ?? '')}</textarea>`
      : `<input id="f-${esc(f.name)}" value="${esc(f.value ?? '')}" placeholder="${esc(f.placeholder ?? '')}">`)).join('')
    + '<div class="hint">Enter (Ctrl+Enter in multiline fields) to continue · Esc to cancel</div></div>';
  $('overlay').hidden = false;
  $('f-' + fields[0].name).focus();
}
function showConfirm(preview, yes) {
  overlay = { kind: 'confirm', yes: () => { close(); yes(); } };
  begin('box');
  $('overlay').innerHTML = `${box()}<h3>Run ${esc(preview.label)}?</h3>`
    + `<div class="sub">${esc(preview.type)}</div><pre>${esc(Object.entries(preview.params).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n') || '(no parameters)')}</pre>`
    + '<div class="hint">Enter to run · Esc to cancel</div></div>';
  $('overlay').hidden = false;
}
function showHelp() {
  overlay = { kind: 'help' };
  begin('box');
  $('overlay').innerHTML = box() + '<h3>Keys</h3><dl class="keys">'
    + KEYS.map(([k, what]) => `<dt>${k.split(' ').map((x) => `<kbd>${esc(x)}</kbd>`).join('')}</dt><dd>${esc(what)}</dd>`).join('')
    + '</dl><div class="hint">Esc to close</div></div>';
  $('overlay').hidden = false;
}
function switchTheme() {
  const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name=theme-color]').content = theme === 'light' ? '#ffffff' : '#0d1117';
  localStorage.setItem('theme', theme);
}
function overlayKey(e) {
  if (e.key === 'Escape' || (overlay.kind === 'help' && e.ctrlKey && e.key === 'h')) { e.preventDefault(); return close(); }
  if (overlay.kind === 'help') return;
  if (overlay.kind === 'confirm') { if (e.key === 'Enter') { e.preventDefault(); overlay.yes(); } return; }
  if (overlay.kind === 'form') {
    if (e.key === 'Enter' && (e.target.tagName !== 'TEXTAREA' || e.ctrlKey)) { e.preventDefault(); overlay.submit(); }
    return;
  }
  const n = overlay.options.length;
  if (/^[1-9]$/.test(e.key)) { e.preventDefault(); return overlay.pick(Number(e.key) - 1); }
  if (e.key === 'ArrowDown' || e.key === 'j' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); overlay.at = (overlay.at + 1) % n; overlay.draw(); }
  else if (e.key === 'ArrowUp' || e.key === 'k' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); overlay.at = (overlay.at + n - 1) % n; overlay.draw(); }
  else if (e.key === 'Enter') { e.preventDefault(); overlay.pick(overlay.at); }
}

document.addEventListener('keydown', (e) => {
  if (overlay) return overlayKey(e);
  const cur = selected();
  if (e.metaKey || e.altKey) return;
  if (e.ctrlKey) {
    const ctrl = {
      n: () => move(1), p: () => move(-1),
      z: () => !e.shiftKey && undo(),
      m: () => cur && setUser(cur, { status: 'muted' }, 'Muted'),
      h: showHelp,
    };
    if (ctrl[e.key]) { e.preventDefault(); ctrl[e.key](); }
    return;
  }
  const keys = {
    ArrowDown: () => move(1), j: () => move(1), ArrowUp: () => move(-1), k: () => move(-1),
    Enter: () => cur && primary(cur),
    o: () => cur?.url && openUrl(`/api/v1/items/${cur.id}/open`, {}, cur.url),
    f: () => cur && toggle(cur.id), l: () => cur && toggle(cur.id),
    d: () => cur && setUser(cur, { status: 'done' }, 'Marked done'),
    s: () => cur && setUser(cur, { status: 'snoozed', snooze_until: snoozeUntil(false) }, 'Snoozed for 3 hours'),
    S: () => cur && setUser(cur, { status: 'snoozed', snooze_until: snoozeUntil(true) }, 'Snoozed until 9:00 tomorrow'),
    u: () => cur && setUser(cur, { status: 'open' }, 'Restored'),
    p: () => cur && setUser(cur, { pinned: !cur.user.pinned }, cur.user.pinned ? 'Unpinned' : 'Pinned'),
    e: () => cur && showForm('Note: ' + (cur.name ?? cur.title), [{ name: 'note', label: 'Note (leave empty to remove)', value: cur.user.note ?? '', multiline: true }], (v) => setUser(cur, { note: v.note }, 'Note saved')),
    a: () => cur && showList('Actions: ' + (cur.name ?? cur.title), (cur.actions ?? []).map((a) => ({ label: a.label, hint: a.type, run: () => runAction({ item: cur }, a) }))),
    n: () => showList('New', board.sources.flatMap((s) => s.actions.map((a) => ({ label: a.label, hint: s.title, run: () => runAction({ source: s.id }, a) })))),
    H: () => { showAll = !showAll; poll(true); },
  };
  if (keys[e.key]) { e.preventDefault(); keys[e.key](); }
});
let clicked = null; // 直前のクリックが当たった行
document.addEventListener('click', (e) => {
  const before = clicked;
  clicked = null;
  if (overlay) {
    const opt = e.target.closest('.opt');
    if (opt) overlay.pick(Number(opt.dataset.n));
    else if (e.target.id === 'overlay') close();
    return;
  }
  if (e.target.closest('.theme')) return switchTheme();
  const a = e.target.closest('a[href^="http"]');
  if (a) { e.preventDefault(); return e.detail > 1 ? undefined : openUrl('/api/v1/open', { url: a.href }, a.href); } // window.open が効かない環境があるのでサーバー経由
  const el = e.target.closest('.row');
  if (!el) return;
  sel = clicked = Number(el.dataset.id);
  render();
  // render が行の要素を作り直すので dblclick は届かない。同じ行への 2 回目のクリックで見分ける
  const cur = selected();
  if (e.detail === 2 && before === sel && cur) primary(cur);
});

poll();
setInterval(poll, POLL_MS);
setInterval(render, 30_000);
