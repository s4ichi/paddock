import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prFacts, round1, parseMuted } from '../.claude/skills/gh-triage/scripts/facts.mjs';
import { buildDigest } from '../.claude/skills/gh-triage/scripts/digest.mjs';
import { validate, seenByPaddock } from '../.claude/skills/gh-triage/scripts/plan.mjs';
import { cacheDir, startDir } from '../.claude/skills/gh-triage/scripts/lib.mjs';
import { toSnapshot, loadState } from '../connectors/gh-triage/index.mjs';
import { normalizeSnapshot } from '../sdk/index.mjs';
import { startPaddock, until } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fx = (f) => path.join(HERE, 'fixtures', 'gh-triage', f);
const bin = (f) => path.join(HERE, '..', '.claude', 'skills', 'gh-triage', 'scripts', f);
const json = (f) => JSON.parse(readFileSync(f, 'utf8'));

// fixture の置き場（mute.txt と事前レビュー 2 件）を一時フォルダに写す。コマンドはここに書く
function tempCache(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-ght-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(fx('cache'), dir, { recursive: true });
  return dir;
}
// コマンドを実行する。PADDOCK_ で始まる環境変数は、テストが extra で渡したものだけにする
function run(file, args, cache, input, extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PADDOCK_')));
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [bin(file), ...args], { env: { ...base, GH_TRIAGE_CACHE: cache, ...extra } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}
// 記録（expected.json）に無いフィールドを除く
const stripAdded = (out) => ({ ...out, items: out.items.map(({ updated_at: _u, requested_at: _r, ...i }) => i) });
const collect = async (cache, ...args) => run('collect.mjs', ['--from-raw', fx('raw.json'), ...args], cache);

test('collect: 同じ GitHub の応答に、記録してある出力と同じ事実を返す', async (t) => {
  const cache = tempCache(t);
  const r = await collect(cache, '--all');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  const out = JSON.parse(r.stdout.replaceAll(cache, '<cache>'));
  const expected = json(fx('expected.json')); // 記録してある出力（意図して変えるときは作り直し、skill の README に違いを書く）
  assert.deepEqual(stripAdded(out), { ...expected, saved: true });

  // 保存した last.json は、connector が読む形
  const last = json(path.join(cache, 'state', 'last.json'));
  assert.deepEqual(Object.keys(last), ['generated_at', 'scope', 'summary', 'items']);
  assert.equal(last.generated_at, '2026-12-14T09:00:00+00:00', '判断（plan.json の based_on）と突き合わせる形');
  assert.deepEqual(last.scope, { org: null, kinds: ['involved', 'own_pr', 'review_request'] });
  const api101 = last.items.find((i) => i.key === 'acme/api#101');
  assert.deepEqual([api101.updated_at, api101.requested_at], ['2026-12-14T04:12:00+00:00', '2026-12-12T09:00:00+00:00']);
});

test('collect: --kind で絞った実行と --no-save は保存しない。quiet な PR は要点だけ出す', async (t) => {
  const cache = tempCache(t);
  const narrowed = JSON.parse((await collect(cache, '--kind', 'own_pr')).stdout);
  assert.deepEqual([narrowed.saved, narrowed.counts], [false, { own_pr: 5 }]);
  const dry = JSON.parse((await collect(cache, '--no-save')).stdout);
  assert.equal(dry.saved, false);
  assert.throws(() => readFileSync(path.join(cache, 'state', 'last.json')), /ENOENT/);
  const muted = dry.items.find((i) => i.key === 'acme/infra#300');
  assert.deepEqual([muted.quiet, 'size' in muted, 'title' in muted], [['muted'], false, true]);
  assert.match((await collect(cache, '--kind', 'mine')).stderr, /--kind は review_request/);
  assert.match((await collect(cache, '--nope')).stderr, /知らない引数: --nope/);
});

test('事実: 言及の見分け方と、丸め・mute.txt の読み方', () => {
  const raw = json(fx('raw.json'));
  const base = raw.details['PR_acme_docs_13']; // 自分の最後のコメントの後に動きが無い PR
  const withComment = (body) => ({ ...base, comments: { nodes: [...base.comments.nodes, { author: { login: 'kei', __typename: 'User' }, createdAt: '2026-12-14T08:00:00Z', body, url: null }] } });
  const facts = (body) => prFacts(withComment(body), 'involved', 'mika', ['sre'], Date.parse(raw.now), undefined, ['acme/sre']);
  assert.deepEqual([facts('@mikaさん、お願いします').pinged, facts('@mika-bot が落ちています').pinged, facts('@mikan').pinged, facts('cc @MIKA.').pinged], [true, false, false, true]);
  assert.deepEqual([facts('cc @acme/sre').team_mentioned, facts('cc @sre').team_mentioned, facts('cc @acme/web').team_mentioned], [true, true, false]);

  assert.deepEqual([0.25, 0.75, 0.15, 0.05, 2.5, 1.25, 12.34].map(round1), [0.2, 0.8, 0.1, 0.1, 2.5, 1.2, 12.3], 'ちょうど半分は偶数へ');
  assert.deepEqual([...parseMuted('# c\nacme/a#1  # 理由\nhttps://github.com/acme/b/pull/22/files\nacme/c\n\n')], ['acme/a#1', 'acme/b#22']);
});

test('plan: 検査に通らなければ保存しない。通れば based_on を付けて保存する', async (t) => {
  const cache = tempCache(t);
  assert.match((await run('plan.mjs', ['save', '--file', '-'], cache, '{"items":[]}')).stderr, /last\.json が無い。先に collect\.mjs を/);
  await collect(cache);
  const snap = json(path.join(cache, 'state', 'last.json'));
  const active = snap.items.filter((i) => !i.quiet.length);
  const entry = (i, n) => ({ key: i.key, urgency: n < 2 ? 'now' : 'later', why: `理由 ${n}`, ...(i.kind === 'own_pr' ? { label: '返信' } : {}), ...(i.kind !== 'review_request' ? { next: '確認する' } : {}) });
  const good = { first: 'ボード全体への文は捨てる', items: active.map(entry) };

  const bad = { items: [...good.items.slice(1), { key: 'acme/infra#300', urgency: 'soon', why: '' }, { key: 'nobody/none#1', urgency: 'now', why: 'x' }] };
  assert.deepEqual(validate(bad, snap), [
    `items[${active.length - 1}] acme/infra#300: quiet（muted）。quiet なものは入れない`,
    `items[${active.length - 1}] acme/infra#300: urgency は now / today / later`,
    `items[${active.length - 1}] acme/infra#300: why が空`,
    `items[${active.length}] nobody/none#1: スナップショットに無い key`,
    `active なのに items に無い: ${active[0].key}`,
  ]);
  const own = { items: good.items.map((e) => (e.label ? { key: e.key, urgency: 'now', why: 'w' } : { ...e, urgency: 'now' })) };
  assert.ok(validate(own, snap).some((e) => /自分の PR には label/.test(e)) && validate(own, snap).some((e) => /now が \d+ 件（最大 3）/.test(e)));
  const refused = await run('plan.mjs', ['save', '--file', '-'], cache, JSON.stringify(bad));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^保存しなかった:\n- items/);

  const saved = await run('plan.mjs', ['save', '--file', '-'], cache, JSON.stringify(good));
  assert.equal(saved.code, 0, saved.stderr);
  const plan = json(path.join(cache, 'state', 'plan.json'));
  assert.deepEqual(Object.keys(plan), ['based_on', 'written_at', 'items']);
  assert.equal(plan.based_on, snap.generated_at);
  assert.deepEqual(plan.items[0], good.items[0]);
  assert.equal(JSON.parse((await run('plan.mjs', ['show'], cache)).stdout).matches_snapshot, true);
});

