import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, Store } from '../src/store.mjs';

// 出荷した migration の sha256。既にある DB は当て終えた版を二度と読まないので、書き換えても届かない。
// migration を足したら、その hash をここの末尾に足す。
const SHIPPED = [
  'fedd59ede91fd89f8befd5f16023dd1fc791010817b195d37c763a3e5b6ef379',
];

function tmpDb(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'paddock.db');
}

function rawDb(file, version) {
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(0, version)) db.exec(sql);
  db.exec(`PRAGMA user_version = ${version}`);
  return db;
}

test('migration: 出荷した版は書き換えず、足した版は SHIPPED に載せる', () => {
  const sha = MIGRATIONS.map((sql) => createHash('sha256').update(sql).digest('hex'));
  assert.deepEqual(sha.slice(0, SHIPPED.length), SHIPPED, '出荷した migration を書き換えた。変更は MIGRATIONS の末尾に新しい版として足す');
  assert.equal(sha.length, SHIPPED.length, `足した migration の hash を SHIPPED に足す: ${sha.slice(SHIPPED.length).join(', ')}`);
});

test('migration: 版 1 の DB を開くと最新まで当たり、ユーザーの状態と中身が残る', (t) => {
  const file = tmpDb(t);
  const db = rawDb(file, 1);
  db.exec(`INSERT INTO sources (id, title, created_at) VALUES ('src', 'Src', 1);
    INSERT INTO items (source, key, section, rank, body, hash, first_seen_at, updated_at, user_status, pinned, note, user_updated_at)
    VALUES ('src', 'x', 'a', 0, '{"title":"X"}', 'h', 1, 1, 'muted', 1, 'memo', 2);`);
  db.close();

  for (let open = 0; open < 2; open++) {
    const store = new Store(file);
    const item = store.item('src', 'x');
    assert.equal(item.body.title, 'X');
    assert.deepEqual(item.user, { status: 'muted', snooze_until: null, pinned: true, note: 'memo', updated_at: 2 });
    store.close();
  }
  const after = new DatabaseSync(file);
  assert.equal(after.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length);
  after.close();
});

test('migration: 新しい Paddock が作った DB は開かずに止まり、DB に触らない', (t) => {
  const file = tmpDb(t);
  rawDb(file, MIGRATIONS.length + 1).close();
  assert.throws(() => new Store(file), new RegExp(`made by a newer Paddock \\(version ${MIGRATIONS.length + 1}\\)`));
  const db = new DatabaseSync(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length + 1);
  db.close();
});
