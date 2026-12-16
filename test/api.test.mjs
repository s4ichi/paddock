import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startConnector, ValidationError } from '../sdk/index.mjs';
import * as sdk from '../sdk/index.mjs';
import { NotFound } from '../src/ingest.mjs';
import { loadConfig } from '../src/config.mjs';
import { createPaddock } from '../src/server.mjs';
import { startPaddock, sections, until } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const item = (key, extra = {}) => ({ key, section: 'a', title: key, ...extra });
const CLOSED = /^外から item を書く口は閉じた/;

test('HTTP の相手は画面だけ: 別の Host・独自ヘッダーの無い POST は受けない。画面は読める・ユーザーの状態を変えられる', async (t) => {
  const p = await startPaddock(t);
  await p.client('src').snapshot({ sections, items: [item('x', { actions: [{ id: 'go', label: 'Go', type: 'src.go' }] })] });
  const [x] = await p.rows();
  const st = async (r) => (await r).status;

  // 画面でない要求
  assert.equal(await st(p.req('GET', '/api/v1/board', { headers: { host: 'evil.example' } })), 403, '別の Host 名で来たら読ませない');
  assert.equal(await st(p.req('GET', '/', { headers: { host: 'other.example:7502' } })), 403);
  assert.equal(await st(p.req('POST', `/api/v1/items/${x.id}/user`, { body: { status: 'done' } })), 403, '独自ヘッダーの無い POST は受けない');
  assert.equal(await st(p.req('POST', `/api/v1/items/${x.id}/user`, { headers: { 'x-paddock': '1', origin: 'http://evil.example' }, body: { status: 'done' } })), 403);
  assert.equal(await st(p.req('POST', `/api/v1/items/${x.id}/actions/go`, { body: {} })), 403);
  assert.equal(await st(p.req('POST', '/api/v1/open', { body: { url: 'https://github.com/a/b' } })), 403);
  assert.deepEqual((await p.rows()).map((r) => r.key), ['x'], '何も変わっていない');
  assert.deepEqual(p.opened, []);

  // 画面: 読める・ユーザーの状態を変えられる
  assert.equal(await st(p.ui('GET', '/')), 200);
  assert.equal(await st(p.ui('POST', `/api/v1/items/${x.id}/user`, { status: 'done' })), 200);
  assert.deepEqual(await p.rows(), []);
});

test('外から item を書く口は無い: 以前の token つきの HTTP は断る。画面からも書けない。source を読む口も無い', async (t) => {
  const p = await startPaddock(t);
  await p.client('src').snapshot({ source: { title: 'Src' }, sections, items: [item('x')] });
  const S = '/api/v1/sources/src';
  // 以前の送り手（SDK の connect()、paddock push、gh-triage skill）が送っていた要求。token は、以前の Paddock が作っていた形（16 進 64 文字）
  const token = { authorization: 'Bearer ' + 'a'.repeat(64) };
  const writes = [
    ['PUT', S, { title: 'T' }],
    ['PUT', S + '/snapshot', { sections, items: [] }],
    ['PUT', S + '/sections', sections],
    ['POST', S + '/items', [item('y')]],
    ['PATCH', S + '/item?key=x', { title: 'T' }],
    ['POST', S + '/remove', { keys: ['x'] }],
    ['PUT', S + '/detail?key=x&name=d', { title: 'D', md: 'm' }],
    ['DELETE', S + '/detail?key=x&name=d', undefined],
    ['POST', S + '/status', { ok: false, error: 'e' }],
    ['POST', S + '/commands/1/result', { ok: true }],
  ];
  for (const [method, pathname, body] of writes) {
    const viaToken = await p.req(method, pathname, { headers: token, body });
    assert.deepEqual([viaToken.status, CLOSED.test(viaToken.json.error)], [403, true], `token: ${method} ${pathname}`);
    const anywhere = await p.req(method, pathname, { headers: { ...token, host: 'other.example:7502' }, body });
    assert.deepEqual([anywhere.status, CLOSED.test(anywhere.json.error)], [403, true], 'Host が何でも同じ');
    assert.equal((await p.req(method, pathname, { body })).status, 403, `何も付けない: ${method} ${pathname}`);
    const viaUi = await p.ui(method, pathname, body);
    assert.deepEqual([viaUi.status, CLOSED.test(viaUi.json.error)], [403, true], `画面: ${method} ${pathname}`);
  }
  // 以前は token で読めたもの
  assert.equal((await p.req('GET', '/api/v1/board', { headers: { ...token, host: 'other.example:7502' } })).status, 403, 'token があっても、画面の Host でなければ読めない');
  for (const pathname of [S + '/items', S + '/items?user_status=muted', S + '/commands']) {
    const r = await p.req('GET', pathname, { headers: token });
    assert.deepEqual([r.status, CLOSED.test(r.json.error)], [403, true], `GET ${pathname}`);
  }

  const b = await p.board();
  assert.deepEqual([b.groups[0].title, (await p.rows()).map((r) => [r.key, r.title])], ['Src', [['x', 'x']]], '何も変わっていない');
  assert.equal(b.sources.find((s) => s.id === 'src').ok, true);
});

