import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { createLog } from '../src/log.mjs';

const sink = () => {
  const lines = [];
  return Object.assign(new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } }), { lines });
};

test('ログ 1 行は 時刻 レベル source 本文 の順で、TTY でなければ色を付けない', () => {
  const out = sink();
  const log = createLog(out, () => new Date(2026, 0, 2, 3, 4, 5));
  log('info', 'gh-triage', 'items:', 15);
  log('error', 'paddock', 'failed:', { code: 1 });
  assert.deepEqual(out.lines, [
    '2026-01-02 03:04:05 INFO  gh-triage  items: 15\n',
    '2026-01-02 03:04:05 ERROR paddock    failed: { code: 1 }\n',
  ]);
});

test('エラーを渡すとスタックまで残る', () => {
  const out = sink();
  createLog(out)('error', 'paddock', 'GET /api/board:', new Error('boom'));
  assert.match(out.lines[0], /ERROR paddock {4}GET \/api\/board: Error: boom\n {4}at /);
});