test('pre-review: キャッシュの一覧と、古いものの片付け（GitHub には聞かない範囲）', async (t) => {
  const cache = tempCache(t);
  const list = (await run('pre-review.mjs', ['list'], cache)).stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(list.map((r) => [r.pr, r.head_sha, r.versions]), [['acme/api#101', 'aaaaaaa', 1], ['acme/api#102', '0123456', 1]]);
  const pruned = JSON.parse((await run('pre-review.mjs', ['prune', '--no-remote', '--days', '100000'], cache)).stdout);
  assert.deepEqual(pruned, { removed: [] });
  assert.match((await run('pre-review.mjs', ['status', 'not a pr'], cache)).stderr, /PR の指定が読めない/);
});

test('digest: 同じ PR に、記録してある出力と同じ要約を返す', () => {
  const input = json(fx('digest-input.json'));
  const expected = json(fx('digest-expected.json')); // [--max-diff-lines 500, 70]
  assert.deepEqual(buildDigest({ ...input, maxDiffLines: 500 }), expected[0]);
  assert.deepEqual(buildDigest({ ...input, maxDiffLines: 70 }), expected[1]);
  assert.deepEqual([expected[0].weight, expected[0].ci_failing_checks, expected[0].diff_skipped_generated], ['medium', ['lint', 'atlantis/plan'], ['go.sum']]);
});

