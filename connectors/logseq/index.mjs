// Logseq のグラフ（Markdown ファイル型）から「やること」（TODO / DOING などの marker が付いたブロック）を Paddock に入れる同梱 connector。
// グラフは Paddock と同じマシンのフォルダなので、Paddock のプロセスの中で動かす。読むだけで、Logseq のファイルには書かない。
//
// 設定（config.json の connectors.logseq）:
//   path          Logseq のグラフのフォルダ（必須。journals/ と pages/ がある場所。先頭の ~/ はホームに直す）
//   dirs          読むフォルダ（既定 ["journals", "pages"]。logseq/（bak や version-files）は読まない）
//   markers       { doing: [...], todo: [...], waiting: [...] }  どの marker をどの節に出すか（既定は下の MARKERS。DONE / CANCELED は出さない）
//   graph         logseq:// のリンクに使うグラフ名（既定: path のフォルダ名）
//   intervalSec   読み直す間隔（既定 30。更新時刻と大きさが変わったファイルだけ読み直す）
//   例: "logseq": { "path": "~/Documents/logseq-notes" }
//   行の URL は logseq://graph/<グラフ名>?… なので、Enter で開くには Paddock の設定に "open": { "schemes": ["logseq:"] } が要る。
//
// 決めたこと:
// 1. source は logseq。毎回グラフ全体を読むので「今の全件」が分かる → snapshot（読めないファイルが 1 つでもあれば送らずに throw）。
// 2. 同梱（ローカルのファイル）。
// 3. key: ブロックに id:: プロパティ（Logseq がブロック参照のときに付ける UUID）があれば「id:<UUID>」。
//    無ければ「グラフ内のファイルの相対パス#本文の SHA-1 の先頭 12 桁」（本文は marker・優先度・SCHEDULED などを除いた 1 行目）。
//    同じファイルに同じ本文があれば 2 つ目から「~2」「~3」を付ける。
//    弱点: id:: の無いブロックは、本文を書き換える・別のページへ移す・ページ名を変えると別物になり、「見ない」「済み」が外れて出てくる。
//    同じ本文のブロックの順が入れ替わると、~2 の付き先が入れ替わる。marker を TODO → DOING にするのは本文に入らないので同じ key のまま。
// 4. 節（group: Logseq、pos 300 番台）: 進行中（DOING / NOW）300 → やること（TODO / LATER）301 → 待ち（WAITING）302。
//    節の中は、期限か予定の日付がある物を日付の早い順に先に、残りは journal の新しい順 → ページ名 → ファイルの中の順。
// 5. 1 行: name = ページ名（journal は 2026-12-10）、title = ブロックの 1 行目（marker と優先度を除き、[[ ]] を外す）、
//    state = marker、summary = 親ブロックの 1 行目をたどったもの（どの話の中の TODO か）、
//    tags = 期限切れ（bad）/ 今日まで（warn）/ 今日（予定が今日）、badges = 優先度 #A と 期限 / 予定 の日付、
//    tone = 期限切れなら bad、期限が今日なら warn、at = DOING なら LOGBOOK の開いている CLOCK の時刻、それ以外は journal の日付、
//    details = ブロック（子も含む本文）と場所（ファイル:行）。
// 6. hidden: 予定（SCHEDULED）が明日以降のもの（scheduled_later）。テンプレート（template:: の付いたブロックとその子）、
//    コードブロックの中、DONE / CANCELED は item にしない。
//    revision = marker・予定・期限（TODO → DOING や期限の変更で「済み」「後で」から戻る。本文の書き換えでは戻らない）。
//    操作は無し（読み取りだけ。Logseq のファイルへの書き戻しは入れていない）。Enter は logseq:// で Logseq のそのページ / ブロックを開く。
//
// 本物のグラフで未確認の前提（この connector は、本物のファイルを 1 つも見ずに、Logseq の書式の知識だけで書いた。違っていたらここから直す）:
// - フォルダは journals/ と pages/。journal のファイル名は yyyy_MM_dd.md（:journal/file-name-format が既定のまま）。
// - 名前空間はファイル名の ___（新しい形）か %2F（古い形）。ページ名は title:: があればそちら。ページのプロパティはファイル先頭の「- 」の付かない key:: value 行。
// - ブロックは「- 」で始まり、字下げはタブか空白。続きの行（プロパティなど）は「- 」の位置から空白 2 つ下げる。
// - marker は TODO DOING NOW LATER WAITING WAIT IN-PROGRESS DONE CANCELED CANCELLED。優先度 [#A] は marker の直後。
//   見出しブロックは「- ## TODO …」の形と仮定した（marker と ## の前後は特に自信が無い）。
// - 「SCHEDULED: <2026-12-14 Mon …>」「DEADLINE: <…>」の形。:LOGBOOK: の中の、閉じていない「CLOCK: [2026-12-10 Thu 14:05:00]」。
// - id:: は UUID。テンプレートは template:: で表す。
// - logseq://graph/<グラフ名>?page=<ページ名> と ?block-id=<UUID> で開ける。グラフ名はフォルダ名と同じ。
//   journal のページ名は既定の書式「MMM do, yyyy」（Dec 10th, 2026）。
// - .org のファイルは読まない。
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defineConnector } from '../../sdk/index.mjs';

