// SQLite を開く・移行する・読み書きする。DB に触るのはこのファイルだけ。
// 「何を入れてよいか」「入れたらどうなるか」は ingest.mjs が決め、ここは行の出し入れに徹する。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';

// 番号の若い順に 1 回ずつ当てる（PRAGMA user_version が当てた数）。当て終えたものは書き換えず、変更は末尾に足す。
// 列は追加だけにする: 古い connector が送らない列は既定値で埋まり、動き続ける。
const MIGRATIONS = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   INSERT INTO meta VALUES ('rev', '0');
   CREATE TABLE sources (
     id TEXT PRIMARY KEY, title TEXT NOT NULL, pos REAL, expect_every_sec INTEGER, note TEXT,
     actions TEXT NOT NULL DEFAULT '[]',
     last_sync_at INTEGER, ok INTEGER NOT NULL DEFAULT 1, error TEXT, created_at INTEGER NOT NULL);
   CREATE TABLE sections (
     source TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, grp TEXT, pos REAL NOT NULL, tone TEXT,
     headline INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (source, id));
   CREATE TABLE items (
     id INTEGER PRIMARY KEY, source TEXT NOT NULL, key TEXT NOT NULL, section TEXT NOT NULL, rank REAL NOT NULL,
     body TEXT NOT NULL, revision TEXT, hash TEXT NOT NULL,
     first_seen_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, gone_at INTEGER,
     user_status TEXT NOT NULL DEFAULT 'open', snooze_until INTEGER, pinned INTEGER NOT NULL DEFAULT 0, note TEXT,
     user_updated_at INTEGER,
     UNIQUE (source, key));
   CREATE TABLE details (
     item_id INTEGER NOT NULL, name TEXT NOT NULL, title TEXT, md TEXT NOT NULL, pos REAL NOT NULL, updated_at INTEGER NOT NULL,
     PRIMARY KEY (item_id, name));
   CREATE TABLE commands (
     id INTEGER PRIMARY KEY, executor TEXT NOT NULL, type TEXT NOT NULL, params TEXT NOT NULL, item_id INTEGER,
     status TEXT NOT NULL, result TEXT, error TEXT,
     requested_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
   CREATE INDEX commands_pending ON commands (executor, status);`,
];

const parse = (s, fallback) => (s == null ? fallback : JSON.parse(s));
const itemOf = (r) => r && {
  id: r.id, source: r.source, key: r.key, section: r.section, rank: r.rank, revision: r.revision, hash: r.hash,
  body: JSON.parse(r.body),
  first_seen_at: r.first_seen_at, updated_at: r.updated_at, gone_at: r.gone_at,
  user: { status: r.user_status, snooze_until: r.snooze_until, pinned: !!r.pinned, note: r.note, updated_at: r.user_updated_at },
};
const sourceOf = (r) => r && { ...r, ok: !!r.ok, actions: parse(r.actions, []) };
const sectionOf = (r) => r && { source: r.source, id: r.id, title: r.title, group: r.grp, pos: r.pos, tone: r.tone, headline: !!r.headline };
const commandOf = (r) => r && { ...r, params: parse(r.params, {}), result: parse(r.result, null) };

export class Store {
  #db; #stmts = new Map(); #depth = 0;

  constructor(file) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    const at = this.#db.prepare('PRAGMA user_version').get().user_version;
    if (at > MIGRATIONS.length) throw new Error(`${file} は新しい Paddock が作った DB（版 ${at}）。この Paddock が分かるのは版 ${MIGRATIONS.length} まで`);
    for (let v = at; v < MIGRATIONS.length; v++) this.tx(() => { this.#db.exec(MIGRATIONS[v]); this.#db.exec(`PRAGMA user_version = ${v + 1}`); });
  }

  close() { this.#db.close(); }
  #q(sql) {
    let s = this.#stmts.get(sql);
    if (!s) this.#stmts.set(sql, s = this.#db.prepare(sql));
    return s;
  }
  /** 全部入るか、何も入らないか。入れ子で呼んでも外側の 1 つにまとまる。 */
  tx(fn) {
    if (this.#depth) return fn();
    this.#db.exec('BEGIN IMMEDIATE');
    this.#depth++;
    try { const r = fn(); this.#db.exec('COMMIT'); return r; }
    catch (e) { this.#db.exec('ROLLBACK'); throw e; }
    finally { this.#depth--; }
  }

  // ---- rev: 画面に出るものが変わるたびに増える番号。画面はこれが変わったときだけ取り直す
  rev() { return Number(this.#q("SELECT value FROM meta WHERE key = 'rev'").get().value); }
  bump() { this.#q("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev'").run(); }

  // ---- sources
  source(id) { return sourceOf(this.#q('SELECT * FROM sources WHERE id = ?').get(id)); }
  sources() { return this.#q('SELECT * FROM sources ORDER BY COALESCE(pos, 1e9), created_at').all().map(sourceOf); }
  createSource(id, now) { this.#q('INSERT INTO sources (id, title, created_at) VALUES (?, ?, ?)').run(id, id, now); }
  updateSource(id, f) {
    const cols = Object.keys(f);
    if (!cols.length) return;
    const vals = cols.map((c) => (c === 'actions' ? JSON.stringify(f[c]) : c === 'ok' ? Number(f[c]) : f[c]));
    this.#q(`UPDATE sources SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).run(...vals, id);
  }

  // ---- sections
  sections(source) {
    return (source ? this.#q('SELECT * FROM sections WHERE source = ? ORDER BY pos').all(source)
      : this.#q('SELECT * FROM sections ORDER BY pos').all()).map(sectionOf);
  }
  replaceSections(source, list) {
    this.#q('DELETE FROM sections WHERE source = ?').run(source);
    for (const s of list) {
      this.#q('INSERT INTO sections (source, id, title, grp, pos, tone, headline) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(source, s.id, s.title, s.group ?? null, s.pos, s.tone ?? null, Number(!!s.headline));
    }
  }

  // ---- items
  item(source, key) { return itemOf(this.#q('SELECT * FROM items WHERE source = ? AND key = ?').get(source, key)); }
  itemById(id) { return itemOf(this.#q('SELECT * FROM items WHERE id = ?').get(id)); }
  /** gone でないもの（includeGone で全部）。source を省くと全 source。 */
  items({ source, includeGone = false } = {}) {
    const where = [source ? 'source = ?' : null, includeGone ? null : 'gone_at IS NULL'].filter(Boolean);
    const sql = 'SELECT * FROM items' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY pinned DESC, rank, id';
    return (source ? this.#q(sql).all(source) : this.#q(sql).all()).map(itemOf);
  }
  maxRank(source) { return this.#q('SELECT MAX(rank) AS m FROM items WHERE source = ? AND gone_at IS NULL').get(source).m ?? -1; }
  insertItem(i, now) {
    return Number(this.#q(`INSERT INTO items (source, key, section, rank, body, revision, hash, first_seen_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(i.source, i.key, i.section, i.rank, JSON.stringify(i.body), i.revision ?? null, i.hash, now, now).lastInsertRowid);
  }
  updateItem(id, i, now) {
    this.#q('UPDATE items SET section = ?, rank = ?, body = ?, revision = ?, hash = ?, updated_at = ?, gone_at = NULL WHERE id = ?')
      .run(i.section, i.rank, JSON.stringify(i.body), i.revision ?? null, i.hash, now, id);
  }
  setHash(id, hash, now) { this.#q('UPDATE items SET hash = ?, updated_at = ? WHERE id = ?').run(hash, now, id); }
  markGone(id, now) { this.#q('UPDATE items SET gone_at = ? WHERE id = ? AND gone_at IS NULL').run(now, id); }
  setUser(id, u, now) {
    this.#q('UPDATE items SET user_status = ?, snooze_until = ?, pinned = ?, note = ?, user_updated_at = ? WHERE id = ?')
      .run(u.status, u.snooze_until ?? null, Number(!!u.pinned), u.note ?? null, now, id);
  }
  /** 期限の来た「後で」を戻す。戻した件数。 */
  unsnooze(now) {
    return Number(this.#q("UPDATE items SET user_status = 'open', snooze_until = NULL WHERE user_status = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?").run(now).changes);
  }

  // ---- details（C-f で開く区画）
  details(itemId) { return this.#q('SELECT name, title, md, updated_at FROM details WHERE item_id = ? ORDER BY pos, name').all(itemId).map((d) => ({ ...d })); }
  detailNames() { return this.#q('SELECT item_id, name, title FROM details ORDER BY pos, name').all(); }
  replaceDetails(itemId, list, now) {
    this.#q('DELETE FROM details WHERE item_id = ?').run(itemId);
    list.forEach((d, n) => this.#q('INSERT INTO details (item_id, name, title, md, pos, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(itemId, d.name, d.title ?? null, d.md, n, now));
  }
  putDetail(itemId, d, now) {
    const pos = this.#q('SELECT pos FROM details WHERE item_id = ? AND name = ?').get(itemId, d.name)?.pos
      ?? (this.#q('SELECT MAX(pos) AS m FROM details WHERE item_id = ?').get(itemId).m ?? -1) + 1;
    this.#q('INSERT OR REPLACE INTO details (item_id, name, title, md, pos, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(itemId, d.name, d.title ?? null, d.md, pos, now);
  }
  deleteDetail(itemId, name) { return Number(this.#q('DELETE FROM details WHERE item_id = ? AND name = ?').run(itemId, name).changes); }

  // ---- commands（Paddock から外へ作用する操作の記録）
  command(id) { return commandOf(this.#q('SELECT * FROM commands WHERE id = ?').get(id)); }
  createCommand(c, now) {
    return Number(this.#q('INSERT INTO commands (executor, type, params, item_id, status, requested_at, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(c.executor, c.type, JSON.stringify(c.params ?? {}), c.item_id ?? null, c.status, now, c.status === 'running' ? now : null).lastInsertRowid);
  }
  finishCommand(id, { ok, result, error }, now) {
    this.#q('UPDATE commands SET status = ?, result = ?, error = ?, finished_at = ? WHERE id = ?')
      .run(ok ? 'done' : 'failed', result === undefined ? null : JSON.stringify(result), error ?? null, now, id);
  }
  /** 受け取り手がいないまま残った操作を失敗にする（後から突然実行されないように）。 */

  // ---- 掃除とバックアップ
  /** 消えてから長い item と、古い操作の記録を捨てる。「見ない」にした item は、同じものがまた来たときのために残す。 */
  purge(now, { goneDays = 30, commandDays = 30 } = {}) {
    const day = 86_400_000;
    return this.tx(() => {
      this.#q("DELETE FROM details WHERE item_id IN (SELECT id FROM items WHERE gone_at IS NOT NULL AND gone_at < ? AND user_status != 'muted')").run(now - goneDays * day);
      const items = this.#q("DELETE FROM items WHERE gone_at IS NOT NULL AND gone_at < ? AND user_status != 'muted'").run(now - goneDays * day).changes;
      const commands = this.#q('DELETE FROM commands WHERE requested_at < ?').run(now - commandDays * day).changes;
      return { items: Number(items), commands: Number(commands) };
    });
  }
  /** その日の分がまだ無ければ DB を丸ごと写す。source が入れ直せないもの（ユーザーの状態）を守るため。 */
  backup(dir, now, { keep = 7 } = {}) {
    if (this.file === ':memory:') return null;
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `paddock-${new Date(now).toISOString().slice(0, 10)}.db`);
    if (existsSync(file)) return null;
    this.#db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    const old = readdirSync(dir).filter((f) => /^paddock-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -keep);
    for (const f of old) rmSync(path.join(dir, f));
    return file;
  }
}
