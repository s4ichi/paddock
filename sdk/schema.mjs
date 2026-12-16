// Paddock に入れるデータの形と検査。connector（SDK）と Paddock（ingest）が同じものを使うので、
// connector を書く側は送る前に、Paddock が断るのと同じ理由で止まれる。フィールドの意味は docs/connector.md。

export const TONES = ['bad', 'warn', 'ok', 'info', 'dim'];
export const USER_STATUSES = ['open', 'done', 'snoozed', 'muted'];
export const LIMITS = {
  items: 5000, key: 300, title: 500, name: 120, summary: 2000, state: 40, chip: 60, chips: 12,
  md: 256 * 1024, details: 8, actions: 8, fields: 8, links: 20, data: 64 * 1024, sections: 50,
};

const ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const COMMAND_TYPE = /^[a-z0-9][a-z0-9_-]{0,63}\.[a-z0-9][a-z0-9_.-]{0,63}$/;
// 画面のリンクや「開く」に渡ると危ないもの。https 以外（logseq:// など）は通すが、開けるかは Paddock の設定で決まる
const BAD_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:']);

export class ValidationError extends Error {
  constructor(errors) {
    super('Paddock に入れられない:\n- ' + errors.join('\n- '));
    this.name = 'ValidationError';
    this.errors = errors;
  }
}

export const isSourceId = (v) => typeof v === 'string' && ID.test(v);
export const isCommandType = (v) => typeof v === 'string' && COMMAND_TYPE.test(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

class Check {
  errors = [];
  fail(where, msg) { this.errors.push(where + ': ' + msg); }
  text(v, where, max, { trim = true } = {}) {
    if (typeof v !== 'string') return this.fail(where, '文字列で書く');
    const s = trim ? v.trim() : v;
    if (!s.length) return this.fail(where, '空にできない');
    if (s.length > max) return this.fail(where, `長すぎる（${s.length} 文字、最大 ${max}）`);
    return s;
  }
  id(v, where) {
    if (typeof v !== 'string' || !ID.test(v)) return this.fail(where, '英小文字・数字・_ . - だけの名前（先頭は英数字、64 文字まで）にする');
    return v;
  }
  tone(v, where) {
    if (!TONES.includes(v)) return this.fail(where, `tone は ${TONES.join(' / ')} のどれか`);
    return v;
  }
  number(v, where) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return this.fail(where, '数値で書く');
    return v;
  }
  bool(v, where) {
    if (typeof v !== 'boolean') return this.fail(where, 'true / false で書く');
    return v;
  }
  time(v, where) { // -> epoch ms
    const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
    if (!Number.isFinite(ms)) return this.fail(where, '時刻は ISO 8601 の文字列か epoch ミリ秒で書く');
    return Math.round(ms);
  }
  url(v, where) {
    if (typeof v !== 'string') return this.fail(where, '文字列で書く');
    let u;
    try { u = new URL(v); } catch { return this.fail(where, 'URL として読めない'); }
    if (BAD_SCHEMES.has(u.protocol)) return this.fail(where, `${u.protocol} の URL は使えない`);
    return u.href;
  }
  json(v, where, max) {
    let s;
    try { s = JSON.stringify(v); } catch { return this.fail(where, 'JSON にできない'); }
    if (s === undefined) return this.fail(where, 'JSON にできない');
    if (s.length > max) return this.fail(where, `大きすぎる（${s.length} 文字、最大 ${max}）`);
    return JSON.parse(s);
  }
  list(v, where, max) {
    if (!Array.isArray(v)) return this.fail(where, '配列で書く');
    if (v.length > max) return this.fail(where, `多すぎる（${v.length} 個、最大 ${max}）`);
    return v;
  }
  known(raw, where, names) {
    for (const k of Object.keys(raw)) if (!names.includes(k)) this.fail(where, `知らないフィールド ${k}（使えるのは ${names.join(', ')}）`);
  }
  unique(list, where, pick, label) {
    const seen = new Set();
    for (const x of list) {
      const k = x && pick(x);
      if (k === undefined) continue;
      if (seen.has(k)) this.fail(where, `${label} ${JSON.stringify(k)} が重複`);
      seen.add(k);
    }
  }
  // タグ・バッジ: 'text' か { text, tone }
  chips(v, where) {
    const list = this.list(v, where, LIMITS.chips);
    if (!list) return;
    return list.map((x, n) => {
      const w = `${where}[${n}]`;
      if (typeof x === 'string') return { text: this.text(x, w, LIMITS.chip) };
      if (!isObj(x)) return this.fail(w, '文字列か { text, tone } で書く');
      this.known(x, w, ['text', 'tone']);
      const chip = { text: this.text(x.text, w + '.text', LIMITS.chip) };
      if (x.tone != null) chip.tone = this.tone(x.tone, w + '.tone');
      return chip;
    });
  }
  details(v, where) {
    const list = this.list(v, where, LIMITS.details);
    if (!list) return;
    const out = list.map((x, n) => this.detail(x, `${where}[${n}]`, { named: true }));
    this.unique(out, where, (d) => d.name, 'name');
    return out;
  }
  detail(x, where, { named = false } = {}) {
    if (!isObj(x)) return this.fail(where, '{ name, title, md } で書く');
    this.known(x, where, named ? ['name', 'title', 'md'] : ['title', 'md']);
    const d = {};
    if (named) d.name = this.id(x.name, where + '.name');
    if (x.title != null && x.title !== '') d.title = this.text(x.title, where + '.title', 80);
    d.md = this.text(x.md, where + '.md', LIMITS.md, { trim: false });
    return d;
  }
  actions(v, where) {
    const list = this.list(v, where, LIMITS.actions);
    if (!list) return;
    const out = list.map((x, n) => {
      const w = `${where}[${n}]`;
      if (!isObj(x)) return this.fail(w, '{ id, label, type, params } で書く');
      this.known(x, w, ['id', 'label', 'type', 'params', 'confirm', 'fields']);
      const a = { id: this.id(x.id, w + '.id'), label: this.text(x.label, w + '.label', LIMITS.chip) };
      if (!isCommandType(x.type)) this.fail(w + '.type', '「実行する connector の source 名.操作名」の形にする（例: herdr.focus）');
      a.type = x.type;
      if (x.params != null) {
        if (!isObj(x.params)) this.fail(w + '.params', 'オブジェクトで書く');
        else a.params = this.json(x.params, w + '.params', 16 * 1024);
      }
      if (x.confirm != null) a.confirm = this.bool(x.confirm, w + '.confirm');
      if (x.fields != null) a.fields = this.fields(x.fields, w + '.fields');
      return a;
    });
    this.unique(out, where, (a) => a.id, 'id');
    return out;
  }
  // 実行の前に画面で入力してもらう値。入力された値は params の同じ名前に入る
  fields(v, where) {
    const list = this.list(v, where, LIMITS.fields);
    if (!list) return;
    const out = list.map((x, n) => {
      const w = `${where}[${n}]`;
      if (!isObj(x)) return this.fail(w, '{ name, label } で書く');
      this.known(x, w, ['name', 'label', 'value', 'placeholder', 'multiline', 'required']);
      const f = { name: this.id(x.name, w + '.name'), label: this.text(x.label ?? x.name, w + '.label', LIMITS.chip) };
      for (const k of ['value', 'placeholder']) if (x[k] != null && x[k] !== '') f[k] = this.text(String(x[k]), `${w}.${k}`, 4000, { trim: false });
      for (const k of ['multiline', 'required']) if (x[k] != null) f[k] = this.bool(x[k], `${w}.${k}`);
      return f;
    });
    this.unique(out, where, (f) => f.name, 'name');
    return out;
  }
  links(v, where) {
    const list = this.list(v, where, LIMITS.links);
    if (!list) return;
    return list.map((x, n) => {
      const w = `${where}[${n}]`;
      if (!isObj(x)) return this.fail(w, '{ rel, source, key } で書く');
      this.known(x, w, ['rel', 'source', 'key']);
      return { rel: this.id(x.rel, w + '.rel'), source: this.id(x.source, w + '.source'), key: this.text(x.key, w + '.key', LIMITS.key) };
    });
  }
}