test('行にする: 判断があればその順と札、無ければ事実から。隠すもの・戻る条件・操作', async (t) => {
  const cache = tempCache(t);
  await collect(cache);
  const { last, preReviews } = await loadState(cache);
  const keysOf = (snap, section) => snap.items.filter((i) => i.section === section && !i.hidden).map((i) => i.key);

  // 判断が無いとき: 事実からの順と札
  const bare = normalizeSnapshot(toSnapshot(last, null, { preReviews }));
  assert.match(bare.source.note, /判断がまだ無い/);
  assert.deepEqual(keysOf(bare, 'review').slice(0, 4), ['acme/api#101', 'acme/api#95', 'acme/web#30', 'acme/api#90'], '直接の依頼が先（2 日前 → 6 日前 → 7 日前 → 40 日前）、チーム経由はその後');
  assert.deepEqual(keysOf(bare, 'own'), ['acme/api#202', 'acme/web#41', 'acme/api#201', 'acme/api#203', 'acme/web#40'], '返信 → 修正 → マージ → レビュー待ち → その他');
  const row = (snap, key) => snap.items.find((i) => i.key === key);
  assert.deepEqual([row(bare, 'acme/api#101').tags, row(bare, 'acme/api#101').summary], [[{ text: '直接' }], 'alice · 直接依頼']);
  assert.deepEqual([row(bare, 'acme/api#202').tags, row(bare, 'acme/api#202').summary], [[{ text: '返信' }], '返信待ちスレッド 1']);
  assert.deepEqual(bare.items.filter((i) => i.hidden).map((i) => [i.key, i.hidden]).sort(), [['acme/infra#300', 'muted'], ['acme/noisy#55', 'unsubscribed'], ['acme/old#3', 'stale']]);

  // 判断があるとき: その順、急ぎ度とラベルの札、「なぜ → 次の一手」
  const plan = { based_on: last.generated_at, items: [
    { key: 'acme/api#102', urgency: 'now', why: 'bob が名指しで再レビュー待ち' },
    { key: 'acme/api#101', urgency: 'today', why: '5 分で済む' },
    { key: 'acme/api#201', urgency: 'now', label: 'マージ', why: 'approve 済み', next: 'マージする' },
  ] };
  const snap = normalizeSnapshot(toSnapshot(last, plan, { preReviews, config: { review: { template: 'reviewer', cwd: '/src/{repo}' }, expectEverySec: 3600 } }));
  assert.deepEqual([snap.source.note, snap.source.expect_every_sec], [null, 3600]);
  assert.deepEqual(keysOf(snap, 'review').slice(0, 3), ['acme/api#102', 'acme/api#101', 'acme/api#95'], '判断の順、判断の無いものはその後ろ（事実からの順）');
  assert.equal(keysOf(snap, 'own')[0], 'acme/api#201');
  const r102 = row(snap, 'acme/api#102');
  assert.deepEqual([r102.name, r102.title, r102.url, r102.tags, r102.summary], ['api#102', 'role を足す', 'https://github.com/acme/api/pull/102', [{ text: '今すぐ', tone: 'bad' }], 'bob が名指しで再レビュー待ち']);
  assert.deepEqual(r102.badges, [{ text: 'CI ok', tone: 'ok' }, { text: 'heavy' }, { text: '事前レビュー（古い）', tone: 'warn' }]);
  assert.equal(r102.at, Date.parse('2026-12-13T21:00:00Z'));
  assert.equal(r102.revision, `${'b'.repeat(40)}||${last.items.find((i) => i.key === 'acme/api#102').last_thread_comment_at}|`, 'push・コメント・レビューの結論が変わると「済み」から戻る');
  assert.deepEqual(r102.details.map((d) => [d.name, d.title]), [['plan', '判断'], ['pre-review', '事前レビュー（古い）'], ['status', '状況']]);
  assert.match(r102.details[1].md, /^\*\*この事前レビューは古い\*\*（commit 0123456 のもの/);
  assert.match(r102.details[2].md, /\*\*返信待ち\*\* src\/app\.go bob: @mika 直しました。見てもらえますか \[開く\]\(https:\/\/github\.com\//);
  assert.deepEqual(r102.actions, [{ id: 'review', label: 'レビューを始める', type: 'herdr.launch', params: { template: 'reviewer', cwd: '/src/api' }, confirm: true,
    fields: [{ name: 'task', label: 'prompt', value: '/code-review https://github.com/acme/api/pull/102', multiline: true, required: true }] }]);
  assert.deepEqual([row(snap, 'acme/api#201').tags, row(snap, 'acme/api#201').summary, row(snap, 'acme/api#201').actions],
    [[{ text: '今すぐ', tone: 'bad' }, { text: 'マージ' }], 'approve 済み → マージする', undefined]);
  assert.deepEqual(row(snap, 'acme/web#7').badges, [{ text: 'CI failed', tone: 'bad' }, { text: 'approved', tone: 'ok' }, { text: 'light' }]);
  assert.deepEqual(row(snap, 'acme/web#20').badges.slice(0, 2), [{ text: 'bot', tone: 'dim' }, { text: '置き換え済み', tone: 'dim' }]);

  // 収集し直した後の古い判断
  assert.match(toSnapshot(last, { ...plan, based_on: '2026-12-13T09:00:00+00:00' }).source.note, /1 つ前の収集に対するもの/);
  // updated_at の無い last.json でも、経過時間は出せる
  const old = { ...last, items: last.items.map(({ updated_at: _u, requested_at: _r, ...i }) => i) };
  assert.equal(row(normalizeSnapshot(toSnapshot(old, null)), 'acme/api#102').at, Date.parse('2026-12-13T21:00:00Z'));
});

test('Paddock の中で動かす: 置き場を読んで入れ、判断や事前レビューが書かれたら追いかける', async (t) => {
  const cache = tempCache(t);
  const p = await startPaddock(t, { connectors: { 'gh-triage': { cache, intervalSec: 0.05 } } });
  const src = async () => (await p.board()).sources.find((s) => s.id === 'gh-triage');
  await until(async () => /last\.json が無い（gh-triage の収集をまだ実行していないか/.test((await src())?.error ?? ''));

  await collect(cache); // コンテナの中で収集が走った、という想定（Paddock には何も送っていない）
  const b = await until(async () => { const x = await p.board(); return x.groups.some((g) => g.title === 'Pull requests') && x; });
  const g = b.groups.find((x) => x.title === 'Pull requests');
  assert.deepEqual(g.sections.map((s) => [s.title, s.items.length]), [['レビュー依頼', 8], ['自分の PR', 5], ['メンション', 2]]);
  assert.deepEqual({ ...(await src()).hidden }, { muted: 1, unsubscribed: 1, stale: 1 });
  assert.match((await src()).note, /判断がまだ無い/);
  const rev = b.rev;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await p.board()).rev, rev, '置き場が変わらなければ何も書かない');

  // 判断が保存された
  const snap = json(path.join(cache, 'state', 'last.json'));
  const items = snap.items.filter((i) => !i.quiet.length).reverse().map((i, n) => ({ key: i.key, urgency: n ? 'later' : 'now', why: `理由 ${i.key}`, ...(i.kind === 'own_pr' ? { label: '修正' } : {}), ...(i.kind !== 'review_request' ? { next: '直す' } : {}) }));
  assert.equal((await run('plan.mjs', ['save', '--file', '-'], cache, JSON.stringify({ items }))).code, 0);
  const first = await until(async () => { const r = (await p.rows()).find((x) => x.key === items.find((e) => e.key.startsWith('acme/api#') && !e.label).key); return r?.summary?.startsWith('理由') && r; });
  assert.equal((await src()).note, null);
  assert.deepEqual((await p.ui('GET', `/api/v1/items/${first.id}`)).json.details.map((d) => d.name).includes('plan'), true);

  // 事前レビューが後から書かれた（収集のときは無かった PR）
  const dir = path.join(cache, 'pre-review', 'acme', 'web', '30');
  cpSync(path.join(cache, 'pre-review', 'acme', 'api', '101'), dir, { recursive: true });
  const sha = snap.items.find((i) => i.key === 'acme/web#30').head_sha;
  writeFileSync(path.join(dir, sha + '.md'), '重さ: light\n');
  writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ head_sha: sha, reviewed_at: '2026-12-14T09:10:00+00:00', history: [sha] }));
  const web30 = await until(async () => { const r = (await p.rows()).find((x) => x.key === 'acme/web#30'); return r.details.some((d) => d.name === 'pre-review') && r; });
  assert.deepEqual(web30.badges.at(-1), { text: '事前レビュー' });
});

