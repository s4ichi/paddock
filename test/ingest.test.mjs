import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createIngest, NotFound } from '../src/ingest.mjs';
import { buildBoard } from '../src/board.mjs';
import { ValidationError, normalizeItem } from '../sdk/schema.mjs';
import { sections } from './helpers.mjs';

function setup() {
  const store = new Store(':memory:');
  const clock = { t: 1_800_000_000_000 };
  const ingest = createIngest(store, { now: () => clock.t });
  const rows = (opts) => buildBoard(store, { now: clock.t, ...opts }).groups.flatMap((g) => g.sections.flatMap((s) => s.items));
  return { store, clock, ingest, rows };
}
const snap = (...items) => ({ sections, items });

test('snapshot: 入る・変わらなければ何も起きない・変われば更新・無くなれば消える', () => {
  const { store, ingest, rows } = setup();
  const r1 = ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }, { key: 'y', section: 'b', title: 'Y' }));
  assert.deepEqual([r1.created, r1.updated, r1.unchanged, r1.gone], [2, 0, 0, 0]);
  assert.deepEqual(rows().map((i) => i.title), ['X', 'Y']);

  const rev = store.rev();
  const r2 = ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }, { key: 'y', section: 'b', title: 'Y' }));
  assert.equal(r2.unchanged, 2);
  assert.equal(r2.changed, false);
  assert.equal(store.rev(), rev, '同じ内容なら画面を描き直させない');

  const r3 = ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X2' }));
  assert.deepEqual([r3.updated, r3.gone], [1, 1]);
  assert.deepEqual(rows().map((i) => i.title), ['X2']);
  assert.ok(store.rev() > rev);
});

test('snapshot: 送らなかったフィールドは消える（丸ごと置き換え）。並びは配列の順', () => {
  const { ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X', summary: 's', tags: ['t'] }, { key: 'y', section: 'a', title: 'Y' }));
  ingest.snapshot('src', snap({ key: 'y', section: 'a', title: 'Y' }, { key: 'x', section: 'a', title: 'X' }));
  const got = rows();
  assert.deepEqual(got.map((i) => i.key), ['y', 'x']);
  assert.equal(got[1].summary, undefined);
  assert.equal(got[1].tags, undefined);
});

test('snapshot: 1 件でも検査に通らなければ何も変えない', () => {
  const { ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }));
  assert.throws(() => ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'changed' }, { key: 'bad', section: 'a' })), ValidationError);
  assert.throws(() => ingest.snapshot('src', { items: [{ key: 'z', section: 'nowhere', title: 'Z' }] }), /section nowhere/);
  assert.throws(() => ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X', tytle: 'typo' })), /unknown field tytle/);
  assert.deepEqual(rows().map((i) => i.title), ['X']);
});

test('ユーザーの状態は connector に上書きされない。消えて戻っても「見ない」は残る', () => {
  const { store, ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }, { key: 'y', section: 'a', title: 'Y' }));
  const [x, y] = rows();
  ingest.user(x.id, { status: 'muted' });
  ingest.user(y.id, { pinned: true, note: 'あとで聞く' });
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X 改' }, { key: 'y', section: 'a', title: 'Y 改' }));
  assert.deepEqual(rows().map((i) => [i.title, i.user.pinned, i.user.note]), [['Y 改', true, 'あとで聞く']]);
  assert.equal(buildBoard(store).sources[0].user_hidden.muted, 1);

  ingest.snapshot('src', snap({ key: 'y', section: 'a', title: 'Y 改' }));
  const back = ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X 再' }, { key: 'y', section: 'a', title: 'Y 改' }));
  assert.equal(back.returned, 1);
  assert.deepEqual(rows().map((i) => i.key), ['y'], '戻ってきても「見ない」のまま');
  assert.deepEqual(ingest.items('src', { user_status: 'muted' }).map((i) => i.key), ['x']);
});

