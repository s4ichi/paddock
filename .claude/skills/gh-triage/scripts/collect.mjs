#!/usr/bin/env node
// 自分に向いている GitHub の PR（open、archive されていないリポジトリ）を集め、事実の束にして標準出力に JSON で出す。
//
//   review_request : 自分（か自分のチーム）にレビュー依頼が来ている PR
//   own_pr         : 自分が作った PR
//   involved       : 自分がコメントした・言及された PR（自分の PR でもレビュー依頼でもないもの）
//
// --kind なしで実行すると、結果を $GH_TRIAGE_CACHE/state/last.json に保存する（Paddock の gh-triage connector が読む）。
// Paddock には何も送らない（Paddock の側が置き場を読む）。gh（認証済み）が要る。
//
//   node collect.mjs [--org ORG] [--days 14] [--limit 100] [--kind KIND]... [--all] [--no-save]
//                    [--page-size 10] [--workers 6] [--state-dir DIR] [--dump-raw FILE] [--from-raw FILE]
//
//   --days N        involved は N 日以内に更新された PR だけ（既定 14）
//   --limit N       種類ごとの上限（既定 100）
//   --org ORG       1 つの org / ユーザーに絞る
//   --kind KIND     この種類だけ（繰り返せる）。絞った実行は保存しない（一覧を一部だけで置き換えないため）
//   --all           quiet な PR も全部の事実を出す（既定は要点だけ）
//   --no-save       保存しない（試し実行）
//   --page-size N   詳細を 1 回に何件ずつ取るか（HTTP 502 が出るなら下げる。既定 10）
//   --workers N     詳細を同時に何本取るか（レート制限に当たるなら下げる。既定 6）
//   --dump-raw FILE GitHub から取ったままの応答を FILE に書く（調べもの用）
//   --from-raw FILE GitHub に聞かず、--dump-raw のファイルから作る（調べもの・テスト用）
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { KINDS, assemble, compact, parseMuted } from './facts.mjs';
import { Fail, cacheDir, gh, main, mapLimit, paddockReceipt, parseFlags, readJson, readJsonOr, writeAtomic } from './lib.mjs';

const PR_FIELDS = `
  ... on PullRequest {
    id number title url isDraft createdAt updatedAt bodyText
    repository { nameWithOwner }
    author { login __typename }
    baseRefName headRefName
    additions deletions changedFiles
    reviewDecision mergeable mergeStateStatus viewerSubscription
    labels(first: 10) { nodes { name } }
    reviewRequests(first: 15) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug organization { login } } } } }
    reviews(last: 30) { nodes { author { login __typename } state submittedAt commit { oid } } }
    reviewThreads(first: 40) {
      totalCount
      nodes { isResolved isOutdated path comments(first: 10) { nodes { author { login __typename } createdAt body url } } }
    }
    comments(last: 20) { totalCount nodes { author { login __typename } createdAt body url } }
    commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { state } } } }
    timelineItems(last: 40, itemTypes: [REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT]) {
      nodes {
        __typename
        ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Team { slug } } }
        ... on ReadyForReviewEvent { createdAt }
      }
    }
  }
`;
// 2 段に分ける: まず ID だけの軽い検索（ページ送りは順番にしか進めないが、100 件ずつなら速い）、
// 次に PR ごとの詳細を ID で少しずつ、何本か同時に取る。
const ID_QUERY = `
query($q: String!, $after: String) {
  search(type: ISSUE, first: 100, query: $q, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { id } }
  }
}`;
const DETAIL_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ${PR_FIELDS} } }`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function graphql(query, variables) {
  const body = JSON.stringify({ query, variables: Object.fromEntries(Object.entries(variables).filter(([, v]) => v != null)) });
  let last;
  for (let attempt = 0; attempt < 3; attempt++) { // 入れ子の多い問い合わせは 502 になることがあり、同時に投げると二次レート制限に当たることがある
    try {
      const data = JSON.parse(await gh(['api', 'graphql', '--input', '-'], { input: body }));
      if (data.errors && !data.data) throw new Fail(JSON.stringify(data.errors));
      return data.data;
    } catch (e) {
      last = e;
      process.stderr.write(`[やり直し ${attempt + 1}] ${e.message}\n`);
      if (attempt < 2) await sleep(2000 * (attempt + 1));
    }
  }
  throw new Fail(`GitHub への問い合わせが 3 回失敗した（--page-size 5 や --workers 2 を試す）: ${last.message}`);
}

async function searchIds(q, limit) {
  const ids = [];
  for (let after = null; ;) {
    const d = (await graphql(ID_QUERY, { q, after })).search;
    ids.push(...d.nodes.filter((n) => n?.id).map((n) => n.id));
    if (!d.pageInfo.hasNextPage || ids.length >= limit) break;
    after = d.pageInfo.endCursor;
  }
  return ids.slice(0, limit);
}

async function fetchDetails(ids, pageSize, workers) {
  const batches = [];
  for (let n = 0; n < ids.length; n += pageSize) batches.push(ids.slice(n, n + pageSize));
  const results = await mapLimit(batches, workers, async (b) => (await graphql(DETAIL_QUERY, { ids: b })).nodes);
  const out = {};
  batches.forEach((b, n) => b.forEach((id, m) => { if (results[n][m]) out[id] = results[n][m]; }));
  return out;
}

/** GitHub から取ったままの形: { now, me, teams, ids_by_kind, details }。 */
async function fetchRaw({ kinds, org, days, limit, pageSize, workers }) {
  const now = new Date();
  const base = 'is:pr is:open archived:false' + (org ? ` org:${org}` : '');
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const queries = {
    review_request: `${base} review-requested:@me sort:updated-desc`,
    own_pr: `${base} author:@me sort:updated-desc`,
    involved: `${base} involves:@me -author:@me -review-requested:@me updated:>=${since} sort:updated-desc`,
  };
  // 自分が誰か・自分のチーム・種類ごとの検索は互いに独立なので、一度に投げる
  const [user, teams, ...lists] = await Promise.all([
    gh(['api', 'user']),
    gh(['api', 'user/teams', '--paginate', '--jq', '.[] | "\\(.organization.login)/\\(.slug)"']),
    ...kinds.map((k) => searchIds(queries[k], limit)),
  ]);
  const ids_by_kind = Object.fromEntries(kinds.map((k, n) => [k, lists[n]]));
  const details = await fetchDetails([...new Set(kinds.flatMap((k) => ids_by_kind[k]))], pageSize, workers);
  return { now: now.toISOString(), me: JSON.parse(user).login, teams: teams.split('\n').filter((l) => l.trim()), ids_by_kind, details };
}

/** 事前レビューのキャッシュ（pre-review.mjs が書く）の状態を、PR ごとに引けるようにする。 */
async function preReviewLookup(cache, prs) {
  const metas = new Map();
  await Promise.all(prs.map(async (pr) => {
    const dir = path.join(cache, 'pre-review', pr.repository.nameWithOwner, String(pr.number));
    const meta = await readJsonOr(path.join(dir, 'meta.json'), null).catch(() => null);
    if (meta?.head_sha && meta.reviewed_at) metas.set(`${pr.repository.nameWithOwner}#${pr.number}`, { dir, meta });
  }));
  return (repo, number, headSha) => {
    const hit = metas.get(`${repo}#${number}`);
    if (!hit) return { status: 'miss' };
    return { status: hit.meta.head_sha === headSha ? 'hit' : 'stale', path: path.join(hit.dir, hit.meta.head_sha + '.md'), reviewed_at: hit.meta.reviewed_at };
  };
}