const GROUP = 'Logseq';
const SECTIONS = [
  { id: 'doing', title: '進行中', tone: 'info', headline: true },
  { id: 'todo', title: 'やること', headline: true },
  { id: 'waiting', title: '待ち' },
].map((s, n) => ({ ...s, group: GROUP, pos: 300 + n }));
const MARKERS = { doing: ['DOING', 'NOW', 'IN-PROGRESS'], todo: ['TODO', 'LATER'], waiting: ['WAITING', 'WAIT'] };
// Logseq が marker として扱う言葉（出さないものも含む。ここに無い大文字の言葉は marker とみなさない）
const ALL_MARKERS = ['TODO', 'DOING', 'NOW', 'LATER', 'WAITING', 'WAIT', 'IN-PROGRESS', 'DONE', 'CANCELED', 'CANCELLED'];
const MARKER_RE = new RegExp(`^(?:#{1,6}\\s+)?(${ALL_MARKERS.join('|')})(?:\\s+(.*))?$`);
const PROP_RE = /^([A-Za-z0-9_./-]+):: ?(.*)$/;
const DATE_RE = /^(SCHEDULED|DEADLINE): <(\d{4}-\d{2}-\d{2})[^>]*>/;
const CLOCK_RE = /^CLOCK: \[(\d{4})-(\d{2})-(\d{2}) [^\]\s]+ (\d{2}):(\d{2})(?::(\d{2}))?\]\s*$/; // 閉じていない（-- の無い）CLOCK
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const width = (ws) => ws.replace(/\t/g, '  ').length;
const ymd = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const localMidnight = (date) => { const [y, m, d] = date.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
const plain = (s) => s.replace(/\[\[([^\]]+)\]\]/g, '$1').trim();
const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/**
 * ファイルの相対パスからページを決める。journals/2026_12_10.md は journal（date: 2026-12-10）、
 * pages/ は名前空間の ___（新しい形）と %2F（古い形）を / に戻す。title:: があればそれを優先する（呼ぶ側で）。
 */
export function pageOf(relpath) {
  const base = path.basename(relpath, path.extname(relpath));
  const j = /^(\d{4})_(\d{2})_(\d{2})$/.exec(base);
  if (relpath.split('/')[0] === 'journals' && j) return { name: `${j[1]}-${j[2]}-${j[3]}`, journal: `${j[1]}-${j[2]}-${j[3]}` };
  let name = base.replace(/___/g, '/');
  try { name = decodeURIComponent(name); } catch { /* % を含むだけの名前 */ }
  return { name, journal: null };
}

/**
 * Markdown ファイル 1 つを読み、marker の付いたブロックを返す（純粋な関数）。
 * ブロックは「- 」で始まる行。字下げ（タブ、または空白）が深いものが子。次の「- 」までの行はそのブロックの続き（プロパティ、SCHEDULED、LOGBOOK、本文の続き）。
 * ``` の中は、「- TODO」で始まっていてもブロックとみなさない。
 */
