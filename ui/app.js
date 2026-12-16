// Paddock の画面。board（節と item の一覧）をそのまま描く。item が PR か agent か TODO かは知らない:
// 描くのは connector が入れたフィールド（名前・タイトル・タグ・要約・バッジ・詳細・操作）だけ。
import { md, esc } from '/md.js';

const POLL_MS = 2000;
const HEADERS = { 'x-paddock': '1', 'content-type': 'application/json' };
const USER_LABEL = { done: '済み', snoozed: '後で', muted: '見ない' };
const HELP = '↑↓ 選択 · Enter 開く · C-f 詳細 · d 済み · s 後で · m 見ない · u 戻す · p ピン · e メモ · a 操作 · n 新規 · H 隠したもの';

let board = null;
let skew = 0;            // サーバーの時計 - この端末の時計
let sel = null;          // 選んでいる item の id
let showAll = false;     // 済み・後で・見ない・connector が隠したものも出す
let notice = null;       // ヘッダーに数秒出す結果 { text, bad }
let overlay = null;      // 開いているダイアログ
const open = new Set();  // 詳細を開いている item の id
const details = new Map(); // id -> { at, item }（詳細の本文は開いたときに取る）

const $ = (id) => document.getElementById(id);
const items = () => (board ? board.groups.flatMap((g) => g.sections.flatMap((s) => s.items)) : []);
const selected = () => items().find((i) => i.id === sel);

async function post(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: HEADERS, body: JSON.stringify(body ?? {}) });
    return { http: r.status, body: await r.json().catch(() => ({})) };
  } catch (e) { return { http: 0, body: { error: String(e) } }; }
}

// ---- 描く ------------------------------------------------------------------
function age(ms) {
  if (ms == null) return '';
  const d = (Date.now() + skew - ms) / 864e5;
  if (d < 0) return '';
  return d < 1 / 24 ? Math.round(d * 1440) + 'm' : d < 1 ? Math.round(d * 24) + 'h' : Math.round(d) + 'd';
}
const clock = (ms) => (ms ? new Date(ms).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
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
    if (!d || d.at !== i.updated_at) parts.push('<p class="sub">読み込み中…</p>');
    else for (const x of d.item.details) parts.push((x.title ? `<h4 class="part">${esc(x.title)}</h4>` : '') + md(x.md));
  }
  if (i.linked.length) parts.push('<p class="sub">関連: ' + i.linked.map((l) => esc([l.name, l.title, l.state].filter(Boolean).join(' · '))).join(' / ') + '</p>');
  if (i.user.note) parts.push('<p class="sub">メモ: ' + esc(i.user.note) + '</p>');
  if ((i.actions ?? []).length) parts.push('<p class="sub">操作（a）: ' + i.actions.map((a) => esc(a.label)).join(' / ') + '</p>');
  return `<div class="review">${parts.join('') || '<p class="sub">詳細は無い</p>'}</div>`;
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
      if (!s.ok) top.push(`<div class="err">${esc(s.title)}: ${esc(s.error ?? '失敗')}（最後に更新できたのは ${esc(clock(s.last_sync_at))}）</div>`);
      else if (s.stale) top.push(`<div class="err">${esc(s.title)}: 最後の更新は ${esc(clock(s.last_sync_at))}。想定より遅れている</div>`);
      const counts = (o, label) => Object.entries(o).map(([k, n]) => `${label ? label(k) : k} ${n}`).join(' / ');
      const hidden = [counts(s.hidden), counts(s.user_hidden, (k) => USER_LABEL[k] ?? k)].filter(Boolean).join(' · ');
      if (hidden) bottom.push(`<p class="sub">${esc(s.title)} の非表示: ${esc(hidden)}</p>`);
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
  const rest = sourceLines(board.sources.map((s) => s.id)); // まだ節を持たない source の失敗も出す
  h.push(...rest.top, ...rest.bottom);
  if (!h.length) h.push('<p class="empty">まだ何も入っていない。connector が書くと、ここに出る。</p>');
  $('main').innerHTML = h.join('');

  const heads = board.groups.flatMap((g) => g.sections).filter((s) => s.headline)
    .map((s) => `<span class="${s.tone ?? ''}">${s.items.length} ${esc(s.title)}</span>`).join('');
  const sync = board.sources.map((s) => `<span class="${!s.ok ? 'bad' : s.stale ? 'warn' : 'dim'}">${esc(s.id)} ${esc(clock(s.last_sync_at))}</span>`).join('');
  $('head').innerHTML = '<b>Paddock</b>' + heads
    + (showAll ? '<span class="warn">隠したものも表示中</span>' : '')
    + (notice ? `<span class="${notice.bad ? 'bad' : 'ok'}">${esc(notice.text)}</span>` : '')
    + '<span class="spacer"></span>' + sync + `<span class="dim">${HELP}</span>`;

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
  render();
  setTimeout(() => { if (notice && notice.text === text) { notice = null; render(); } }, 5000);
}

