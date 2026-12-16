// 画面（ui/app.js）を、ブラウザ無しで動かして確かめる。document と window は最小限の代用品で、
// fetch は本物の Paddock（テスト用に起動したもの）につなぐ。見た目ではなく「何が描かれ、キーで何が起きるか」を見る。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPaddock, until } from './helpers.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');

test('画面: 描く・選ぶ・詳細を開く・済みにする・隠したものを出す・操作を確認して実行する', async (t) => {
  const p = await startPaddock(t);
  const ran = [];
  p.paddock.commands.register('src.launch', async (params) => { ran.push(params); return {}; }, { confirm: true });
  const client = p.client('src');
  await client.snapshot({
    source: { title: 'Pull requests' },
    sections: [{ id: 'review', title: 'レビュー依頼', tone: 'warn', headline: true }],
    items: [
      { key: 'a', section: 'review', name: 'api#1011', title: 'Timeout を置き換える', url: 'https://github.com/o/api/pull/1011', tone: 'bad',
        tags: [{ text: '直接', tone: 'bad' }], summary: 'alice から <直接>', badges: [{ text: 'CI ok', tone: 'ok' }],
        details: [{ name: 'pre', title: '事前レビュー', md: '重さ: **medium**\n\n- `ctx.Done()` を見ているか' }],
        actions: [{ id: 'review', label: 'レビューを始める', type: 'src.launch', params: { template: 'reviewer' }, fields: [{ name: 'task', label: 'prompt', value: '/code-review 1011', required: true }] }] },
      { key: 'b', section: 'review', name: 'web#716', title: 'role を足す' },
      { key: 'c', section: 'review', title: 'bot の依頼', hidden: 'bot_author' },
    ],
  });

  // ---- 代用品
  const els = {};
  const el = (id) => (els[id] ??= { id, innerHTML: '', hidden: true, value: '', offsetHeight: 40, focus() {} });
  const listeners = {};
  const intervals = [];
  const real = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval, fetch: globalThis.fetch };
  const rowEls = () => [...el('main').innerHTML.matchAll(/<div class="row[^"]*" data-id="(\d+)"/g)].map((m) => ({ dataset: { id: m[1] }, getBoundingClientRect: () => ({ top: 100, bottom: 120 }) }));
  Object.assign(globalThis, {
    document: {
      getElementById: el, addEventListener: (type, fn) => { listeners[type] = fn; },
      querySelectorAll: () => rowEls(),
      querySelector: () => ({ getBoundingClientRect: () => ({ top: 100, bottom: 120 }) }),
    },
    window: { innerHeight: 800, scrollTo() {}, scrollBy() {}, open() {} },
    location: { reload() {} },
    fetch: (pathname, opts) => real.fetch(p.url + pathname, opts),
    setInterval: (fn) => { intervals.push(fn); return 0; },
    setTimeout: (fn, ms) => real.setTimeout(fn, ms).unref(),
  });
  t.after(() => Object.assign(globalThis, real));

  const copy = path.join(p.dir, 'app.test.mjs');
  writeFileSync(copy, readFileSync(path.join(UI, 'app.js'), 'utf8').replace("'/md.js'", JSON.stringify(pathToFileURL(path.join(UI, 'md.js')).href)));
  await import(pathToFileURL(copy).href);
  const main = () => el('main').innerHTML, head = () => el('head').innerHTML, over = () => el('overlay').innerHTML;
  const key = (k, mod = {}) => listeners.keydown({ key: k, ctrlKey: false, metaKey: false, altKey: false, preventDefault() {}, target: { tagName: 'BODY' }, ...mod });
  const poll = () => intervals[0]();

  // ---- 描く
  await until(() => main().includes('api#1011'));
  assert.match(main(), /<h1>Pull requests<\/h1>/);
  assert.match(main(), /<h2 class="warn">レビュー依頼 2<\/h2>/);
  assert.match(main(), /<a href="https:\/\/github\.com\/o\/api\/pull\/1011"[^>]*>api#1011<\/a>/);
  assert.match(main(), /<span class="tag bad">直接<\/span> Timeout を置き換える <span class="sub">alice から &#60;直接&#62;<\/span>/, 'connector の文字はそのまま出さず、必ず逃がす');
  assert.match(main(), /<span class="ok">CI ok<\/span>/);
  assert.match(main(), /Pull requests の非表示: bot_author 1/);
  assert.ok(!main().includes('bot の依頼'));
  assert.match(head(), /<span class="warn">2 レビュー依頼<\/span>/);

  // ---- 選ぶ・詳細
  key('j');
  assert.match(main(), /<div class="row sel" data-id="\d+"><span class="dot bad">/);
  key('Enter');
  await until(() => p.opened.length === 1);
  assert.deepEqual([p.opened, ran], [['https://github.com/o/api/pull/1011'], []], 'URL のある行の Enter は開く（操作は a から）');
  key('f', { ctrlKey: true });
  await until(() => main().includes('<h4 class="part">事前レビュー</h4>'));
  assert.match(main(), /重さ: <b>medium<\/b>/);
  assert.match(main(), /<code>ctx\.Done\(\)<\/code>/);
  assert.match(main(), /操作（a）: レビューを始める/);

  // ---- 操作: 入力 → 確認 → 実行
  key('a');
  assert.match(over(), /レビューを始める/);
  key('1');
  assert.match(over(), /<input id="f-task" value="\/code-review 1011"/);
  el('f-task').value = '/code-review 1011 を丁寧に';
  key('Enter', { target: { tagName: 'INPUT' } });
  await until(() => over().includes('を実行する？'));
  assert.match(over(), /template: reviewer\ntask: \/code-review 1011 を丁寧に/);
  assert.deepEqual(ran, [], '確認の前には走らない');
  key('Enter');
  await until(() => ran.length === 1);
  assert.deepEqual(ran[0], { template: 'reviewer', task: '/code-review 1011 を丁寧に' });
  await until(() => head().includes('レビューを始める: 済んだ'));
  assert.equal(el('overlay').hidden, true);

  // ---- 済みにする → 隠れて隣が選ばれる → H で出す → u で戻す
  key('d');
  await until(() => !main().includes('api#1011'));
  assert.match(head(), /api#1011: 済みにした/);
  assert.match(main(), /<div class="row sel" data-id="\d+"><span class="dot "><\/span><span class="name">web#716/);
  assert.match(main(), /非表示: bot_author 1 · 済み 1/);
  key('H');
  await until(() => main().includes('bot の依頼'));
  assert.match(main(), /<div class="row dimmed" data-id="\d+">.*?<span class="tag dim">済み<\/span>/s);
  key('k');
  key('u');
  await until(async () => { await poll(); return !/<span class="tag dim">済み<\/span>/.test(main()); });
  assert.deepEqual((await client.items()).map((i) => [i.key, i.user.status]), [['a', 'open'], ['b', 'open'], ['c', 'open']]);
});