test('外から書く口は無い: socket で待ち受けない・token を作らない。SDK と CLI にも、外から書く入口は無い', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-closed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const sock = path.join(dir, 'w.sock');
  // 以前の設定が残っている設定ファイル
  writeFileSync(file, JSON.stringify({ socket: sock, tokenFile: path.join(dir, 'token'), host: '127.0.0.1' }));
  const config = loadConfig({ data: path.join(dir, 'data'), port: 0, env: { PADDOCK_CONFIG: file } });
  assert.deepEqual([config.retired, 'socket' in config, 'tokenFile' in config], [['socket', 'tokenFile'], false, false], '読まない。残っていることだけ分かる');
  const paddock = await createPaddock(config, { log: () => {} });
  await paddock.listen();
  t.after(() => paddock.close());
  assert.deepEqual([existsSync(sock), existsSync(path.join(dir, 'token')), 'token' in paddock], [false, false, false]);
  assert.deepEqual(readdirSync(path.join(dir, 'data')).filter((f) => !/^paddock\.db/.test(f) && f !== 'backup'), [], 'データのフォルダにあるのは DB とバックアップだけ');
  assert.deepEqual(loadConfig({ data: dir, env: { PADDOCK_CONFIG: path.join(dir, 'none.json') } }).retired, []);

  assert.deepEqual(['connect', 'ping', 'PaddockError'].filter((name) => name in sdk), [], 'SDK に、外からつなぐ入口は無い');

  const cli = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, 'bin', 'paddock.mjs'), ...args], { timeout: 10_000, env: { ...process.env, PADDOCK_CONFIG: file, PADDOCK_DATA: path.join(dir, 'cli') } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
  for (const args of [['push', 'src', file], ['ping'], ['token'], ['connector', 'run', path.join(ROOT, 'connectors/demo/index.mjs'), '--once']]) {
    const r = await cli(...args);
    assert.deepEqual([r.code, r.stdout, r.stderr.startsWith(`paddock: ${args[0]} は無くなった（外から item を書く口は閉じた`)], [2, '', true], args.join(' '));
  }
  const withSocket = await cli('serve', '--port', '0', '--socket', sock);
  assert.deepEqual([withSocket.code, withSocket.stderr.startsWith("Unknown option '--socket'"), withSocket.stderr.trim().split('\n').length, existsSync(sock)], [1, true, 1, false], '--socket は受け取らない（起動しない。理由を 1 行で言う）');
  assert.equal(existsSync(path.join(dir, 'cli')), false, '起動していないので、何も作っていない');
});

test('設定: 待ち受けるアドレス（host）は引数が設定ファイルより先', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-conf-'));
  try {
    const file = path.join(dir, 'config.json');
    const env = { PADDOCK_CONFIG: file };
    assert.equal(loadConfig({ data: dir, env }).host, '127.0.0.1', '既定はこのマシンの中だけ');
    writeFileSync(file, JSON.stringify({ host: '192.0.2.10' }));
    assert.equal(loadConfig({ data: dir, env }).host, '192.0.2.10');
    assert.equal(loadConfig({ data: dir, env, host: '0.0.0.0' }).host, '0.0.0.0');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ctx.paddock: 形の間違いは ValidationError、無い item は NotFound で reject になる。何も入らない', async (t) => {
  const p = await startPaddock(t);
  const c = p.client('src');
  await assert.rejects(c.snapshot({ sections, items: [{ key: 'x', section: 'a' }] }), ValidationError);
  await assert.rejects(c.snapshot({ items: [item('x')] }), (e) => e instanceof ValidationError && /section a/.test(e.message));
  await assert.rejects(c.patch('nope', { title: 'T' }), NotFound);
  assert.deepEqual(await p.rows(), []);
});