test('revision が変わると「済み」「後で」は一覧に戻る。「見ない」は戻らない', () => {
  const { clock, ingest, rows } = setup();
  const items = (rev) => ['d', 's', 'm'].map((key) => ({ key, section: 'a', title: key, revision: rev }));
  ingest.snapshot('src', snap(...items('r1')));
  const [d, s, m] = rows();
  ingest.user(d.id, { status: 'done' });
  ingest.user(s.id, { status: 'snoozed', snooze_until: clock.t + 3600e3 });
  ingest.user(m.id, { status: 'muted' });
  assert.deepEqual(rows(), []);

  ingest.snapshot('src', snap(...items('r1').map((i) => ({ ...i, summary: '題名だけ変わった' }))));
  assert.deepEqual(rows(), [], 'revision が同じなら隠れたまま');

  ingest.snapshot('src', snap(...items('r2')));
  assert.deepEqual(rows().map((i) => [i.key, i.user.status]), [['d', 'open'], ['s', 'open']]);
});

test('「後で」は期限が来たら戻る', () => {
  const { store, clock, ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }));
  assert.throws(() => ingest.user(rows()[0].id, { status: 'snoozed' }), /snooze_until/);
  ingest.user(rows()[0].id, { status: 'snoozed', snooze_until: clock.t + 1000 });
  assert.deepEqual(rows(), []);
  clock.t += 2000;
  assert.deepEqual(rows().map((i) => i.user.status), ['open'], '期限を過ぎたら、掃除の前でも一覧に出る');
  assert.equal(store.unsnooze(clock.t), 1);
});

test('patch: 一部だけ変える・null で消す。同じ内容の snapshot が来ても「変化なし」になる', () => {
  const { ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X', summary: 's', badges: ['b'] }));
  ingest.patch('src', 'x', { tags: [{ text: '今すぐ', tone: 'bad' }], summary: null, section: 'b' });
  const [x] = rows();
  assert.deepEqual([x.tags, x.summary, x.badges], [[{ text: '今すぐ', tone: 'bad' }], undefined, [{ text: 'b' }]]);
  const r = ingest.snapshot('src', snap({ key: 'x', section: 'b', title: 'X', tags: [{ text: '今すぐ', tone: 'bad' }], badges: ['b'] }));
  assert.equal(r.unchanged, 1);
  assert.throws(() => ingest.patch('src', 'nope', { title: 'T' }), NotFound);
  assert.throws(() => ingest.patch('src', 'x', { title: null }), ValidationError);
  assert.throws(() => ingest.patch('src', 'x', { details: [] }), /detail\(\)/);
});

test('detail: 区画ごとに書ける。snapshot は詳細も丸ごと置き換える', () => {
  const { store, ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X', details: [{ name: 'plan', md: 'なぜ' }] }));
  ingest.detail('src', 'x', 'pre-review', { title: '事前レビュー', md: '# 重さ' });
  assert.deepEqual(rows()[0].details.map((d) => d.name), ['plan', 'pre-review']);
  assert.deepEqual(store.details(rows()[0].id).map((d) => d.md), ['なぜ', '# 重さ']);

  const same = ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X', details: [{ name: 'plan', md: 'なぜ' }, { name: 'pre-review', title: '事前レビュー', md: '# 重さ' }] }));
  assert.equal(same.unchanged, 1, 'detail() で足した内容を snapshot に含めれば変化なし');

  ingest.detail('src', 'x', 'plan', null);
  assert.deepEqual(rows()[0].details.map((d) => d.name), ['pre-review']);
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }));
  assert.deepEqual(rows()[0].details, []);
});

test('upsert / remove: 全件を持たない connector は 1 件ずつ足し引きする', () => {
  const { ingest, rows } = setup();
  ingest.sections('src', sections);
  ingest.upsert('src', [{ key: 'p1', section: 'a', title: '1' }]);
  ingest.upsert('src', [{ key: 'p2', section: 'a', title: '2' }]);
  ingest.upsert('src', [{ key: 'p1', section: 'a', title: '1 改' }]);
  assert.deepEqual(rows().map((i) => i.title), ['1 改', '2'], '他の item は消えず、順も保つ');
  assert.equal(ingest.remove('src', ['p1', 'unknown']).gone, 1);
  assert.deepEqual(rows().map((i) => i.title), ['2']);
});

