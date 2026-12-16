#!/usr/bin/env node
// PR ごとの判断（急ぎ度・ラベル・なぜ・次の一手）を、検査してから保存する。判断するのは gh-triage skill の Claude で、ここは検査と保存だけ。
//
//   node plan.mjs save --file plan.json   state/last.json に照らして検査し、state/plan.json に書く
//   node plan.mjs save --file -           同じ（標準入力から）
//   node plan.mjs show                    保存してある判断と、今の収集に対するものかどうかを出す
//
// 入力:
//   { "items": [                                              active な PR を全部。節ごとに、やる順で
//       { "key": "OWNER/REPO#N", "urgency": "now|today|later",
//         "label": "返信|修正|マージ|レビュー待ち",              自分の PR だけ
//         "why": "...", "next": "..." } ] }                   next は自分の PR とメンション（動詞で始める）
//
// 残すのは PR ごとの項目だけ（ボード全体への文章は持たない。ほかのキーは捨てる）。
// 判断と収集は based_on（= last.json の generated_at）で突き合わせる。
// save は、Paddock に届いたかを標準エラーに 1 行で言う。Paddock には何も送らないので（Paddock の側が置き場を読む）、
// Paddock が置き場に書く控えから「この収集を読んだか」を言う。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Fail, cacheDir, isoSeconds, main, paddockReceipt, parseFlags, readJsonOr, writeAtomic } from './lib.mjs';

export const URGENCY = ['now', 'today', 'later'];
export const LABELS = ['返信', '修正', 'マージ', 'レビュー待ち'];
const MAX_NOW = 3;

/** -> 問題の一覧（空なら合格）。 */
export function validate(plan, snap) {
  const errs = [];
  const byKey = new Map(snap.items.map((i) => [i.key, i]));
  const items = plan?.items;
  if (!Array.isArray(items)) return ['items は配列'];
  const seen = new Set();
  items.forEach((e, n) => {
    const key = e && typeof e === 'object' ? e.key : undefined;
    const where = `items[${n}] ${key ?? ''}`.trim();
    const it = byKey.get(key);
    if (!it) return errs.push(`${where}: スナップショットに無い key`);
    if (seen.has(key)) errs.push(`${where}: 重複`);
    seen.add(key);
    if (it.quiet.length) errs.push(`${where}: quiet（${it.quiet.join(',')}）。quiet なものは入れない`);
    if (!URGENCY.includes(e.urgency)) errs.push(`${where}: urgency は ${URGENCY.join(' / ')}`);
    if (!String(e.why ?? '').trim()) errs.push(`${where}: why が空`);
    if (it.kind === 'own_pr' && !LABELS.includes(e.label)) errs.push(`${where}: 自分の PR には label（${LABELS.join(' / ')}）が要る`);
    if (it.kind !== 'review_request' && !String(e.next ?? '').trim()) errs.push(`${where}: 自分の PR とメンションには next（動詞で始める）が要る`);
  });
  const missing = snap.items.filter((i) => !i.quiet.length && !seen.has(i.key)).map((i) => i.key);
  if (missing.length) errs.push('active なのに items に無い: ' + missing.join(', '));
  const now = items.filter((e) => e && typeof e === 'object' && e.urgency === 'now').length;
  if (now > MAX_NOW) errs.push(`urgency: now が ${now} 件（最大 ${MAX_NOW}）`);
  return errs;
}

async function loadSnapshot(state) {
  const snap = await readJsonOr(path.join(state, 'last.json'), null);
  if (!snap) throw new Fail(`${path.join(state, 'last.json')} が無い。先に collect.mjs を --kind なしで実行する`);
  return snap;
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function save(argv, state) {
  const { flags } = parseFlags(argv, { file: String });
  if (!flags.file) throw new Fail('save には --file FILE（- で標準入力）が要る');
  const raw = flags.file === '-' ? await readStdin() : await readFile(flags.file, 'utf8');
  let plan;
  try { plan = JSON.parse(raw); } catch (e) { throw new Fail(`JSON でない: ${e.message}`); }
  const snap = await loadSnapshot(state);
  const errs = validate(plan, snap);
  if (errs.length) throw new Fail('保存しなかった:\n- ' + errs.join('\n- '));
  const keep = ['key', 'urgency', 'label', 'why', 'next'];
  const out = {
    based_on: snap.generated_at,
    written_at: isoSeconds(Date.now()),
    items: plan.items.map((e) => Object.fromEntries(keep.filter((k) => e[k]).map((k) => [k, e[k]]))),
  };
  await writeAtomic(path.join(state, 'plan.json'), JSON.stringify(out, null, 1));
  process.stdout.write(`保存した: ${path.join(state, 'plan.json')}（${out.items.length} 件、収集 ${out.based_on}）\n`);
  // Paddock に届いたかを 1 行で言う（Paddock が置き場を読んだ控えから）
  const cache = path.dirname(state);
  process.stderr.write(seenByPaddock(await paddockReceipt(cache), snap.generated_at, cache) + '\n');
}

/**
 * Paddock がこの収集を読んだか（控えの generated_at が同じか）を 1 行にする。スクリプトは Paddock に何も送らないので、届いたかはここでしか分からない。
 * 収集から判断の保存までには数十秒以上あるので、Paddock が置き場を読んでいれば（数秒おき）、ここでは読み終えている。
 */
export function seenByPaddock(receipt, generatedAt, cache) {
  if (receipt?.generated_at === generatedAt) return 'Paddock はこの収集を読んでいる';
  const last = receipt ? `最後に読んだのは ${receipt.generated_at} の収集` : 'この置き場を読んだ跡が無い';
  return `Paddock はこの収集をまだ読んでいない（${last}）。Paddock が動いているか、Paddock の設定の connectors.gh-triage.cache がこの置き場（${cache}。Paddock の側から見たパスで書く）を指しているかを見る`;
}

async function show(state) {
  const plan = await readJsonOr(path.join(state, 'plan.json'), null);
  if (!plan) throw new Fail(`${path.join(state, 'plan.json')} が無い`);
  plan.matches_snapshot = plan.based_on === (await loadSnapshot(state)).generated_at;
  process.stdout.write(JSON.stringify(plan, null, 1) + '\n');
}

main(import.meta.url, async ([cmd, ...rest]) => {
  const state = path.join(cacheDir(), 'state');
  if (cmd === 'save') return save(rest, state);
  if (cmd === 'show') return show(state);
  throw new Fail('使い方: plan.mjs save --file FILE|-  /  plan.mjs show');
});
