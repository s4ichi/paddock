#!/usr/bin/env node
// Paddock の CLI。
//   paddock serve [--port N] [--host ADDR] [--config FILE] [--data DIR]   サーバーを起動する
//   paddock check FILE|-                                                  snapshot の JSON の形を検査する（connector を書くとき。どこにも送らない）
// Paddock の外から item を入れるコマンドは無い（以前の push / connector run / ping / token は、書き込み口と一緒に無くした）。
// item を入れるのは、設定の connectors に書いた connector（serve の中で動く）。
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

// 古い Node では node:sqlite が無く、分かりにくい失敗になるので先に断る
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) { console.error(`paddock: Node 22.13 以降が要る（今は ${process.version}）`); process.exit(1); }

const [cmd, ...rest] = process.argv.slice(2);
const readJson = (file) => JSON.parse(file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8'));
// 形の間違い（ValidationError）と、知らない引数（parseArgs の誤り）は、理由だけ出す
const fail = (e) => { console.error(e?.name === 'ValidationError' || String(e?.code).startsWith('ERR_PARSE_ARGS') ? e.message : (e?.stack ?? e)); process.exit(1); };

async function serve() {
  const { values } = parseArgs({ args: rest, options: { port: { type: 'string' }, host: { type: 'string' }, config: { type: 'string' }, data: { type: 'string' } } });
  const { loadConfig } = await import('../src/config.mjs');
  const { createPaddock } = await import('../src/server.mjs');
  const config = loadConfig(values);
  const paddock = await createPaddock(config);
  try { await paddock.listen(); }
  catch (e) {
    await paddock.close().catch(() => {});
    if (e.code === 'EADDRINUSE') console.error(`paddock: ポート ${config.port} は使用中（前に起動した Paddock が残っていないか確認する。別のポート: --port ${config.port + 1}）`);
    else console.error(`paddock: 待ち受けを始められない: ${e.message}`);
    process.exit(1);
  }
  const at = config.host === '127.0.0.1' ? `http://paddock.localhost:${config.port}` : `http://${config.host}:${config.port}`;
  console.error(`paddock: ${at}  （DB: ${config.dbFile}、設定: ${config.file ?? '既定値'}）`);
  if (config.retired.length) console.error(`paddock: 設定の ${config.retired.join('・')} は使われない（外から書く口は閉じた。設定ファイルから消してよい）`);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => paddock.close().finally(() => process.exit(0)));
}

async function check() {
  const { normalizeSnapshot } = await import('../sdk/schema.mjs');
  const snap = normalizeSnapshot(readJson(rest[0] ?? '-'));
  console.log(`ok: item ${snap.items.length} 件${snap.sections ? `、節 ${snap.sections.length} 個` : ''}`);
}

const commands = { serve, check };
const GONE = ['token', 'push', 'connector', 'ping'];
if (!commands[cmd]) {
  if (GONE.includes(cmd)) console.error(`paddock: ${cmd} は無くなった（外から item を書く口は閉じた。item は設定の connectors に書いた connector が入れる）`);
  console.error('使い方: paddock serve [--port N] [--host ADDR] [--config FILE] [--data DIR] | check FILE');
  process.exit(cmd ? 2 : 0);
}
commands[cmd]().catch(fail);
