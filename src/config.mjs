import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, defaultDataDir, defaultConfigFile } from '../sdk/paths.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RETIRED = ['socket', 'tokenFile'];

export function loadConfig({ config: configFile, port, data, host, env = process.env } = {}) {
  const file = configFile || defaultConfigFile(env);
  let raw = {};
  if (existsSync(file)) {
    try { raw = JSON.parse(readFileSync(file, 'utf8')); }
    catch (e) { throw new Error(`Config file ${file} is not valid JSON: ${e.message}`); }
  } else if (configFile) throw new Error(`Config file ${file} not found`);
  const dataDir = path.resolve(data || raw.dataDir || defaultDataDir(env));
  return {
    file: existsSync(file) ? file : null,
    port: Number(port ?? raw.port ?? DEFAULT_PORT),
    host: host ?? raw.host ?? '127.0.0.1',
    dataDir,
    dbFile: path.join(dataDir, 'paddock.db'),
    backupDir: path.join(dataDir, 'backup'),
    retired: RETIRED.filter((k) => raw[k] !== undefined),
    // 画面として開いてよい Host。別ドメインのページから名前解決を差し替えて読まれないようにする
    allowHosts: raw.allowHosts ?? ['paddock.localhost', 'localhost', '127.0.0.1'],
    open: { hosts: raw.open?.hosts ?? ['github.com', 'slack.com'], schemes: raw.open?.schemes ?? [] },
    connectors: raw.connectors ?? {},
  };
}
