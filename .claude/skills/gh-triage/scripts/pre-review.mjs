#!/usr/bin/env node
// subagent が書いた事前レビューのキャッシュ。PR の head の commit ごとに持つ。
//
//   node pre-review.mjs status OWNER/REPO#N [...]                    PR ごとに 1 行の JSON: hit | stale | miss と場所
//   node pre-review.mjs save   OWNER/REPO#N --file review.md [--sha SHA]   （--file が無ければ標準入力から）
//   node pre-review.mjs show   OWNER/REPO#N [...]                    キャッシュの本文（古いものには注意書きを付ける）
//   node pre-review.mjs list                                         キャッシュにあるもの全部
//   node pre-review.mjs prune [--days 30] [--no-remote]              閉じた PR と、N 日より古いものを消す
//
// 置き場: $GH_TRIAGE_CACHE（無ければ lib.mjs の cacheDir: Claude Code を起動した場所の .cache/gh-triage）/pre-review/<owner>/<repo>/<number>/
//   <sha>.md    レビューの本文
//   meta.json   { head_sha, reviewed_at, title, url, history: [sha...] }
// PR の head が meta.head_sha と同じあいだは hit、push されたら stale。
// save は置き場に書くだけ（Paddock の側が置き場を読み、行の詳細に出す）。
import { readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Fail, cacheDir, gh, isoSeconds, main, parseFlags, parsePr, readJsonOr } from './lib.mjs';

const root = () => path.join(cacheDir(), 'pre-review');
const entryDir = ({ owner, repo, number }) => path.join(root(), owner, repo, String(number));
const live = async ({ owner, repo, number }) => JSON.parse(await gh(['pr', 'view', String(number), '-R', `${owner}/${repo}`, '--json', 'headRefOid,title,url,state']));
const readMeta = (dir) => readJsonOr(path.join(dir, 'meta.json'), null);
const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');

async function statusOne(pr) {
  const now = await live(pr);
  const dir = entryDir(pr);
  const meta = await readMeta(dir);
  const out = { pr: `${pr.owner}/${pr.repo}#${pr.number}`, head_sha: now.headRefOid, title: now.title, url: now.url, state: now.state, dir };
  if (!meta) return { ...out, cache: 'miss' };
  if (meta.head_sha === now.headRefOid) return { ...out, cache: 'hit', path: path.join(dir, meta.head_sha + '.md'), reviewed_at: meta.reviewed_at };
  return { ...out, cache: 'stale', previous_path: path.join(dir, meta.head_sha + '.md'), previous_sha: meta.head_sha, reviewed_at: meta.reviewed_at };
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** キャッシュにある全部: [{ dir, owner, repo, number, meta }] */
async function entries() {
  const out = [];
  const ls = (d) => readdir(d, { withFileTypes: true }).then((l) => l.filter((e) => e.isDirectory()).map((e) => e.name), () => []);
  for (const owner of await ls(root())) for (const repo of await ls(path.join(root(), owner))) for (const number of await ls(path.join(root(), owner, repo))) {
    const dir = path.join(root(), owner, repo, number);
    const meta = await readMeta(dir);
    if (meta) out.push({ dir, owner, repo, number: Number(number), meta });
  }
  return out;
}

const commands = {
  async status(argv) {
    const { rest } = parseFlags(argv, {});
    if (!rest.length) throw new Fail('status には PR（OWNER/REPO#N）が要る');
    for (const spec of rest) line(await statusOne(parsePr(spec)));
  },

  async save(argv) {
    const { flags, rest } = parseFlags(argv, { file: String, sha: String });
    if (rest.length !== 1) throw new Fail('save には PR を 1 つ（OWNER/REPO#N）');
    const pr = parsePr(rest[0]);
    const text = flags.file ? await readFile(flags.file, 'utf8') : await readStdin();
    if (!text.trim()) throw new Fail('レビューが空。保存しなかった');
    const now = await live(pr);
    const sha = flags.sha ?? now.headRefOid;
    if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Fail(`--sha が commit の形でない: ${sha}`);
    const dir = entryDir(pr);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, sha + '.md'), text.trimEnd() + '\n');
    const meta = { history: [], ...(await readMeta(dir)), head_sha: sha, reviewed_at: isoSeconds(Date.now()), title: now.title, url: now.url };
    if (!meta.history.includes(sha)) meta.history.push(sha);
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
    line({ saved: `${pr.owner}/${pr.repo}#${pr.number}`, sha, path: path.join(dir, sha + '.md') });
  },

  async show(argv) {
    const { rest } = parseFlags(argv, {});
    for (const spec of rest) {
      const st = await statusOne(parsePr(spec));
      process.stdout.write(`<!-- ${st.pr} cache=${st.cache} -->\n`);
      if (st.cache === 'miss') { process.stdout.write(`(no cached pre-review for ${st.pr})\n\n`); continue; }
      if (st.cache === 'stale') process.stdout.write(`> ⚠ 前回レビュー（${st.reviewed_at}、commit ${st.previous_sha.slice(0, 7)}）以降に push あり（現在 ${st.head_sha.slice(0, 7)}）。差分だけ見直す\n\n`);
      process.stdout.write(await readFile(st.path ?? st.previous_path, 'utf8') + '\n');
    }
  },

  async list() {
    const rows = (await entries()).map(({ owner, repo, number, meta }) => ({
      pr: `${owner}/${repo}#${number}`, head_sha: meta.head_sha.slice(0, 7), reviewed_at: meta.reviewed_at, title: meta.title ?? null, versions: (meta.history ?? []).length,
    })).sort((a, b) => (a.reviewed_at < b.reviewed_at ? 1 : a.reviewed_at > b.reviewed_at ? -1 : 0));
    for (const r of rows) line(r);
    if (!rows.length) process.stdout.write(`(cache empty: ${root()})\n`);
  },

  async prune(argv) {
    const { flags } = parseFlags(argv, { days: Number, noRemote: Boolean });
    const days = flags.days ?? 30, removed = [];
    for (const { dir, owner, repo, number, meta } of await entries()) {
      const age = Math.floor((Date.now() - Date.parse(meta.reviewed_at)) / 86_400_000);
      let closed = false;
      if (!flags.noRemote) {
        closed = await gh(['pr', 'view', String(number), '-R', `${owner}/${repo}`, '--json', 'state']).then((s) => JSON.parse(s).state !== 'OPEN', () => false);
      }
      if (closed || age > days) { await rm(dir, { recursive: true }); removed.push(`${owner}/${repo}#${number}`); }
    }
    line({ removed });
  },
};

main(import.meta.url, async ([cmd, ...rest]) => {
  if (!commands[cmd]) throw new Fail('使い方: pre-review.mjs status|save|show|list|prune …（先頭のコメントを参照）');
  await commands[cmd](rest);
});