// item のフィールド。この順で正規化するので、同じ内容は同じ JSON になる（変化の検出に使う）
const ITEM = {
  section: (c, v, w) => c.id(v, w),
  title: (c, v, w) => c.text(v, w, LIMITS.title),
  name: (c, v, w) => c.text(v, w, LIMITS.name),
  url: (c, v, w) => c.url(v, w),
  state: (c, v, w) => c.text(v, w, LIMITS.state),
  tone: (c, v, w) => c.tone(v, w),
  tags: (c, v, w) => c.chips(v, w),
  summary: (c, v, w) => c.text(v, w, LIMITS.summary),
  badges: (c, v, w) => c.chips(v, w),
  at: (c, v, w) => c.time(v, w),
  rank: (c, v, w) => c.number(v, w),
  revision: (c, v, w) => (typeof v === 'number' ? String(v) : c.text(v, w, 200)),
  hidden: (c, v, w) => (v === true ? 'hidden' : c.text(v, w, LIMITS.chip)),
  details: (c, v, w) => c.details(v, w),
  actions: (c, v, w) => c.actions(v, w),
  links: (c, v, w) => c.links(v, w),
  data: (c, v, w) => c.json(v, w, LIMITS.data),
};
const REQUIRED = ['section', 'title'];
/** フィールドを決まった順に並べ直す（patch で継ぎ足した item も、snapshot で来た同じ内容と同じ JSON になるように）。 */
export function orderItem(obj) {
  const out = {};
  for (const k of Object.keys(ITEM)) if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  return out;
}
const EMPTY = (v) => v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && !v.length);

