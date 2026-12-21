import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchArgs } from '../connectors/herdr/index.mjs';
import { loadConfig } from '../src/config.mjs';
import { createPaddock } from '../src/server.mjs';
import { startPaddock, until } from './helpers.mjs';

const fx = (f) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', f);

test('herdr: 端末が agent の item になる（節・並び・タイトル・操作・PR との結びつき）', async (t) => {
  const p = await startPaddock(t, { connectors: { herdr: { hcSnapshot: fx('hc.json'), appSnapshot: fx('app.json'), git: false, intervalSec: 0.05 } } });
  await p.client('gh-triage').snapshot({ sections: [{ id: 'review', title: 'レビュー依頼', pos: 200 }], items: [{ key: 'acme/api#1011', section: 'review', name: 'api#1011', title: 'Timeout を置き換える' }] });
  const b = await until(async () => { const x = await p.board(); return x.groups.some((g) => g.title === 'Agents (herdr)' && g.sections.some((s) => s.items.length)) && x; });

  const agents = b.groups.find((g) => g.title === 'Agents (herdr)');
  assert.deepEqual(agents.sections.map((s) => [s.title, s.tone, s.items.map((i) => i.key)]), [
    ['needs you', 'bad', ['t1']],
    ['done · unseen', 'ok', []],
    ['working', 'info', ['t2']],
    ['idle', null, ['t4', 't3']],
    ['unknown', 'dim', []],
  ], 'シェルだけの端末（t5。GUI が app: zsh と返しても）と終わった端末（t6）は出さない');

  const [t1] = agents.sections[0].items;
  assert.deepEqual([t1.name, t1.title, t1.summary, t1.state, t1.tone, t1.at], ['dotfiles', 'gh-triage を直す', undefined, 'blocked', 'bad', 1800000000000]);
  assert.deepEqual(t1.badges, [{ text: 'claude' }, { text: 't1' }]);
  assert.deepEqual(t1.actions, [{ id: 'focus', label: 'Open in Herdr', type: 'herdr.focus', params: { terminal: 't1' } }]);
  const t4 = agents.sections[3].items[0];
  assert.deepEqual([t4.name, t4.title], ['notes', 'claude'], 'タイトルも、space と違う場所の名前も無い端末は、agent の名前を題にする');

  const pr = b.groups.find((g) => g.title === 'gh-triage').sections[0].items[0];
  assert.deepEqual(pr.linked.map((l) => [l.rel, l.dir, l.title, l.state, l.tone]), [['works-on', 'in', 'PR #1011 をレビュー', 'working', 'info']]);

  const detail = (await p.ui('GET', `/api/v1/items/${t1.id}`)).json.details[0].md;
  assert.match(detail, /\*\*Working directory\*\* \/src\/dotfiles/);
  assert.match(detail, /\*\*Terminal \/ pane\*\* t1 \/ p1/);
});

test('herdr: 前の起動で残った注記は、GUI を読めた最初の回で消える', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-herdr-'));
  let open = null;
  t.after(async () => { await open?.close(); rmSync(dir, { recursive: true, force: true }); });
  const start = async (appSnapshot) => {
    const config = loadConfig({ data: dir, port: 0, env: { PADDOCK_CONFIG: path.join(dir, 'none.json') } });
    open = await createPaddock({ ...config, connectors: { herdr: { hcSnapshot: fx('hc.json'), appSnapshot, git: false, intervalSec: 60 } } }, { log: () => {} });
    await open.connectors.running[0].settled;
    return open.store.source('herdr').note;
  };

  assert.match(await start(path.join(dir, 'no-window.json')), /^Could not read the GUI state, showing the hc status: /);
  await open.close();
  open = null;
  assert.equal(await start(fx('app.json')), null, '注記は DB に残るので、起動し直した後の最初の回でも書き直す');
});

test('herdr: 「新しいセッション」は必ず確認を挟む（確認の前には何も起こさない）', async (t) => {
  const p = await startPaddock(t, { connectors: { herdr: { hcSnapshot: fx('hc.json'), appSnapshot: fx('app.json'), git: false, launch: { template: 'reviewer', cwd: '/src' } } } });
  const src = await until(async () => (await p.board()).sources.find((s) => s.id === 'herdr' && s.actions.length));
  assert.deepEqual(src.actions[0].fields.map((f) => [f.name, f.value, !!f.required]), [['template', 'reviewer', true], ['cwd', '/src', false], ['task', undefined, true]]);
  const r = await p.ui('POST', '/api/v1/sources/herdr/actions/launch', { values: { task: 'api#1011 をレビューして' } });
  assert.equal(r.status, 409);
  assert.deepEqual(r.json.need_confirm, { label: 'New session', type: 'herdr.launch', params: { template: 'reviewer', cwd: '/src', task: 'api#1011 をレビューして' } });
});

test('herdr: 起動の引数。テンプレート名だけを受け、シェルを通さず 1 つずつ渡す', () => {
  assert.deepEqual(launchArgs({ template: 'reviewer', task: '見て; rm -rf /', cwd: '/src/x' }), ['run', '--bg', '--cwd', '/src/x', '--', 'reviewer', '見て; rm -rf /']);
  assert.deepEqual(launchArgs({ template: 'reviewer', task: 'go' }, {}, { source: 'gh-triage', key: 'o/r#1' }), ['run', '--bg', '--label', 'paddock.item=gh-triage|o/r#1', '--', 'reviewer', 'go']);
  assert.throws(() => launchArgs({ template: '--line', task: 'x' }), /Invalid template name/);
  assert.throws(() => launchArgs({ template: 'sh -c', task: 'x' }), /Invalid template name/);
  assert.throws(() => launchArgs({ template: 'reviewer', task: '  ' }), /empty/);
  assert.throws(() => launchArgs({ template: 'other', task: 'x' }, { launch: { templates: ['reviewer'] } }), /is not allowed/);
});