test('控えを書けない置き場でも、行は出る', async (t) => {
  const cache = tempCache(t);
  await collect(cache);
  mkdirSync(path.join(cache, 'state', 'paddock.json.tmp')); // 控えを書く先をふさぐ
  const logs = [];
  const p = await startPaddock(t, { connectors: { 'gh-triage': { cache, intervalSec: 0.05 } }, log: (...a) => logs.push(a.join(' ')) });
  await until(async () => (await p.rows()).length === 15);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await p.board()).sources.find((s) => s.id === 'gh-triage').error ?? null, null, '画面には失敗と出さない');
  assert.equal(logs.filter((l) => l.includes('state/paddock.json を書けない')).length, 1, '同じ理由は 1 回だけ言う');
});

test('置き場だけでつながる: スクリプトは Paddock に何も送らず（以前の行き先の環境変数が残っていても）、Paddock の「見ない」と読んだ控えは置き場を通って戻る', async (t) => {
  const cache = tempCache(t);
  const receipt = () => { try { return json(path.join(cache, 'state', 'paddock.json')); } catch { return null; } };
  const savePlan = (env) => {
    const items = json(path.join(cache, 'state', 'last.json')).items.filter((i) => !i.quiet.length)
      .map((i) => ({ key: i.key, urgency: 'later', why: '後で', ...(i.kind === 'own_pr' ? { label: 'マージ' } : {}), ...(i.kind !== 'review_request' ? { next: '見る' } : {}) }));
    return run('plan.mjs', ['save', '--file', '-'], cache, JSON.stringify({ items }), env);
  };

  // 以前、スクリプトが自分で Paddock に入れるのに使っていた環境変数。残っていても、どこにも送らない（URL の先で、来た要求を数える）
  let hits = 0;
  const trap = http.createServer((req, res) => { hits++; res.end('{}'); });
  await new Promise((resolve) => trap.listen(0, '127.0.0.1', resolve));
  t.after(() => trap.close());
  const stale = { PADDOCK_URL: `http://127.0.0.1:${trap.address().port}`, PADDOCK_TOKEN: 'a'.repeat(64), PADDOCK_SOCKET: path.join(cache, 'none.sock'), PADDOCK_HOME: cache };

  // この置き場を読む Paddock がまだ無い
  const first = await run('collect.mjs', ['--from-raw', fx('raw.json')], cache, '', stale);
  assert.deepEqual([first.code, first.stderr], [0, '']);
  const unread = await savePlan(stale);
  assert.equal(unread.code, 0, '読まれていなくても保存は成功');
  assert.equal(unread.stderr, `Paddock はこの収集をまだ読んでいない（この置き場を読んだ跡が無い）。Paddock が動いているか、Paddock の設定の connectors.gh-triage.cache がこの置き場（${cache}。Paddock の側から見たパスで書く）を指しているかを見る\n`);
  assert.equal(receipt(), null);
  assert.equal(hits, 0, '収集も、判断の保存も、何も送っていない');

  // この置き場を読む Paddock。読んだ収集を控えに書く
  const p = await startPaddock(t, { connectors: { 'gh-triage': { cache, intervalSec: 0.05 } } });
  await until(() => receipt()?.generated_at === '2026-12-14T09:00:00+00:00');
  assert.deepEqual([receipt().muted, Object.keys(receipt())], [[], ['read_at', 'generated_at', 'muted']]);
  assert.equal((await savePlan()).stderr, 'Paddock はこの収集を読んでいる\n');
  await until(async () => (await p.rows()).length === 15 && (await p.rows()).every((r) => r.tags[0].text === '余裕があれば'));
  assert.ok(seenByPaddock(receipt(), '2026-12-14T10:00:00+00:00', '/c').startsWith('Paddock はこの収集をまだ読んでいない（最後に読んだのは 2026-12-14T09:00:00+00:00 の収集）。'), '収集し直した直後');

  // 画面で「見ない」にした PR は控えに載り、次の収集で quiet になる。戻せば外れる
  const target = (await p.rows()).find((r) => r.key === 'acme/api#95');
  const readAt = receipt().read_at;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(receipt().read_at, readAt, '中身が変わらなければ控えを書き直さない');
  await p.ui('POST', `/api/v1/items/${target.id}/user`, { status: 'muted' });
  await until(() => receipt()?.muted.includes('acme/api#95'));
  const again = JSON.parse((await collect(cache, '--all')).stdout);
  assert.deepEqual(again.items.find((i) => i.key === 'acme/api#95').quiet, ['muted']);
  assert.deepEqual(again.summary.muted, ['acme/api#95', 'acme/infra#300'], 'mute.txt の分と合わせる');
  await until(async () => (await p.ui('GET', `/api/v1/items/${target.id}`)).json.hidden === 'muted');
  assert.deepEqual({ ...(await p.board()).sources.find((x) => x.id === 'gh-triage').hidden }, { muted: 2, unsubscribed: 1, stale: 1 });
  await p.ui('POST', `/api/v1/items/${target.id}/user`, { status: 'open' });
  await until(() => receipt()?.muted.length === 0);
  assert.deepEqual(JSON.parse((await collect(cache, '--all')).stdout).summary.muted, ['acme/infra#300']);
});

