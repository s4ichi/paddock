import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPaddock, until } from './helpers.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');

/** 本物の ui/app.js を偽の DOM で Paddock (p) につなぐ。読み込みは test ごとに別の写しなので、画面の状態は test をまたがない。 */
async function openPage(t, p) {
  const els = {};
  const el = (id) => (els[id] ??= { id, innerHTML: '', hidden: true, value: '', offsetHeight: 40, focus() {} });
  const listeners = {};
  const intervals = [];
  const timers = [];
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
    setTimeout: (...a) => { const h = real.setTimeout(...a).unref(); timers.push(h); return h; },
  });
  t.after(() => { timers.forEach(clearTimeout); Object.assign(globalThis, real); });

  const copy = path.join(p.dir, 'app.test.mjs');
  writeFileSync(copy, readFileSync(path.join(UI, 'app.js'), 'utf8').replace("'/md.js'", JSON.stringify(pathToFileURL(path.join(UI, 'md.js')).href)));
  await import(pathToFileURL(copy).href);
  return {
    el, main: () => el('main').innerHTML, head: () => el('head').innerHTML, over: () => el('overlay').innerHTML,
    key: (k, mod = {}) => listeners.keydown({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault() {}, target: { tagName: 'BODY' }, ...mod }),
    // detail は続けて押した回数。描き直しで行の要素が入れ替わると、ブラウザは dblclick を出さない
    click: (name, detail = 1) => {
      const id = el('main').innerHTML.match(new RegExp(`data-id="(\\d+)"[^>]*><span class="dot [^"]*"></span><span class="name">(?:<a [^>]*>)?${name}<`))[1];
      listeners.click({ detail, target: { closest: (s) => (s === '.row' ? { dataset: { id } } : null) } });
    },
    clickLink: (href, detail = 1) => listeners.click({ detail, preventDefault() {}, target: { closest: (s) => (s.startsWith('a[') ? { href } : null) } }),
    clickBackdrop: () => listeners.click({ detail: 1, target: { id: 'overlay', closest: () => null } }),
    poll: () => intervals[0](),
  };
}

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
  const { el, main, head, over, key, poll } = await openPage(t, p);

  await until(() => main().includes('api#1011'));
  assert.match(main(), /<h1>Pull requests<\/h1>/);
  assert.match(main(), /<h2 class="warn">レビュー依頼 2<\/h2>/);
  assert.match(main(), /<a href="https:\/\/github\.com\/o\/api\/pull\/1011"[^>]*>api#1011<\/a>/);
  assert.match(main(), /<span class="tag bad">直接<\/span> Timeout を置き換える <span class="sub">alice から &#60;直接&#62;<\/span>/, 'connector の文字はそのまま出さず、必ず逃がす');
  assert.match(main(), /<span class="ok">CI ok<\/span>/);
  assert.match(main(), /Pull requests hidden: bot_author 1/);
  assert.ok(!main().includes('bot の依頼'));
  assert.match(head(), /<span class="count warn"><b>2<\/b>レビュー依頼<\/span>/);
  assert.ok(!/src|\d+:\d+|select/.test(head()), 'ヘッダーには同期の時刻もキーの一覧も出さない');

  key('h', { ctrlKey: true });
  assert.equal(el('overlay').hidden, false);
  assert.match(over(), /<dt><kbd>C-m<\/kbd><\/dt><dd>Mute for good<\/dd>/);
  key('j');
  assert.ok(!/class="row sel/.test(main()), 'ヘルプを開いている間は行を動かさない');
  key('h', { ctrlKey: true });
  assert.equal(el('overlay').hidden, true);

  key('j');
  assert.match(main(), /<div class="row sel[^"]*" data-id="\d+"[^>]*><span class="dot bad">/);
  key('Enter');
  await until(() => p.opened.length === 1);
  assert.deepEqual([p.opened, ran], [['https://github.com/o/api/pull/1011'], []], 'URL のある行の Enter は開く（操作は a から）');
  key('f');
  assert.match(main(), /<div class="fold" style="--t:-\d+ms"><div class="review">/, '開いた直後の詳細は畳んだ所から伸びる。描き直しても経った時間から続ける');
  await until(() => main().includes('<h4 class="part">事前レビュー</h4>'));
  assert.match(main(), /重さ: <b>medium<\/b>/);
  assert.match(main(), /<code>ctx\.Done\(\)<\/code>/);
  assert.match(main(), /Actions \(a\): レビューを始める/);

  key('a');
  assert.match(over(), /レビューを始める/);
  key('1');
  assert.match(over(), /<input id="f-task" value="\/code-review 1011"/);
  el('f-task').value = '/code-review 1011 を丁寧に';
  key('Enter', { target: { tagName: 'INPUT' } });
  await until(() => over().includes('Run レビューを始める?'));
  assert.match(over(), /template: reviewer\ntask: \/code-review 1011 を丁寧に/);
  assert.deepEqual(ran, [], '確認の前には走らない');
  key('Enter');
  await until(() => ran.length === 1);
  assert.deepEqual(ran[0], { template: 'reviewer', task: '/code-review 1011 を丁寧に' });
  await until(() => head().includes('レビューを始める: done'));
  assert.equal(el('overlay').hidden, true);

  key('d');
  await until(() => !main().includes('api#1011'));
  assert.match(head(), /api#1011: Marked done/);
  assert.match(main(), /<div class="row sel[^"]*" data-id="\d+"[^>]*><span class="dot "><\/span><span class="name">web#716/);
  assert.match(main(), /hidden: bot_author 1 · Done 1/);
  key('H');
  await until(() => main().includes('bot の依頼'));
  assert.match(main(), /<div class="row dimmed" data-id="\d+">.*?<span class="tag dim">Done<\/span>/s);
  key('k');
  key('u');
  await until(async () => { await poll(); return !/<span class="tag dim">Done<\/span>/.test(main()); });
  assert.deepEqual((await client.items()).map((i) => [i.key, i.user.status]), [['a', 'open'], ['b', 'open'], ['c', 'open']]);
});

test('画面: 行のクリックは選ぶだけ。詳細を開け閉めするのは f', async (t) => {
  const p = await startPaddock(t);
  const client = p.client('src');
  await client.snapshot({
    source: { title: 'TODO' },
    sections: [{ id: 'todo', title: 'やること' }],
    items: ['alpha', 'bravo'].map((name) => ({ key: name, section: 'todo', name, title: name + ' を片付ける' })),
  });
  const { main, key, click } = await openPage(t, p);
  const selected = (name) => new RegExp(`<div class="row sel[^"]*" data-id="\\d+"[^>]*><span class="dot [^"]*"></span><span class="name">${name}<`).test(main());
  const opened = (name) => new RegExp(`<span class="name">${name}</span>(?:(?!data-id=).)*class="review"`).test(main());

  await until(() => main().includes('bravo'));
  key('j');
  key('f');
  assert.ok(selected('alpha') && opened('alpha'));
  click('alpha');
  assert.ok(opened('alpha'), '詳細が開いた行をクリックしても閉じない');
  key('f');
  click('bravo');
  assert.ok(selected('bravo') && !selected('alpha'), 'クリックした行が選ばれ、前の行は外れる');
  assert.ok(!main().includes('class="review"'), 'クリックでは詳細を開かない');
  key('f');
  assert.ok(opened('bravo'), 'f でクリックした行の詳細が開く');
});

test('画面: 行のダブルクリックは Enter と同じ。URL を開くか、最初の操作を実行する', async (t) => {
  const p = await startPaddock(t);
  const ran = [];
  p.paddock.commands.register('src.focus', async ({ terminal }) => { ran.push(terminal); return {}; });
  const url = 'https://github.com/o/api/pull/1011';
  await p.client('src').snapshot({
    source: { title: 'TODO' },
    sections: [{ id: 'todo', title: 'やること' }],
    items: [
      { key: 'pr', section: 'todo', name: 'pr', title: 'URL のある行', url },
      { key: 'agent', section: 'todo', name: 'agent', title: '操作だけの行', actions: [{ id: 'focus', label: 'Open', type: 'src.focus', params: { terminal: 't1' } }] },
      { key: 'plain', section: 'todo', name: 'plain', title: '何もない行' },
    ],
  });
  const { main, head, over, key, click, clickLink, clickBackdrop } = await openPage(t, p);
  const settled = () => new Promise((r) => setTimeout(r, 100));
  await until(() => main().includes('plain'));

  click('agent');
  await settled();
  assert.deepEqual([p.opened, ran], [[], []], '1 回のクリックでは何も実行しない');
  click('agent', 2);
  await until(() => head().includes('Open: done'));
  assert.deepEqual([p.opened, ran], [[], ['t1']]);

  click('pr');
  click('pr', 2);
  await until(() => p.opened.length);
  assert.deepEqual([p.opened.splice(0), ran], [[url], ['t1']]);

  clickLink(url);
  clickLink(url, 2);
  await until(() => p.opened.length);
  await settled();
  assert.deepEqual(p.opened, [url], 'リンクのダブルクリックで二つ開かない');

  click('plain');
  click('agent', 2);
  key('h', { ctrlKey: true });
  assert.match(over(), /class="keys"/);
  clickBackdrop();
  click('agent', 2);
  await settled();
  assert.deepEqual([p.opened, ran], [[url], ['t1']], '1 回目が別の行やダイアログなら実行しない');
});

test('画面: Ctrl+Z で最後の変更を一つずつ取り消す。消音は Ctrl+M', async (t) => {
  const p = await startPaddock(t);
  const client = p.client('src');
  await client.snapshot({
    source: { title: 'TODO' },
    sections: [{ id: 'todo', title: 'やること' }],
    items: ['alpha', 'bravo', 'charlie'].map((name) => ({ key: name, section: 'todo', name, title: name + ' を片付ける' })),
  });
  const { main, head, over, key } = await openPage(t, p);
  const users = async () => Object.fromEntries((await client.items()).map((i) => [i.key, i.user]));
  const shown = (name) => main().includes(`<span class="name">${name}</span>`);
  const selected = (name) => new RegExp(`<div class="row sel[^"]*" data-id="\\d+"[^>]*><span class="dot [^"]*"></span><span class="name">${name}<`).test(main());
  const ctrlZ = () => key('z', { ctrlKey: true });
  const mute = () => key('m', { ctrlKey: true });

  await until(() => shown('charlie'));
  key('j');
  assert.ok(selected('alpha'));

  key('m');
  key('z', { metaKey: true });
  assert.ok(shown('alpha') && !head().includes('Nothing to undo'), '修飾キーのない m と ⌘Z は何もしない');
  mute();
  await until(() => !shown('alpha'));
  ctrlZ();
  await until(() => head().includes('alpha: Undone (Muted)'));
  assert.ok(selected('alpha'), '戻した行が選ばれている');
  assert.equal((await users()).alpha.status, 'open');

  key('d');
  await until(() => !shown('alpha') && selected('bravo'));
  mute();
  await until(() => !shown('bravo') && selected('charlie'));
  ctrlZ();
  await until(() => head().includes('bravo: Undone (Muted)'));
  assert.ok(selected('bravo') && !shown('alpha'), '新しい変更から戻る');
  assert.deepEqual([(await users()).alpha.status, (await users()).bravo.status], ['done', 'open']);
  ctrlZ();
  await until(() => head().includes('alpha: Undone (Marked done)'));
  assert.ok(selected('alpha'));
  assert.equal((await users()).alpha.status, 'open');

  const before = await users();
  ctrlZ();
  await until(() => head().includes('Nothing to undo'));
  assert.deepEqual(await users(), before, '取り消すものがなければ何も変えない');

  key('H');
  await until(() => head().includes('Showing hidden'));
  key('s');
  await until(() => head().includes('alpha: Snoozed for 3 hours'));
  const snoozed = (await users()).alpha;
  assert.equal(snoozed.status, 'snoozed');
  mute();
  await until(() => head().includes('alpha: Muted'));
  assert.equal((await users()).alpha.status, 'muted');
  ctrlZ();
  await until(() => head().includes('alpha: Undone (Muted)'));
  assert.deepEqual((await users()).alpha, snoozed, '保留の上の消音を戻すと、保留が同じ時刻で戻る');

  key('p');
  await until(() => head().includes('alpha: Pinned'));
  assert.equal((await users()).alpha.pinned, true);
  ctrlZ();
  await until(() => head().includes('alpha: Undone (Pinned)'));
  assert.equal((await users()).alpha.pinned, false);
  assert.equal((await users()).alpha.status, 'snoozed', 'ピンを戻しても状態は変えない');
  ctrlZ();
  await until(() => head().includes('alpha: Undone (Snoozed for 3 hours)'));
  assert.equal((await users()).alpha.status, 'open');

  key('p');
  await until(() => head().includes('alpha: Pinned'));
  key('e');
  assert.match(over(), /<textarea id="f-note"/);
  key('z', { ctrlKey: true, target: { tagName: 'TEXTAREA' } });
  key('Escape');
  ctrlZ();
  assert.ok(!head().includes('Nothing to undo'), 'メモの欄の Ctrl+Z では履歴を使っていない');
  await until(() => head().includes('alpha: Undone (Pinned)'));
  assert.equal((await users()).alpha.pinned, false);

  key('p');
  await until(() => head().includes('alpha: Pinned'));
  key('z');
  ctrlZ();
  assert.ok(!head().includes('Nothing to undo'), '修飾キーのない z では取り消さない');
  await until(() => head().includes('alpha: Undone (Pinned)'));
  assert.equal((await users()).alpha.pinned, false);
});