// ---- 取りに行く --------------------------------------------------------------
async function poll(force = false) {
  try {
    const q = new URLSearchParams();
    if (board && !force) { q.set('rev', board.rev); q.set('boot', board.boot); }
    if (showAll) q.set('all', '1');
    const r = await fetch('/api/v1/board?' + q);
    if (r.status === 304) return;
    const b = await r.json();
    if (board && b.boot !== board.boot) return location.reload(); // Paddock が作り直された。ページも新しい実装で読み直す
    board = b;
    skew = b.now - Date.now();
    render();
  } catch { /* 止まっているあいだは今の表示のまま */ }
}

// ---- 選ぶ・動かす ------------------------------------------------------------
const rows = () => [...document.querySelectorAll('.row')];
function move(d) {
  const r = rows();
  if (!r.length) return;
  const n = r.findIndex((e) => Number(e.dataset.id) === sel);
  sel = Number(r[Math.max(0, Math.min(r.length - 1, n < 0 ? 0 : n + d))].dataset.id);
  render();
  reveal(document.querySelector('.row.sel'), sel === Number(rows()[0].dataset.id));
}
// 選択行を固定ヘッダーの下に見せる。先頭の行なら、その上の見出しごと見えるようページの一番上まで戻す
function reveal(el, first) {
  if (!el) return;
  if (first) return window.scrollTo(0, 0);
  const top = $('head').offsetHeight + 8, r = el.getBoundingClientRect();
  if (r.top < top) window.scrollBy(0, r.top - top);
  else if (r.bottom > window.innerHeight - 8) window.scrollBy(0, r.bottom - window.innerHeight + 8);
}
function toggle(id) {
  if (open.has(id)) open.delete(id); else open.add(id);
  render();
}

async function openUrl(path, body, url) { // サーバーに既定のブラウザで開かせる。macOS 以外や、許していない行き先はここで開く
  const r = await post(path, body);
  if (r.body.fallback || r.http === 400) window.open(r.body.url ?? url, '_blank', 'noopener');
  else if (r.http !== 200) say('開けない: ' + (r.body.error ?? r.http), true);
}

async function setUser(i, body, label) {
  const r = rows(), n = r.findIndex((e) => Number(e.dataset.id) === i.id);
  const next = r[n + 1] ?? r[n - 1];
  const res = await post(`/api/v1/items/${i.id}/user`, body);
  if (res.http !== 200) return say('できない: ' + (res.body.error ?? res.http), true);
  await poll(true);
  if (!selected() && next) sel = Number(next.dataset.id); // 隠れたら隣の行へ
  say(`${i.name ?? i.title}: ${label}`);
}
function snoozeUntil(tomorrow) {
  if (!tomorrow) return Date.now() + skew + 3 * 3600e3;
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
  return d.getTime() + skew;
}

// ---- 操作（action）-----------------------------------------------------------
async function runAction(target, action, values, confirmed = false) {
  if ((action.fields ?? []).length && !values) return showForm(action.label, action.fields, (v) => runAction(target, action, v));
  const path = target.item ? `/api/v1/items/${target.item.id}/actions/${action.id}` : `/api/v1/sources/${target.source}/actions/${action.id}`;
  if (confirmed) say(`${action.label}: 実行中…`); // 起動のように時間がかかる操作もある
  const r = await post(path, { values: values ?? {}, confirmed });
  if (r.http === 409 && r.body.need_confirm) return showConfirm(r.body.need_confirm, () => runAction(target, action, values ?? {}, true));
  if (r.http !== 200) return say('できない: ' + (r.body.error ?? r.http), true);
  const c = r.body;
  if (c.status === 'failed') say(`${action.label}: 失敗（${c.error}）`, true);
  else say(`${action.label}: 済んだ`);
  poll(true);
}
// Enter: URL があれば開く。URL の無い行（agent など）は 1 つ目の操作。URL のある行の操作は a から
function primary(i) {
  if (i.url) openUrl(`/api/v1/items/${i.id}/open`, {}, i.url);
  else if ((i.actions ?? []).length) runAction({ item: i }, i.actions[0]);
}

