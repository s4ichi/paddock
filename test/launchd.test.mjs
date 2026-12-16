import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LABEL, plist, serveArgs, which } from '../scripts/launchd.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/launchd.mjs', import.meta.url));
const run = (args, env = process.env) => new Promise((resolve) => execFile(process.execPath, [SCRIPT, ...args], { env }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));

test('launchd: plist は serve を絶対パスで起こし、PATH と記号を含む値をそのまま渡す', () => {
  const text = plist({ node: '/opt/n&n/bin/node', root: '/Users/me/src/paddock', args: serveArgs({ port: '7600', data: '/tmp/<data>' }), env: { PATH: '/a:/b', PADDOCK_CONFIG: '/c&d.json' }, log: '/Users/me/Library/Logs/paddock-server.log' });
  assert.match(text, new RegExp(`<key>Label</key><string>${LABEL.replace('.', '\\.')}</string>`));
  assert.ok(text.includes('<string>/opt/n&amp;n/bin/node</string><string>/Users/me/src/paddock/bin/paddock.mjs</string><string>serve</string><string>--port</string><string>7600</string><string>--data</string><string>/tmp/&lt;data&gt;</string>'));
  assert.ok(text.includes('<key>WorkingDirectory</key><string>/Users/me/src/paddock</string>'));
  assert.ok(text.includes('<key>PATH</key><string>/a:/b</string><key>PADDOCK_CONFIG</key><string>/c&amp;d.json</string>'));
  assert.ok(text.includes('<key>KeepAlive</key><true/>') && text.includes('<key>RunAtLoad</key><true/>'));
});

test('launchd: 引数の組み立てと、PATH からの探し方', () => {
  assert.deepEqual(serveArgs({}), []); // 指定しなければ serve の既定（設定のポート）に任せる
  assert.deepEqual(serveArgs({ port: '7502', config: 'c.json' }), ['--port', '7502', '--config', path.resolve('c.json')]);
  assert.throws(() => serveArgs({ port: '75x' }), /--port は数字/);
  assert.equal(which('node', path.dirname(process.execPath)), path.join(path.dirname(process.execPath), 'node'));
  assert.equal(which('no-such-command-here', path.dirname(process.execPath)), null);
});

test('launchd: print は何も変えずに内容を出す。macOS でなければ install / uninstall は断る', async () => {
  const printed = await run(['print', '--port', '7600']);
  assert.equal(printed.code, 0);
  assert.match(printed.stdout, /<string>serve<\/string><string>--port<\/string><string>7600<\/string>/);
  assert.match(printed.stdout, /bin\/paddock\.mjs<\/string>/);
  assert.equal((await run([])).code, 1);
  if (process.platform !== 'darwin') {
    for (const cmd of ['install', 'uninstall']) {
      const r = await run([cmd]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /launchd は macOS のもの/);
    }
  }
});
