// gh-triage skill の各コマンド（collect / plan / pre-review / digest）が共用する小物。
// Paddock のコードは使わない（Paddock には何も送らない。置き場に書くだけ）。だから skill だけを別の場所へ写しても動く。
import { execFile } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Claude Code を起動した場所（セッションが始まったときの作業ディレクトリ）。Claude Code の外で実行されたら null。
 * Bash の作業ディレクトリは cd で動くので、Claude Code 本体のプロセスの作業ディレクトリを読む（cd しても動かない。pid は CLAUDE_PID、読むのは Linux の /proc）。
 * どちらかが無ければ（macOS など）、スクリプトを実行した場所で代える（cd していると、そこになる）。
 */
export function startDir(env = process.env, cwd = process.cwd()) {
  if (!env.CLAUDECODE) return null;
  if (/^\d+$/.test(env.CLAUDE_PID ?? '')) {
    try { return readlinkSync(`/proc/${env.CLAUDE_PID}/cwd`); } catch { /* /proc が無いか、そのプロセスを読めない */ }
  }
  return cwd;
}

/**
 * 事実・判断・事前レビューの置き場。GH_TRIAGE_CACHE があればそこ。
 * 無ければ、Claude Code の中では起動した場所の .cache/gh-triage（コンテナで実行すると、ホストと共有されているのは起動した場所で、ホームではないことが多い）。
 * Claude Code の外（端末、cron）では ~/.cache/gh-triage。
 */
export const cacheDir = (env = process.env, cwd = process.cwd()) =>
  env.GH_TRIAGE_CACHE || path.join(startDir(env, cwd) ?? os.homedir(), '.cache', 'gh-triage');

export class Fail extends Error {} // 使い方や入力の誤り。メッセージだけ出して終了コード 1

/** gh を実行して標準出力を返す。固まることがある（通信断）ので時間を切る。 */
export function gh(args, { input, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('gh', args, { maxBuffer: 256 << 20, timeout }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = err.code === 'ENOENT' ? 'gh コマンドが見つからない'
        : err.killed ? `${timeout / 1000} 秒で終わらなかった` : (stderr.trim() || err.message);
      reject(new Fail(`gh ${args.slice(0, 3).join(' ')} に失敗: ${why}`));
    });
    if (input != null) child.stdin.end(input);
  });
}

export const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
export const readJsonOr = async (file, fallback) => { try { return await readJson(file); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } };

/** 読む側（Paddock）が書きかけを見ないよう、別名で書いてから置き換える。 */
export async function writeAtomic(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + '.tmp', text);
  await rename(file + '.tmp', file);
}

/** 秒までの時刻（2026-12-14T09:03:25+00:00 の形）。収集の generated_at と plan の based_on を突き合わせるので、形を 1 つにそろえる。 */
export const isoSeconds = (ms) => new Date(ms).toISOString().slice(0, 19) + '+00:00';

/** 空白をまとめ、文字（コードポイント）で数えて切る（絵文字を途中で割らない）。 */
export function squash(body, max) {
  const s = String(body ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max - 1).join('') + '…';
}

/** OWNER/REPO#N か PR の URL を { owner, repo, number } に。 */
export function parsePr(spec) {
  const m = /^(?:https:\/\/github\.com\/)?([^/#\s]+)\/([^/#\s]+?)(?:\/pull\/|#)(\d+)$/.exec(String(spec).trim());
  if (!m) throw new Fail(`PR の指定が読めない: ${spec}（OWNER/REPO#N か PR の URL で書く）`);
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

/**
 * 小さな引数読み。spec は { 名前: Number | String | Boolean | [String] }（[String] は繰り返せる）。
 * --page-size は pageSize として返す。知らない --flag は誤りにする。
 */
export function parseFlags(argv, spec) {
  const flags = {}, rest = [];
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  for (let n = 0; n < argv.length; n++) {
    const a = argv[n];
    if (!a.startsWith('--') || a === '--') { rest.push(a); continue; }
    const [raw, inline] = a.slice(2).split(/=(.*)/s);
    const name = camel(raw), type = spec[name];
    if (type === undefined) throw new Fail(`知らない引数: ${a}`);
    if (type === Boolean) { flags[name] = true; continue; }
    const value = inline ?? argv[++n];
    if (value === undefined) throw new Fail(`${a} に値が無い`);
    if (Array.isArray(type)) (flags[name] ??= []).push(value);
    else if (type === Number) { if (!/^\d+$/.test(value)) throw new Fail(`${a} は整数で書く`); flags[name] = Number(value); }
    else flags[name] = value;
  }
  return { flags, rest };
}

/** 同時に limit 個まで実行する map（結果は入力の順）。 */
export async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => { while (next < list.length) { const n = next++; out[n] = await fn(list[n], n); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker));
  return out;
}

/**
 * Paddock へ届く道は、置き場のファイルだけ（README の「Paddock とのつながり」）。スクリプトは置き場に書くだけで、Paddock には何も送らない
 * （Paddock の外から書く口は無い）。Paddock（の gh-triage connector）が置き場を数秒おきに読んで行にし、読んだ控えを state/paddock.json に書く:
 *   { read_at, generated_at: 読んだ収集（last.json の generated_at）, muted: 画面で「見ない」にされた PR の key }
 * 控えが無ければ null（Paddock がこの置き場をまだ読んでいない）。
 */
export async function paddockReceipt(cache) {
  const r = await readJsonOr(path.join(cache, 'state', 'paddock.json'), null).catch(() => null);
  return r && typeof r === 'object' ? { ...r, muted: Array.isArray(r.muted) ? r.muted.map(String) : [] } : null;
}

/**
 * コマンドの入口。そのファイルが直接実行されたときだけ動かす（テストなどから import されたときは何もしない）。
 * Fail はメッセージだけ、それ以外はスタックも出す。
 */
export function main(metaUrl, fn) {
  if (!process.argv[1] || metaUrl !== pathToFileURL(process.argv[1]).href) return;
  fn(process.argv.slice(2)).catch((e) => {
    process.stderr.write((e instanceof Fail ? e.message : e.stack ?? String(e)) + '\n');
    process.exitCode = 1;
  });
}