/** 「見ない」と決めた PR: mute.txt と、Paddock の画面で「見ない」にしたもの（Paddock が置き場の state/paddock.json に書いている）。 */
async function loadMuted(cache) {
  const fromPaddock = (await paddockReceipt(cache))?.muted ?? [];
  return parseMuted((await readFile(path.join(cache, 'mute.txt'), 'utf8').catch(() => '')) + '\n' + fromPaddock.join('\n'));
}

main(import.meta.url, async (argv) => {
  const { flags: a } = parseFlags(argv, {
    days: Number, limit: Number, org: String, pageSize: Number, workers: Number, kind: [String],
    all: Boolean, noSave: Boolean, stateDir: String, dumpRaw: String, fromRaw: String,
  });
  for (const k of a.kind ?? []) if (!KINDS.includes(k)) throw new Fail(`--kind は ${KINDS.join(' / ')} のどれか`);
  const kinds = KINDS.filter((k) => !a.kind || a.kind.includes(k));
  const cache = cacheDir();

  const raw = a.fromRaw ? await readJson(a.fromRaw)
    : await fetchRaw({ kinds, org: a.org, days: a.days ?? 14, limit: a.limit ?? 100, pageSize: a.pageSize ?? 10, workers: a.workers ?? 6 });
  if (a.dumpRaw) await writeFile(a.dumpRaw, JSON.stringify(raw));

  // 複数の検索で見つかった PR は、先の種類にする（review_request > own_pr > involved）
  const kindOf = new Map();
  for (const kind of kinds) for (const id of raw.ids_by_kind[kind] ?? []) if (!kindOf.has(id)) kindOf.set(id, kind);
  const found = [...kindOf].filter(([id]) => raw.details[id]).map(([id, kind]) => ({ kind, pr: raw.details[id] }));

  const { out, snapshot } = assemble({
    found, me: raw.me, teams: raw.teams, now: Date.parse(raw.now), org: a.org ?? null, kinds,
    muted: await loadMuted(cache),
    preReviewOf: await preReviewLookup(cache, found.filter((f) => f.kind === 'review_request').map((f) => f.pr)),
  });

  // 保存したものがボードに出るので、--kind で絞った実行で全体を置き換えない
  out.saved = !a.noSave && !a.kind;
  if (out.saved) await writeAtomic(path.join(a.stateDir ?? path.join(cache, 'state'), 'last.json'), JSON.stringify(snapshot));
  if (!a.all) out.items = compact(out.items);
  process.stdout.write(JSON.stringify(out, null, 1) + '\n');
});
