// 場所の既定値（ポート、DB を置くフォルダ、設定ファイル）。
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 7502;

/** DB を置く場所。そのマシンのローカルに置く（コンテナと共有するフォルダには置かない）。 */
export function defaultDataDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.PADDOCK_DATA) return env.PADDOCK_DATA;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Paddock');
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'paddock');
}

export function defaultConfigFile(env = process.env, home = os.homedir()) {
  return env.PADDOCK_CONFIG || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'paddock', 'config.json');
}