// ---- ダイアログ --------------------------------------------------------------
function close() { overlay = null; $('overlay').hidden = true; $('overlay').innerHTML = ''; }
function showList(title, options) { // options: [{ label, hint, run }]
  if (!options.length) return say('操作は無い');
  overlay = { kind: 'list', options, at: 0 };
  const draw = () => {
    $('overlay').innerHTML = `<div class="box"><h3>${esc(title)}</h3>`
      + options.map((o, n) => `<div class="opt${n === overlay.at ? ' sel' : ''}" data-n="${n}"><span class="dim">${n + 1}</span><span>${esc(o.label)}</span><span class="sub">${esc(o.hint ?? '')}</span></div>`).join('')
      + '<div class="hint">数字 / ↑↓ + Enter で選ぶ · Esc でやめる</div></div>';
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
  $('overlay').innerHTML = `<div class="box"><h3>${esc(title)}</h3>`
    + fields.map((f) => `<label for="f-${esc(f.name)}">${esc(f.label)}${f.required ? ' *' : ''}</label>` + (f.multiline
      ? `<textarea id="f-${esc(f.name)}" placeholder="${esc(f.placeholder ?? '')}">${esc(f.value ?? '')}</textarea>`
      : `<input id="f-${esc(f.name)}" value="${esc(f.value ?? '')}" placeholder="${esc(f.placeholder ?? '')}">`)).join('')
    + '<div class="hint">Enter（複数行の欄では ⌘/Ctrl + Enter）で進む · Esc でやめる</div></div>';
  $('overlay').hidden = false;
  $('f-' + fields[0].name).focus();
}
function showConfirm(preview, yes) {
  overlay = { kind: 'confirm', yes: () => { close(); yes(); } };
  $('overlay').innerHTML = `<div class="box"><h3>${esc(preview.label)} を実行する？</h3>`
    + `<div class="sub">${esc(preview.type)}</div><pre>${esc(Object.entries(preview.params).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n') || '（引数なし）')}</pre>`
    + '<div class="hint">Enter で実行 · Esc でやめる</div></div>';
  $('overlay').hidden = false;
}
function overlayKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); return close(); }
  if (overlay.kind === 'confirm') { if (e.key === 'Enter') { e.preventDefault(); overlay.yes(); } return; }
  if (overlay.kind === 'form') {
    if (e.key === 'Enter' && (e.target.tagName !== 'TEXTAREA' || e.metaKey || e.ctrlKey)) { e.preventDefault(); overlay.submit(); }
    return;
  }
  const n = overlay.options.length;
  if (/^[1-9]$/.test(e.key)) { e.preventDefault(); return overlay.pick(Number(e.key) - 1); }
  if (e.key === 'ArrowDown' || e.key === 'j' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); overlay.at = (overlay.at + 1) % n; overlay.draw(); }
  else if (e.key === 'ArrowUp' || e.key === 'k' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); overlay.at = (overlay.at + n - 1) % n; overlay.draw(); }
  else if (e.key === 'Enter') { e.preventDefault(); overlay.pick(overlay.at); }
}

// ---- キーとクリック ----------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (overlay) return overlayKey(e);
  const cur = selected();
  if (e.ctrlKey && !e.metaKey && !e.altKey) { // Emacs 風: C-n / C-p 移動、C-f 詳細
    if (e.key === 'n' || e.key === 'p') { e.preventDefault(); return move(e.key === 'n' ? 1 : -1); }
    if (e.key === 'f' && cur) { e.preventDefault(); return toggle(cur.id); }
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const keys = {
    ArrowDown: () => move(1), j: () => move(1), ArrowUp: () => move(-1), k: () => move(-1),
    Enter: () => cur && primary(cur),
    o: () => cur?.url && openUrl(`/api/v1/items/${cur.id}/open`, {}, cur.url),
    l: () => cur && toggle(cur.id),
    d: () => cur && setUser(cur, { status: 'done' }, '済みにした'),
    s: () => cur && setUser(cur, { status: 'snoozed', snooze_until: snoozeUntil(false) }, '3 時間後まで隠した'),
    S: () => cur && setUser(cur, { status: 'snoozed', snooze_until: snoozeUntil(true) }, '明日の 9:00 まで隠した'),
    m: () => cur && setUser(cur, { status: 'muted' }, '見ないことにした'),
    u: () => cur && setUser(cur, { status: 'open' }, '戻した'),
    p: () => cur && setUser(cur, { pinned: !cur.user.pinned }, cur.user.pinned ? 'ピンを外した' : 'ピンした'),
    e: () => cur && showForm('メモ: ' + (cur.name ?? cur.title), [{ name: 'note', label: 'メモ（空にすると消える）', value: cur.user.note ?? '', multiline: true }], (v) => setUser(cur, { note: v.note }, 'メモを書いた')),
    a: () => cur && showList('操作: ' + (cur.name ?? cur.title), (cur.actions ?? []).map((a) => ({ label: a.label, hint: a.type, run: () => runAction({ item: cur }, a) }))),
    n: () => showList('新規', board.sources.flatMap((s) => s.actions.map((a) => ({ label: a.label, hint: s.title, run: () => runAction({ source: s.id }, a) })))),
    H: () => { showAll = !showAll; poll(true); },
  };
  if (keys[e.key]) { e.preventDefault(); keys[e.key](); }
});
document.addEventListener('click', (e) => {
  if (overlay) {
    const opt = e.target.closest('.opt');
    if (opt) overlay.pick(Number(opt.dataset.n));
    else if (e.target.id === 'overlay') close();
    return;
  }
  const a = e.target.closest('a[href^="http"]');
  if (a) { e.preventDefault(); return openUrl('/api/v1/open', { url: a.href }, a.href); } // window.open が効かない環境があるのでサーバー経由
  const el = e.target.closest('.row');
  if (!el) return;
  sel = Number(el.dataset.id);
  toggle(sel);
});

poll();
setInterval(poll, POLL_MS);
setInterval(render, 30_000); // 経過時間の表示を進める