function item(c, raw, where, { partial = false } = {}) {
  if (!isObj(raw)) return c.fail(where, 'オブジェクトで書く');
  c.known(raw, where, partial ? Object.keys(ITEM) : ['key', ...Object.keys(ITEM)]);
  const out = {};
  if (!partial) out.key = c.text(raw.key, where + '.key', LIMITS.key, { trim: false });
  for (const [k, norm] of Object.entries(ITEM)) {
    const v = raw[k], w = `${where}.${k}`;
    if (partial && k === 'details' && v !== undefined) { c.fail(w, 'patch では書けない。detail() を使う'); continue; }
    if (EMPTY(v)) {
      if (REQUIRED.includes(k)) { if (!partial || v !== undefined) c.fail(w, '必須'); }
      else if (partial && v !== undefined) out[k] = null; // patch では「消す」
      continue;
    }
    out[k] = norm(c, v, w);
  }
  return out;
}

function section(c, raw, where, index) {
  if (!isObj(raw)) return c.fail(where, '{ id, title } で書く');
  c.known(raw, where, ['id', 'title', 'group', 'pos', 'tone', 'headline']);
  const s = { id: c.id(raw.id, where + '.id'), title: c.text(raw.title, where + '.title', 80) };
  if (raw.group != null && raw.group !== '') s.group = c.text(raw.group, where + '.group', 80);
  s.pos = raw.pos == null ? index : c.number(raw.pos, where + '.pos');
  if (raw.tone != null) s.tone = c.tone(raw.tone, where + '.tone');
  if (raw.headline != null) s.headline = c.bool(raw.headline, where + '.headline');
  return s;
}

function done(c, value) {
  if (c.errors.length) throw new ValidationError(c.errors);
  return value;
}

/** item 1 件を検査して正規化する。 */
export function normalizeItem(raw, where = 'item') { const c = new Check(); return done(c, item(c, raw, where)); }

/** patch（item の一部）を検査して正規化する。null は「そのフィールドを消す」。 */
export function normalizePatch(raw, where = 'patch') { const c = new Check(); return done(c, item(c, raw, where, { partial: true })); }

/** item の配列を検査して正規化する（key の重複も見る）。 */
export function normalizeItems(raw, where = 'items') {
  const c = new Check();
  const list = c.list(raw, where, LIMITS.items) ?? [];
  const out = list.map((x, n) => item(c, x, `${where}[${n}]${x && typeof x.key === 'string' ? ' ' + x.key : ''}`));
  c.unique(out, where, (i) => i.key, 'key');
  return done(c, out);
}

export function normalizeSections(raw, where = 'sections') {
  const c = new Check();
  const list = c.list(raw, where, LIMITS.sections) ?? [];
  const out = list.map((x, n) => section(c, x, `${where}[${n}]`, n));
  c.unique(out, where, (s) => s.id, 'id');
  return done(c, out);
}

export function normalizeDetail(raw, where = 'detail') { const c = new Check(); return done(c, c.detail(raw, where)); }

/** source の説明（title、並び、想定の更新間隔、source 全体に対する操作）。 */
export function normalizeSource(raw, where = 'source') {
  const c = new Check();
  if (!isObj(raw)) { c.fail(where, 'オブジェクトで書く'); return done(c); }
  c.known(raw, where, ['title', 'pos', 'expect_every_sec', 'note', 'actions']);
  const out = {};
  if (raw.title !== undefined) out.title = c.text(raw.title, where + '.title', 80);
  if (raw.pos !== undefined) out.pos = raw.pos === null ? null : c.number(raw.pos, where + '.pos');
  if (raw.expect_every_sec !== undefined) out.expect_every_sec = raw.expect_every_sec === null ? null : c.number(raw.expect_every_sec, where + '.expect_every_sec');
  if (raw.note !== undefined) out.note = EMPTY(raw.note) ? null : c.text(raw.note, where + '.note', LIMITS.summary);
  if (raw.actions !== undefined) out.actions = EMPTY(raw.actions) ? [] : c.actions(raw.actions, where + '.actions');
  return done(c, out);
}

/** snapshot（その source の今の全件）を検査して正規化する。sections を付けたときは item の section がその中にあるかも見る。 */
export function normalizeSnapshot(raw) {
  const c = new Check();
  if (!isObj(raw)) { c.fail('snapshot', '{ sections, items } で書く'); return done(c); }
  c.known(raw, 'snapshot', ['sections', 'items', 'source']);
  const out = {};
  if (raw.sections !== undefined) {
    const list = c.list(raw.sections, 'sections', LIMITS.sections) ?? [];
    out.sections = list.map((x, n) => section(c, x, `sections[${n}]`, n));
    c.unique(out.sections, 'sections', (s) => s.id, 'id');
  }
  const list = c.list(raw.items, 'items', LIMITS.items) ?? [];
  out.items = list.map((x, n) => item(c, x, `items[${n}]${x && typeof x.key === 'string' ? ' ' + x.key : ''}`));
  c.unique(out.items, 'items', (i) => i.key, 'key');
  if (out.sections) {
    const ids = new Set(out.sections.map((s) => s?.id));
    for (const i of out.items) if (i?.section && !ids.has(i.section)) c.fail(`items ${i.key}`, `section ${i.section} が sections に無い`);
  }
  if (c.errors.length) throw new ValidationError(c.errors);
  if (raw.source !== undefined) out.source = normalizeSource(raw.source);
  return out;
}