test('hidden は一覧に出さず、理由ごとの件数だけ出す。all で出せる', () => {
  const { store, ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }, { key: 'b1', section: 'a', title: 'bot', hidden: 'bot_author' }, { key: 'b2', section: 'a', title: 'bot2', hidden: 'bot_author' }));
  assert.deepEqual(rows().map((i) => i.key), ['x']);
  assert.deepEqual({ ...buildBoard(store).sources[0].hidden }, { bot_author: 2 });
  assert.deepEqual(rows({ all: true }).map((i) => [i.key, i.hidden]), [['x', undefined], ['b1', 'bot_author'], ['b2', 'bot_author']]);
});

test('links は両方向に出る。相手がまだ居なければ出ないだけ', () => {
  const { ingest, rows } = setup();
  ingest.snapshot('agents', { sections, items: [{ key: 't1', section: 'a', title: 'agent', state: 'working', tone: 'info', links: [{ rel: 'works-on', source: 'prs', key: 'o/r#1' }] }] });
  assert.deepEqual(rows()[0].linked, []);
  ingest.snapshot('prs', { sections, items: [{ key: 'o/r#1', section: 'a', name: 'r#1', title: 'PR' }] });
  const [agent, pr] = rows().sort((x, y) => x.source.localeCompare(y.source));
  assert.deepEqual(agent.linked.map((l) => [l.dir, l.name]), [['out', 'r#1']]);
  assert.deepEqual(pr.linked.map((l) => [l.dir, l.title, l.state]), [['in', 'agent', 'working']]);
});

test('status: 失敗は source に残り、次の書き込みで消える。古い source は stale になる', () => {
  const { store, clock, ingest } = setup();
  ingest.snapshot('src', { sections, items: [], source: { title: 'Src', expect_every_sec: 60 } });
  ingest.status('src', { ok: false, error: 'gh が 502' });
  assert.deepEqual([store.source('src').ok, store.source('src').error], [false, 'gh が 502']);
  ingest.snapshot('src', snap());
  assert.deepEqual([store.source('src').ok, store.source('src').error], [true, null]);
  assert.equal(buildBoard(store, { now: clock.t }).sources[0].stale, false);
  assert.equal(buildBoard(store, { now: clock.t + 121_000 }).sources[0].stale, true);
});

test('掃除: 消えて 30 日たった item は捨てる。「見ない」にしたものは残す', () => {
  const { store, clock, ingest, rows } = setup();
  ingest.snapshot('src', snap({ key: 'x', section: 'a', title: 'X' }, { key: 'm', section: 'a', title: 'M' }));
  ingest.user(rows().find((i) => i.key === 'm').id, { status: 'muted' });
  ingest.snapshot('src', snap());
  clock.t += 31 * 86_400_000;
  assert.equal(store.purge(clock.t).items, 1);
  assert.deepEqual(store.items({ source: 'src', includeGone: true }).map((i) => i.key), ['m']);
});

test('検査: 危ない URL・長すぎる値・重複した key を断る。時刻は epoch ミリ秒にそろえる', () => {
  assert.throws(() => normalizeItem({ key: 'k', section: 'a', title: 'T', url: 'javascript:alert(1)' }), /javascript:/);
  assert.throws(() => normalizeItem({ key: 'k', section: 'a', title: 'x'.repeat(501) }), /too long/);
  assert.throws(() => normalizeItem({ key: 'k', section: 'a', title: 'T', actions: [{ id: 'go', label: 'Go', type: 'nodot' }] }), /source\.command/);
  assert.throws(() => normalizeItem({ key: 'k', section: 'a', title: 'T', tone: 'red' }), /tone must be one of/);
  assert.equal(normalizeItem({ key: 'k', section: 'a', title: 'T', at: '2026-12-14T05:00:00Z' }).at, Date.parse('2026-12-14T05:00:00Z'));
  const { ingest } = setup();
  assert.throws(() => ingest.snapshot('src', snap({ key: 'k', section: 'a', title: '1' }, { key: 'k', section: 'a', title: '2' })), /duplicate/);
  assert.throws(() => ingest.snapshot('Bad Name', snap()), /not a valid name/);
});