test('置き場の既定: Claude Code の中では起動した場所の .cache/gh-triage、外では ~/.cache/gh-triage。GH_TRIAGE_CACHE があればそこ', async (t) => {
  const at = (dir) => path.join(dir, '.cache', 'gh-triage');
  assert.equal(cacheDir({ GH_TRIAGE_CACHE: '/x/y', CLAUDECODE: '1' }, '/work'), '/x/y');
  assert.equal(cacheDir({}, '/work'), at(os.homedir()), 'Claude Code の外');
  assert.equal(cacheDir({ CLAUDECODE: '1' }, '/work'), at('/work'), '本体の pid が分からなければ、実行した場所');
  assert.equal(cacheDir({ CLAUDECODE: '1', CLAUDE_PID: '../../etc' }, '/work'), at('/work'), 'pid でないものは読みに行かない');
  assert.equal(cacheDir({ CLAUDECODE: '1', CLAUDE_PID: '999999999' }, '/work'), at('/work'), 'いないプロセス');
  assert.equal(startDir({ CLAUDE_PID: String(process.pid) }, '/work'), null, 'Claude Code の外では、起動した場所は無い');
  // 本体のプロセスの作業ディレクトリを読めるとき（Linux）は、実行した場所（cd で動く）ではなく、そちら
  if (existsSync(`/proc/${process.pid}/cwd`)) {
    assert.equal(startDir({ CLAUDECODE: '1', CLAUDE_PID: String(process.pid) }, '/work'), process.cwd());
  }

  // コマンドも同じ決め方で書く（本体の pid を渡さないので、実行した場所になる）
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-ght-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PADDOCK_') && k !== 'GH_TRIAGE_CACHE' && k !== 'CLAUDE_PID'));
  const r = await new Promise((resolve) => execFile(process.execPath, [bin('collect.mjs'), '--from-raw', fx('raw.json')], { cwd: dir, env: { ...env, CLAUDECODE: '1' } },
    (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(json(path.join(at(dir), 'state', 'last.json')).generated_at, JSON.parse(r.stdout).generated_at);
});
