#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

// 古い Node では node:sqlite が無く、分かりにくい失敗になるので先に断る
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) { console.error(`paddock: needs Node 22.13 or later (running ${process.version})`); process.exit(1); }

const [cmd, ...rest] = process.argv.slice(2);
const readJson = (file) => JSON.parse(file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8'));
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
    if (e.code === 'EADDRINUSE') console.error(`paddock: port ${config.port} is in use (check for a Paddock still running from before, or use another port: --port ${config.port + 1})`);
    else console.error(`paddock: cannot start listening: ${e.message}`);
    process.exit(1);
  }
  const at = config.host === '127.0.0.1' ? `http://paddock.localhost:${config.port}` : `http://${config.host}:${config.port}`;
  const { log } = paddock;
  log('info', 'paddock', `${at}  (DB: ${config.dbFile}, config: ${config.file ?? 'defaults'})`);
  if (config.retired.length) log('info', 'paddock', `${config.retired.join(', ')} in the config is no longer used (writing from outside is closed. You can remove it from the config file)`);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => paddock.close().finally(() => process.exit(0)));
}

async function check() {
  const { normalizeSnapshot } = await import('../sdk/schema.mjs');
  const snap = normalizeSnapshot(readJson(rest[0] ?? '-'));
  console.log(`ok: ${snap.items.length} items${snap.sections ? `, ${snap.sections.length} sections` : ''}`);
}

const commands = { serve, check };
const GONE = ['token', 'push', 'connector', 'ping'];
if (!commands[cmd]) {
  if (GONE.includes(cmd)) console.error(`paddock: ${cmd} was removed (writing items from outside is closed. Items come from the connectors listed under connectors in the config)`);
  console.error('Usage: paddock serve [--port N] [--host ADDR] [--config FILE] [--data DIR] | check FILE');
  process.exit(cmd ? 2 : 0);
}
commands[cmd]().catch(fail);