test('ctx.paddock の全メソッドが通る。ユーザーが付けた状態は items() で読める', async (t) => {
  const p = await startPaddock(t);
  const c = p.client('gh-triage');
  await c.describe({ title: 'Pull requests', expect_every_sec: 3600 });
  await c.sections([{ id: 'a', title: 'レビュー依頼', headline: true }]);
  await c.upsert([item('acme/api#1011', { name: 'api#1011', url: 'https://github.com/acme/api/pull/1011' }), item('o/r#2')]);
  await c.patch('acme/api#1011', { tags: ['今すぐ'] });
  await c.detail('acme/api#1011', 'pre-review', { title: '事前レビュー', md: '重さ: medium' });
  await c.remove(['o/r#2']);
  await c.status({ ok: true });

  const b = await p.board();
  assert.equal(b.groups[0].title, 'Pull requests');
  const [row] = b.groups[0].sections[0].items;
  assert.deepEqual([row.name, row.tags, row.details], ['api#1011', [{ text: '今すぐ' }], [{ name: 'pre-review', title: '事前レビュー' }]]);
  assert.equal((await p.ui('GET', `/api/v1/items/${row.id}`)).json.details[0].md, '重さ: medium');

  await p.ui('POST', `/api/v1/items/${row.id}/user`, { status: 'muted' });
  assert.deepEqual((await c.items({ user_status: 'muted' })).map((i) => i.key), ['acme/api#1011']);
  await c.detail('acme/api#1011', 'pre-review', null);
  assert.deepEqual((await p.ui('GET', `/api/v1/items/${row.id}`)).json.details, []);
  assert.deepEqual(Object.keys(c).sort(), ['describe', 'detail', 'items', 'patch', 'remove', 'sections', 'snapshot', 'source', 'status', 'upsert'], '書く先は自分の source だけ。操作の受け渡しは持たない');
});

test('board: rev と boot が同じなら 304。変われば取り直せる', async (t) => {
  const p = await startPaddock(t);
  await p.client('src').snapshot({ sections, items: [item('x')] });
  const b = await p.board();
  assert.equal((await p.ui('GET', `/api/v1/board?rev=${b.rev}&boot=${b.boot}`)).status, 304);
  assert.equal((await p.ui('GET', `/api/v1/board?rev=${b.rev}&boot=1`)).status, 200, 'Paddock が作り直されたら取り直す');
  await p.client('src').patch('x', { summary: '変わった' });
  assert.equal((await p.ui('GET', `/api/v1/board?rev=${b.rev}&boot=${b.boot}`)).json.groups[0].sections[0].items[0].summary, '変わった');
});

test('操作: connector の実行関数はその場で走る。確認が要るものは確認してから。入力値は宣言した欄だけ通る', async (t) => {
  const p = await startPaddock(t);
  const calls = [];
  p.paddock.commands.register('src.echo', async (params, meta) => { calls.push([params, meta.item?.key]); return { said: params.message }; });
  p.paddock.commands.register('src.danger', async (params) => { calls.push([params]); }, { confirm: true });
  p.paddock.commands.register('src.fail', async () => { throw new Error('だめ'); });
  await p.client('src').snapshot({
    sections,
    source: { actions: [{ id: 'new', label: '新規', type: 'src.danger', fields: [{ name: 'task', label: 'prompt', required: true }] }] },
    items: [item('x', { actions: [
      { id: 'echo', label: 'Echo', type: 'src.echo', params: { message: 'hi' }, fields: [{ name: 'extra', label: 'Extra' }] },
      { id: 'danger', label: 'Danger', type: 'src.danger', params: { template: 'reviewer' } },
      { id: 'fail', label: 'Fail', type: 'src.fail' },
    ] })],
  });
  const [x] = await p.rows();
  const act = (id, body) => p.ui('POST', `/api/v1/items/${x.id}/actions/${id}`, body);

  const echo = (await act('echo', { values: { extra: 'e', message: '書き換えようとする', evil: 1 } })).json;
  assert.deepEqual([echo.status, echo.result], ['done', { said: 'hi' }]);
  assert.deepEqual(calls.pop(), [{ message: 'hi', extra: 'e' }, 'x'], '宣言していない値は params に入らない');

  const need = await act('danger', {});
  assert.equal(need.status, 409);
  assert.deepEqual(need.json.need_confirm, { label: 'Danger', type: 'src.danger', params: { template: 'reviewer' } });
  assert.equal(calls.length, 0, '確認の前には走らない');
  assert.equal((await act('danger', { confirmed: true })).json.status, 'done');
  assert.equal(calls.length, 1);

  const failed = (await act('fail', {})).json;
  assert.deepEqual([failed.status, failed.error], ['failed', 'だめ']);
  assert.equal((await act('nope', {})).status, 404);

  assert.equal((await p.ui('POST', '/api/v1/sources/src/actions/new', { values: {}, confirmed: true })).status, 400, '必須の入力が無い');
  const made = (await p.ui('POST', '/api/v1/sources/src/actions/new', { values: { task: 'レビューして' }, confirmed: true })).json;
  assert.equal(made.status, 'done');
  assert.deepEqual(calls.pop(), [{ task: 'レビューして' }]);
});

