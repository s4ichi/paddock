// 設定を読む。優先順は 引数 > 設定ファイル > 既定値。設定ファイルが無ければ既定値だけで動く。
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, defaultDataDir, defaultConfigFile } from '../sdk/paths.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 以前あった、外から書く口の設定。設定ファイルに残っていても何も起きない（serve が、使われないと 1 行言う）
const RETIRED = ['socket', 'tokenFile'];

export function loadConfig({ config: configFile, port, data, host, env = process.env } = {}) {
  const file = configFile || defaultConfigFile(env);
  let raw = {};
  if (existsSync(file)) {
    try { raw = JSON.parse(readFileSync(file, 'utf8')); }
    catch (e) { throw new Error(`設定ファイル ${file} が JSON として読めない: ${e.message}`); }
  } else if (configFile) throw new Error(`設定ファイル ${file} が無い`);
  const dataDir = path.resolve(data || raw.dataDir || defaultDataDir(env));
  return {
    file: existsSync(file) ? file : null,
    port: Number(port ?? raw.port ?? DEFAULT_PORT),
    // 待ち受けるアドレス。使うのは画面（ブラウザ）だけ
    host: host ?? raw.host ?? '127.0.0.1',
    dataDir,
    dbFile: path.join(dataDir, 'paddock.db'),
    backupDir: path.join(dataDir, 'backup'),
    retired: RETIRED.filter((k) => raw[k] !== undefined),
    // 画面として開いてよい Host。別ドメインのページから名前解決を差し替えて読まれないようにする
    allowHosts: raw.allowHosts ?? ['paddock.localhost', 'localhost', '127.0.0.1'],
    // 「開く」でブラウザ（macOS の open）に渡してよい行き先
    open: { hosts: raw.open?.hosts ?? ['github.com', 'slack.com'], schemes: raw.open?.schemes ?? [] },
    // 動かす connector: { 名前: { enabled, module, …その connector の設定 } }。item を入れるのは、ここに書いたものだけ
    connectors: raw.connectors ?? {},
  };
}
