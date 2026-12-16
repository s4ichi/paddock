#!/usr/bin/env node
// launchd の PATH は最小限なので、node・hc・herdr-app が見える今のシェルの PATH を plist に書き込む。
// volta などの shim 越しに実行すると、node は実体のパス（版ごとの場所）で書き込まれる。Node の版を上げたら install し直す。
import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const LABEL = 'local.paddock-server';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PASS_ENV = ['PADDOCK_CONFIG', 'PADDOCK_DATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const strings = (list) => list.map((s) => `<string>${xml(s)}</string>`).join('');

export function which(cmd, pathEnv = process.env.PATH ?? '') {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, cmd);
    try { accessSync(file, constants.X_OK); return file; } catch {}
  }
  return null;
}

export function plist({ node, root, args = [], env = {}, log }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>
    ${strings([node, path.join(root, 'bin', 'paddock.mjs'), 'serve', ...args])}
  </array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

export function serveArgs({ port, config, data } = {}) {
  if (port != null && !/^\d+$/.test(String(port))) throw new Error('--port must be a number');
  return [...(port != null ? ['--port', String(port)] : []), ...(config ? ['--config', path.resolve(config)] : []), ...(data ? ['--data', path.resolve(data)] : [])];
}

function main(argv) {
  const { values, positionals: [cmd] } = parseArgs({ args: argv, allowPositionals: true, options: { port: { type: 'string' }, config: { type: 'string' }, data: { type: 'string' } } });
  const home = os.homedir();
  const file = path.join(home, 'Library', 'LaunchAgents', LABEL + '.plist');
  const log = path.join(home, 'Library', 'Logs', 'paddock-server.log');
  const launchctl = (...args) => execFileSync('launchctl', args, { stdio: ['ignore', 'inherit', 'pipe'] });
  const bootout = () => { try { launchctl('bootout', `gui/${process.getuid()}/${LABEL}`); } catch { /* 登録が無ければ失敗する。それでよい */ } };
  const macOnly = () => { if (process.platform !== 'darwin') throw new Error('launchd is macOS only (this is ' + process.platform + '). Run this on the Mac that runs Paddock'); };

  if (cmd === 'install' || cmd === 'print') {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 13)) throw new Error(`Needs Node 22.13 or later (running ${process.version})`);
    const env = { PATH: process.env.PATH ?? '', ...Object.fromEntries(PASS_ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]])) };
    const text = plist({ node: which('node') ?? process.execPath, root: ROOT, args: serveArgs(values), env, log });
    if (cmd === 'print') return process.stdout.write(text);
    macOnly();
    for (const c of ['hc', 'herdr-app']) if (!which(c)) console.error(`Warning: ${c} is not on PATH (with the herdr connector, agents will not be listed)`);
    mkdirSync(path.dirname(file), { recursive: true });
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(file, text);
    bootout();
    launchctl('bootstrap', `gui/${process.getuid()}`, file);
    return console.log(`Registered: ${LABEL} (log: ${log}. The URL to open is on the first line of the log. Without --port the config decides, default 7502)`);
  }
  if (cmd === 'uninstall') {
    macOnly();
    bootout();
    rmSync(file, { force: true });
    return console.log('Unregistered: ' + LABEL);
  }
  throw new Error('Usage: launchd.mjs install [--port N] [--config FILE] [--data DIR] | uninstall | print');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error('launchd: ' + (e.stderr?.toString().trim() || e.message)); process.exit(1); }
}