test('操作: 実行する connector がこの Paddock で動いていなければ、待たせずに失敗にする（確認も求めない）', async (t) => {
  const p = await startPaddock(t);
  await p.client('ext').snapshot({ sections, items: [item('x', { actions: [{ id: 'mark', label: '完了にする', type: 'ext.set_marker', params: { marker: 'DONE' }, confirm: true }] })] });
  const [x] = await p.rows();
  const r = await p.ui('POST', `/api/v1/items/${x.id}/actions/mark`, {});
  assert.deepEqual([r.status, r.json.status, r.json.finished_at != null], [200, 'failed', true], '外の誰かが取りに来るのを待つ状態（pending）は無い');
  assert.equal(r.json.error, 'ext.set_marker を実行する connector（ext）が、この Paddock で動いていない（設定の connectors に ext があるか、起動に失敗していないかを見る）');
});

test('開く: 許した行き先だけをブラウザに渡す', async (t) => {
  const p = await startPaddock(t);
  await p.client('src').snapshot({ sections, items: [item('x', { url: 'https://github.com/o/r/pull/1' }), item('y', { url: 'https://example.com/' })] });
  const [x, y] = await p.rows();
  assert.equal((await p.ui('POST', `/api/v1/items/${x.id}/open`, {})).status, 200);
  assert.equal((await p.ui('POST', `/api/v1/items/${y.id}/open`, {})).status, 400);
  assert.equal((await p.ui('POST', '/api/v1/open', { url: 'https://gist.github.com/a' })).status, 200);
  assert.equal((await p.ui('POST', '/api/v1/open', { url: 'https://github.com.evil.example/' })).status, 400);
  assert.deepEqual(p.opened, ['https://github.com/o/r/pull/1', 'https://gist.github.com/a']);
});

test('見本の demo: 設定に書けば Paddock の中で動き、操作はその場で connector の関数に届く', async (t) => {
  const p = await startPaddock(t, { connectors: { demo: {} } });
  await until(async () => (await p.rows()).length === 3);
  const b = await p.board();
  assert.deepEqual(b.groups.map((g) => [g.title, g.sections.map((s) => [s.title, s.items.map((i) => i.key)])]), [['Demo', [['やること', ['review-1011', 'reply-3041']], ['参考', ['agent-1']]]]]);
  const [x] = await p.rows();
  const done = (await p.ui('POST', `/api/v1/items/${x.id}/actions/echo`, { confirmed: true })).json;
  assert.deepEqual([done.status, done.result], ['done', { echoed: 'review-1011 から', from: 'review-1011' }]);
});

test('connector が失敗すると理由が画面に出て、直ると消える', async (t) => {
  const p = await startPaddock(t);
  let fail = true;
  const def = { source: 'flaky', title: 'Flaky', start(ctx) { ctx.every(0.03, async () => { if (fail) throw new Error('取れない'); await ctx.paddock.snapshot({ sections, items: [] }); }); } };
  const run = await startConnector(def, { paddock: p.client('flaky'), log: () => {} });
  t.after(() => run.stop());
  await until(async () => (await p.board()).sources.find((s) => s.id === 'flaky')?.error === '取れない');
  fail = false;
  await until(async () => (await p.board()).sources.find((s) => s.id === 'flaky')?.ok === true);
});

test('connector が起動できないと、その理由が画面に出る（他は動く）', async (t) => {
  const p = await startPaddock(t, { connectors: { broken: { module: '/nonexistent/index.mjs' }, demo: {} } });
  await until(async () => (await p.rows()).length === 3);
  const s = (await p.board()).sources.find((x) => x.id === 'broken');
  assert.equal(s.ok, false);
  assert.match(s.error, /起動できない/);
});
