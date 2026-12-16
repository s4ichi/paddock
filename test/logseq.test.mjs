import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePage, toItems, graphDir } from '../connectors/logseq/index.mjs';
import { startPaddock, until } from './helpers.mjs';

const fx = (f) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', f);
const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

// フィクスチャのグラフを一時フォルダに写す（ファイルを書き換えて「消えたら消える」を見るため）
function copyGraph(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-logseq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const graph = path.join(dir, 'my-notes');
  cpSync(fx('logseq'), graph, { recursive: true });
  return graph;
}

test('logseq: marker の付いたブロックが節ごとに並ぶ（隠すもの・拾わないもの・1 行の中身）', async (t) => {
  const graph = copyGraph(t);
  const p = await startPaddock(t, { connectors: { logseq: { path: graph, intervalSec: 0.05 } } });
  const b = await until(async () => { const x = await p.board(); return x.groups.some((g) => g.title === 'Logseq' && g.sections.some((s) => s.items.length)) && x; });

  const g = b.groups.find((x) => x.title === 'Logseq');
  assert.deepEqual(g.sections.map((s) => [s.id, s.title, s.items.map((i) => [i.name, i.title])]), [
    ['doing', '進行中', [['2026-12-14', '定期チェック'], ['2026-12-10', 'Paddock の Logseq connector を書く']]],
    ['todo', 'やること', [
      ['2026-12-10', 'api の Timeout 修正をレビューする'], // 期限 12-12（日付のある物が先）
      ['2026-12-14', '経費精算'],                               // 予定 12-14
      ['area/infra', 'terraform の lock を更新する #infra'],   // area___infra.md は名前空間 area/infra。ページは名前順
      ['Project Alpha', '設計書を書く'],                         // title:: のページ名。同じ本文が 2 つ
      ['Project Alpha', '設計書を書く'],
      ['Templates', 'テンプレートの外の TODO'],
    ]],
    ['waiting', '待ち', [['2026-12-10', 'alice さんの返事待ち（infra の role）']]],
  ], 'DONE / CANCELED、コードブロックの中、テンプレート、logseq/bak の中は出さない');

  const src = b.sources.find((s) => s.id === 'logseq');
  assert.deepEqual({ ...src.hidden }, { scheduled_later: 1 }, '予定が明日以降のもの（LATER 2099-01-05）は件数だけ');

  const review = g.sections[1].items[0];
  assert.deepEqual(
    [review.state, review.tone, review.tags, review.badges, review.summary, review.at, review.url],
    ['TODO', 'bad', [{ text: '期限切れ', tone: 'bad' }], [{ text: '#A' }, { text: '期限 12-12' }], '朝会', local(2026, 12, 10), 'logseq://graph/my-notes?page=Dec%2010th%2C%202026'],
  );
  const [doing] = g.sections[0].items.filter((i) => i.name === '2026-12-10');
  assert.equal(doing.at, local(2026, 12, 10, 14, 5), 'DOING は LOGBOOK の開いている CLOCK から');
  const expense = g.sections[1].items[1];
  assert.equal(expense.url, 'logseq://graph/my-notes?block-id=6759a1b2-0000-4000-8000-000000000001', 'id:: があればブロックを開く');

  const detail = (await p.ui('GET', `/api/v1/items/${doing.id}`)).json.details;
  assert.deepEqual(detail.map((d) => d.name), ['block', 'info']);
  assert.equal(detail[0].md, '- DOING Paddock の Logseq connector を書く\n  - 節は DOING / TODO / WAITING', 'LOGBOOK は詳細に出さない');
  assert.match(detail[1].md, /\*\*ファイル\*\* journals\/2026_12_10\.md:5/);
});

test('logseq: 情報源から消えたブロックは行も消え、marker を変えても同じ key のまま節が移る', async (t) => {
  const graph = copyGraph(t);
  const p = await startPaddock(t, { connectors: { logseq: { path: graph, intervalSec: 0.05 } } });
  // 一覧の行には section が無いので、節からたどる。?all=1 で hidden も含める
  const keysOf = async () => (await p.board('?all=1')).groups.flatMap((g) => g.sections.filter((s) => s.source === 'logseq').flatMap((s) => s.items.map((i) => [i.key, s.id])));
  const before = await until(async () => { const k = await keysOf(); return k.length && k; });
  const infra = before.find(([k]) => k.startsWith('pages/area___infra.md#'));
  assert.ok(infra);
  assert.ok(before.some(([k]) => k === 'id:6759a1b2-0000-4000-8000-000000000001'));

  writeFileSync(path.join(graph, 'pages', 'area___infra.md'), '- DOING [[terraform]] の lock を更新する #infra\n');
  writeFileSync(path.join(graph, 'journals', '2026_12_14.md'), '- NOW 定期チェック\n');
  const after = await until(async () => { const k = await keysOf(); return k.length === before.length - 1 && k; });
  assert.deepEqual(after.find(([k]) => k === infra[0]), [infra[0], 'doing'], 'TODO → DOING は同じ item のまま');
  assert.ok(!after.some(([k]) => k.startsWith('id:')), '消えたブロックの行は消える');
});

test('logseq: path が無い・間違っているときは、直し方が画面に出る', async (t) => {
  const p = await startPaddock(t, { connectors: { logseq: {} } });
  const s = await until(async () => (await p.board()).sources.find((x) => x.id === 'logseq' && x.error));
  assert.match(s.error, /connectors\.logseq\.path に Logseq のグラフのフォルダ/);

  const q = await startPaddock(t, { connectors: { logseq: { path: path.join(os.tmpdir(), 'no-such-logseq-graph') } } });
  const s2 = await until(async () => (await q.board()).sources.find((x) => x.id === 'logseq' && x.error));
  assert.match(s2.error, /フォルダが読めない.*ENOENT/);
  assert.throws(() => graphDir({ path: 'notes' }), /絶対パス/);
});

test('logseq: ブロックの読み方（空白の字下げ・プロパティ・コードブロック・見出し）と、今日・明日以降の判定', () => {
  const md = [
    'title:: 名前空間/ページ',
    '- 親',
    '    - TODO [#B] 空白で字下げした子',
    '      SCHEDULED: <2026-12-14 Mon 10:00 .+1d>',
    '      foo:: bar',
    '- ```',
    '- TODO コードの中',
    '```',
    '- ## TODO 見出しの TODO',
    '- TODOだけ（marker でない）',
    '- LATER',
  ].join('\n');
  const blocks = parsePage(md, 'pages/x.md');
  assert.deepEqual(blocks.map((b) => [b.marker, b.priority, b.text, b.scheduled, b.parents, b.page, b.line]), [
    ['TODO', 'B', '空白で字下げした子', '2026-12-14', ['親'], '名前空間/ページ', 3],
    ['TODO', null, '見出しの TODO', null, [], '名前空間/ページ', 9],
    ['LATER', null, '', null, [], '名前空間/ページ', 11],
  ]);

  const items = toItems(blocks, { now: local(2026, 12, 14, 9), graph: null });
  assert.deepEqual(items.map((i) => [i.title, i.tags, i.hidden, i.url]), [
    ['空白で字下げした子', ['今日'], undefined, undefined],
    ['見出しの TODO', [], undefined, undefined],
    ['（本文なし）', [], undefined, undefined],
  ]);
  assert.equal(toItems(blocks, { now: local(2026, 12, 13, 9) })[0].hidden, 'scheduled_later', '前の日に見ると、明日以降の予定');
  assert.deepEqual(toItems(blocks, { markers: { todo: ['LATER'] } }).map((i) => i.title), ['（本文なし）'], 'markers で出す marker を選べる');
});