export function parsePage(text, relpath) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  const page = pageOf(relpath);
  const pageProps = {};
  const all = [];
  const stack = [];
  let cur = null, fence = false;
  const isTemplate = (b) => b.body.some((l) => !l.code && PROP_RE.exec(l.s.trim())?.[1] === 'template');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = fence ? null : /^([\t ]*)-(?: (.*))?$/.exec(line);
    if (m) {
      const indent = width(m[1]);
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop().end = i;
      const parent = stack[stack.length - 1] ?? null;
      cur = { indent, ws: m[1], first: (m[2] ?? '').trim(), line: i + 1, start: i, end: lines.length, body: [], parent, template: !!parent && (parent.template || isTemplate(parent)) };
      stack.push(cur);
      all.push(cur);
      if (cur.first.startsWith('```')) fence = true;
      continue;
    }
    const opens = line.trim().startsWith('```');
    if (cur) cur.body.push({ s: line, code: fence && !opens });
    else if (!fence) { const p = PROP_RE.exec(line.trim()); if (p) pageProps[p[1].toLowerCase()] = p[2].trim(); }
    if (opens) fence = !fence;
  }
  if (pageProps.title && !page.journal) page.name = pageProps.title;

  const out = [];
  for (const b of all) {
    const mk = MARKER_RE.exec(b.first);
    if (!mk || b.template || isTemplate(b)) continue;
    let rest = mk[2] ?? '';
    const pr = /^\[#([A-Z])\]\s*/.exec(rest);
    if (pr) rest = rest.slice(pr[0].length);
    const props = {};
    let scheduled = null, deadline = null, clock = null, logbook = false;
    for (const { s, code } of b.body) {
      if (code) continue;
      const t = s.trim();
      if (t === ':LOGBOOK:') { logbook = true; continue; }
      if (t === ':END:') { logbook = false; continue; }
      if (logbook) {
        const c = CLOCK_RE.exec(t);
        if (c) clock = new Date(+c[1], c[2] - 1, +c[3], +c[4], +c[5], +(c[6] ?? 0)).getTime();
        continue;
      }
      const d = DATE_RE.exec(t);
      if (d) { if (d[1] === 'SCHEDULED') scheduled = d[2]; else deadline = d[2]; continue; }
      const p = PROP_RE.exec(t);
      if (p) props[p[1].toLowerCase()] = p[2].trim();
    }
    const crumbs = [];
    for (let a = b.parent; a; a = a.parent) {
      const am = MARKER_RE.exec(a.first);
      crumbs.unshift(plain(am ? am[2] ?? '' : a.first));
    }
    out.push({
      file: relpath, line: b.line, page: page.name, journal: page.journal,
      marker: mk[1], priority: pr?.[1] ?? null, text: rest.trim(),
      id: props.id ?? null, scheduled, deadline, clock,
      parents: crumbs.filter(Boolean),
      md: blockMd(lines.slice(b.start, b.end), b.ws),
    });
  }
  return out;
}

// ブロック（と子）の行を、詳細に出す Markdown のリストに直す。プロパティと LOGBOOK は落とす
function blockMd(lines, ws) {
  const out = [];
  let logbook = false, fence = false;
  for (const raw of lines) {
    const s = raw.startsWith(ws) ? raw.slice(ws.length) : raw.trimStart();
    const t = s.trim();
    if (t.startsWith('```')) fence = !fence;
    if (!fence) {
      if (t === ':LOGBOOK:') { logbook = true; continue; }
      if (t === ':END:' && logbook) { logbook = false; continue; }
      if (logbook || PROP_RE.test(t)) continue;
    }
    out.push(s.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length)));
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join('\n');
}

const journalTitle = (date) => { const [y, m, d] = date.split('-').map(Number); return `${MONTHS[m - 1]} ${ordinal(d)}, ${y}`; };

/** logseq://graph/<グラフ>?block-id=… / ?page=… */
export function blockUrl(b, graph) {
  if (!graph) return undefined;
  const base = 'logseq://graph/' + encodeURIComponent(graph);
  if (b.id) return base + '?block-id=' + encodeURIComponent(b.id);
  return base + '?page=' + encodeURIComponent(b.journal ? journalTitle(b.journal) : b.page);
}

/**
 * parsePage の結果（全ファイル分）を、snapshot の item に直す（純粋な関数）。
 * now は「今日」を決めるための時刻（期限切れ・今日・明日以降の予定）。
 */
export function toItems(blocks, { now = Date.now(), graph = null, markers = MARKERS } = {}) {
  const sectionOf = new Map();
  for (const [section, list] of Object.entries(markers)) for (const mk of list ?? []) sectionOf.set(String(mk).toUpperCase(), section);
  const today = ymd(now);
  const seen = new Map();
  const items = [];
  for (const b of blocks) {
    const section = sectionOf.get(b.marker);
    if (!section || !SECTIONS.some((s) => s.id === section)) continue;
    let key = b.id ? 'id:' + b.id : `${b.file.slice(0, 280)}#${sha(b.text)}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) key += '~' + n;

    const overdue = b.deadline && b.deadline < today;
    const dueToday = b.deadline === today;
    const tags = overdue ? [{ text: '期限切れ', tone: 'bad' }] : dueToday ? [{ text: '今日まで', tone: 'warn' }] : b.scheduled === today ? ['今日'] : [];
    const facts = [
      ['ファイル', `${b.file}:${b.line}`], ['ページ', b.page], ['marker', b.marker], ['優先度', b.priority],
      ['予定', b.scheduled], ['期限', b.deadline], ['id', b.id],
    ].filter(([, v]) => v);
    items.push({
      key, section,
      name: cut(b.page, 120),
      title: cut(plain(b.text) || '（本文なし）', 500),
      url: blockUrl(b, graph),
      state: b.marker,
      tone: overdue ? 'bad' : dueToday ? 'warn' : undefined,
      tags,
      summary: cut(b.parents.join(' › '), 2000),
      badges: [b.priority && '#' + b.priority, b.deadline && '期限 ' + b.deadline.slice(5), b.scheduled && '予定 ' + b.scheduled.slice(5)].filter(Boolean),
      at: (section === 'doing' && b.clock) || (b.journal ? localMidnight(b.journal) : undefined),
      revision: [b.marker, b.scheduled ?? '', b.deadline ?? ''].join('|'),
      hidden: b.scheduled && b.scheduled > today ? 'scheduled_later' : undefined,
      details: [
        { name: 'block', title: 'ブロック', md: b.md },
        { name: 'info', title: '場所', md: facts.map(([k, v]) => `- **${k}** ${v}`).join('\n') },
      ],
      data: { file: b.file, line: b.line },
      _sort: [b.deadline && b.scheduled ? (b.deadline < b.scheduled ? b.deadline : b.scheduled) : b.deadline || b.scheduled || '', b.journal ?? '', b.page, b.file, b.line],
    });
  }
  const order = (x) => SECTIONS.findIndex((s) => s.id === x.section);
  items.sort((a, b) => {
    const [ad, aj, ap, af, al] = a._sort, [bd, bj, bp, bf, bl] = b._sort;
    return order(a) - order(b)
      || (ad && bd ? ad.localeCompare(bd) : ad ? -1 : bd ? 1 : 0)   // 日付のある物が先、早い順
      || (aj && bj ? bj.localeCompare(aj) : aj ? -1 : bj ? 1 : 0)   // journal は新しい順、ページより先
      || ap.localeCompare(bp) || af.localeCompare(bf) || al - bl;
  });
  return items.map(({ _sort, ...i }) => i);
}

/** 設定を確かめて、グラフのフォルダの絶対パスを返す。足りなければ、どこに何を書けばよいかを投げる */
export function graphDir(cfg = {}) {
  const raw = cfg.path;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('connectors.logseq.path に Logseq のグラフのフォルダ（journals/ と pages/ がある場所）を書く');
  const dir = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  if (!path.isAbsolute(dir)) throw new Error(`connectors.logseq.path は絶対パス（か ~/ で始まるパス）で書く: ${raw}`);
  return dir;
}

/** グラフの Markdown を全部読む（I/O）。更新時刻と大きさが前と同じファイルは、前に読んだ結果を使う */
async function readGraph(dir, dirs, cache) {
  const st = await stat(dir).catch((e) => { throw new Error(`connectors.logseq.path のフォルダが読めない（${dir}）: ${e.code ?? e.message}`); });
  if (!st.isDirectory()) throw new Error(`connectors.logseq.path がフォルダでない: ${dir}`);
  const files = [];
  let found = 0;
  for (const sub of dirs) {
    let names;
    try { names = await readdir(path.join(dir, sub), { recursive: true }); }
    catch (e) { if (e.code === 'ENOENT') continue; throw new Error(`${path.join(dir, sub)} が読めない: ${e.code ?? e.message}`); }
    found++;
    for (const n of names) {
      if (!n.endsWith('.md') || n.split(path.sep).some((p) => p.startsWith('.'))) continue;
      files.push(path.posix.join(sub, n.split(path.sep).join('/')));
    }
  }
  if (!found) throw new Error(`${dir} に ${dirs.join(' / ')} が無い（Logseq のグラフのフォルダを connectors.logseq.path に書く）`);
  const blocks = [];
  const live = new Set(files);
  for (const rel of files.sort()) {
    const abs = path.join(dir, rel);
    const s = await stat(abs);
    const hit = cache.get(rel);
    if (hit && hit.mtimeMs === s.mtimeMs && hit.size === s.size) { blocks.push(...hit.blocks); continue; }
    const parsed = parsePage(await readFile(abs, 'utf8'), rel);
    cache.set(rel, { mtimeMs: s.mtimeMs, size: s.size, blocks: parsed });
    blocks.push(...parsed);
  }
  for (const k of cache.keys()) if (!live.has(k)) cache.delete(k);
  return blocks;
}

export default defineConnector({
  source: 'logseq',
  title: GROUP,

  async start(ctx) {
    const cfg = ctx.config;
    const interval = cfg.intervalSec ?? 30;
    const cache = new Map(); // 相対パス -> { mtimeMs, size, blocks }
    await ctx.paddock.describe({ pos: 300, expect_every_sec: Math.max(interval, 1) });

    // 設定の誤りも ctx.every の中で投げる（理由が画面に出る）
    ctx.every(interval, async () => {
      const dir = graphDir(cfg);
      const dirs = Array.isArray(cfg.dirs) && cfg.dirs.length ? cfg.dirs.map(String) : ['journals', 'pages'];
      const blocks = await readGraph(dir, dirs, cache);
      const items = toItems(blocks, { now: Date.now(), graph: cfg.graph ?? path.basename(dir), markers: cfg.markers ?? MARKERS });
      await ctx.paddock.snapshot({ sections: SECTIONS, items });
    });
  },
});
