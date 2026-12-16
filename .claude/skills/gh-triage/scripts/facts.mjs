// GitHub の PR 1 件を「事実の束」に直す（純粋な関数）。点数は付けない。誰が誰を待っているか、CI、approve、head の SHA などを並べるだけで、
// 急ぎ度の判断は読む側（gh-triage skill の Claude）がする。
// 同じ入力に対して同じ値を返す（test/gh-triage.test.mjs が、記録してある出力 test/fixtures/gh-triage/expected.json と比べる）。
// - updated_at と requested_at は時刻そのもの（Paddock の行の経過時間に使う）。
// - 言及の見分け方。自分（@login）: GitHub と同じく、直後が英数字・_・- でなければ言及とみなす（「@loginさん」は拾い、「@login-bot」は拾わない）。
//   チーム: 「@slug」と、GitHub の書き方「@org/slug」の両方を見る。
import { isoSeconds, squash } from './lib.mjs';

const BOT_HINT = /(\[bot\]$|^dependabot|^renovate|copilot|^atlantis|^github-actions|ci-bot|sonar|codecov|^coderabbit|^snyk)/i;
const DEP_BUMP = /bump (?:the )?(\S+?)(?: group| from| to)/i;
const TRIM = 220;
export const STALE_DAYS = 60; // 他人の PR がこれだけ更新されていなければ隠す（quiet: stale）
export const KINDS = ['review_request', 'own_pr', 'involved'];

const ts = (s) => (s ? Date.parse(s) : null);
const login = (o) => o?.login || '';
const isBot = (o) => o?.__typename === 'Bot' || BOT_HINT.test(o?.login || '');
const trim = (body) => squash(body, TRIM);
const maxOf = (a, b) => (a == null || b > a ? b : a);

/** 小数 1 桁に丸める。ちょうど半分（0.25、0.75 …）のときは偶数の側へ（0.25 → 0.2、0.75 → 0.8）。 */
export function round1(x) {
  if (Number.isInteger(x * 4) && Math.abs(x * 4) % 2 === 1) { const lo = Math.floor(x * 10); return (lo % 2 === 0 ? lo : lo + 1) / 10; }
  return Number(x.toFixed(1));
}
const daysBetween = (now, t) => (t == null ? null : round1((now - t) / 86_400_000));

/** 1 = 自分宛て、2 = 自分のチーム宛て、0 = どちらでもない。 */
function mentions(body, me, teams) {
  const b = String(body ?? '').toLowerCase();
  if (new RegExp('@' + me.toLowerCase().replace(/[.*+?^${}()|[\]\\-]/g, '\\$&') + '(?![\\w-])').test(b)) return 1;
  return teams.some((t) => b.includes('@' + t.toLowerCase())) ? 2 : 0;
}

/**
 * pr: GraphQL の PullRequest。kind: review_request / own_pr / involved。me: 自分の login。teamSlugs: 自分のチームの slug。
 * now: epoch ミリ秒。preReviewOf(repo, number, headSha): 事前レビューのキャッシュの状態を返す関数（review_request だけ呼ぶ）。
 * teamNames: 自分のチームの「org/slug」（言及の見分けに使う）。
 */
export function prFacts(pr, kind, me, teamSlugs, now, preReviewOf = () => ({ status: 'miss' }), teamNames = []) {
  const mentionable = [...teamSlugs, ...teamNames];
  const head = pr.commits.nodes?.[0]?.commit ?? {};
  const headOid = head.oid ?? null, headAt = ts(head.committedDate);
  const ci = head.statusCheckRollup?.state ?? null; // SUCCESS / FAILURE / PENDING / ERROR / null
  const reviews = pr.reviews.nodes, threads = pr.reviewThreads.nodes, comments = pr.comments.nodes;

  // この PR での自分の最後の動き（レビュー、レビューコメント、コメント。自分の PR なら push も）
  // 書きかけで出していないレビュー（PENDING）には submittedAt が無い
  const myTimes = reviews.filter((r) => login(r.author) === me && r.submittedAt).map((r) => ts(r.submittedAt));
  myTimes.push(...comments.filter((c) => login(c.author) === me).map((c) => ts(c.createdAt)));
  for (const t of threads) myTimes.push(...t.comments.nodes.filter((c) => login(c.author) === me).map((c) => ts(c.createdAt)));
  if (kind === 'own_pr' && headAt != null) myTimes.push(headAt);
  const myLast = myTimes.length ? Math.max(...myTimes) : null;

  const latestBy = new Map();
  for (const r of reviews) {
    if (isBot(r.author) || login(r.author) === me) continue;
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) latestBy.set(login(r.author), r.state);
  }
  const who = (state) => [...latestBy].filter(([, v]) => v === state).map(([k]) => k).sort();
  const approvals = who('APPROVED'), changeRequesters = who('CHANGES_REQUESTED');

  const openThreads = [], awaitingMe = [];
  let botThreads = 0, lastThreadAt = null;
  for (const t of threads) {
    if (t.isResolved || !t.comments.nodes.length) continue;
    const last = t.comments.nodes[t.comments.nodes.length - 1];
    lastThreadAt = maxOf(lastThreadAt, last.createdAt);
    const entry = { path: t.path ?? null, last_by: login(last.author), last_at: last.createdAt, excerpt: trim(last.body), url: last.url ?? null, outdated: t.isOutdated };
    openThreads.push(entry);
    if (login(last.author) !== me) { if (isBot(last.author)) botThreads++; else awaitingMe.push(entry); }
  }

  const newComments = [];
  let pinged = false, teamMentioned = false, lastCommentAt = null;
  const note = (m) => { pinged ||= m === 1; teamMentioned ||= m === 2; };
  for (const c of comments) {
    const a = login(c.author);
    if (a === me || isBot(c.author)) continue;
    lastCommentAt = maxOf(lastCommentAt, c.createdAt);
    if (myLast != null && ts(c.createdAt) <= myLast) continue;
    note(mentions(c.body, me, mentionable));
    newComments.push({ by: a, at: c.createdAt, excerpt: trim(c.body), url: c.url ?? null });
  }
  for (const e of awaitingMe) note(mentions(e.excerpt, me, mentionable));

  const size = pr.additions + pr.deletions;
  const repo = pr.repository.nameWithOwner;
  const item = {
    kind,
    key: `${repo}#${pr.number}`,
    repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    head_sha: headOid,
    body_excerpt: Array.from(trim(pr.bodyText ?? '')).slice(0, 300).join(''),
    author: login(pr.author),
    author_is_bot: isBot(pr.author),
    draft: pr.isDraft,
    base: pr.baseRefName,
    head_ref: pr.headRefName,
    labels: pr.labels.nodes.map((l) => l.name),
    size: { additions: pr.additions, deletions: pr.deletions, files: pr.changedFiles },
    review_weight: size <= 60 && pr.changedFiles <= 3 ? 'light' : size <= 400 ? 'medium' : 'heavy',
    created_days_ago: daysBetween(now, ts(pr.createdAt)),
    updated_days_ago: daysBetween(now, ts(pr.updatedAt)),
    last_commit_days_ago: daysBetween(now, headAt),
    my_last_activity_days_ago: daysBetween(now, myLast),
    ci,
    mergeable: pr.mergeable,
    merge_state: pr.mergeStateStatus,
    review_decision: pr.reviewDecision,
    approved_by: approvals,
    changes_requested_by: changeRequesters,
    open_threads: openThreads.length,
    threads_awaiting_me: awaitingMe.slice(0, 8),
    bot_threads_pending: botThreads,
    new_comments_since_my_activity: newComments.slice(-5),
    last_human_comment_at: lastCommentAt,
    last_thread_comment_at: lastThreadAt,
    pinged,
    team_mentioned: teamMentioned,
    subscription: pr.viewerSubscription ?? null,
  };

  if (kind === 'own_pr') {
    item.pending_reviewers = pr.reviewRequests.nodes.map((rr) => { const r = rr.requestedReviewer ?? {}; return r.login || r.slug || r.__typename || null; });
    item.ready_to_merge = pr.reviewDecision === 'APPROVED' && (ci === 'SUCCESS' || ci === null) && pr.mergeable === 'MERGEABLE' && !pr.isDraft;
    item.waiting_for_review_days = !pr.isDraft && !approvals.length && !awaitingMe.length && !newComments.length ? item.last_commit_days_ago : null;
  } else if (kind === 'review_request') {
    let direct = false;
    const via = [];
    for (const rr of pr.reviewRequests.nodes) {
      const r = rr.requestedReviewer ?? {};
      if (r.__typename === 'User' && r.login === me) direct = true;
      else if (r.__typename === 'Team' && teamSlugs.includes(r.slug)) via.push(r.slug);
    }
    let reqAt = null;
    for (const ev of pr.timelineItems.nodes) {
      if (ev.__typename !== 'ReviewRequestedEvent') continue;
      const r = ev.requestedReviewer ?? {};
      if (r.login === me || teamSlugs.includes(r.slug)) reqAt = ts(ev.createdAt);
    }
    const mine = reviews.filter((r) => login(r.author) === me && ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'].includes(r.state));
    const myLatest = mine[mine.length - 1] ?? null;
    Object.assign(item, {
      requested_directly: direct,
      requested_via_teams: via,
      requested_days_ago: reqAt != null ? daysBetween(now, reqAt) : item.created_days_ago,
      my_last_review: myLatest?.state ?? null,
      pushed_since_my_review: !!(myLatest && headAt != null && ts(myLatest.submittedAt) < headAt),
      // 依頼の後に自分が最後に発言し（正式なレビューでなくコメントでも）、作者がその後に返事も push もしていない: 相手の番
      my_comment_unanswered: !!(myLast != null && (reqAt == null || myLast >= reqAt) && !(headAt != null && myLast < headAt) && !newComments.length && !awaitingMe.length),
      team_request_satisfied: !direct && pr.reviewDecision === 'APPROVED',
      approved_but_ci_failing: approvals.length > 0 && (ci === 'FAILURE' || ci === 'ERROR') && !pr.isDraft,
      pre_review: preReviewOf(repo, pr.number, headOid),
    });
    item.requested_at = isoSeconds(reqAt ?? ts(pr.createdAt));
  }

  // tags: ふつうは優先度を下げる事実（bot、draft、作者の番 …）。一覧には残し、どこまで下げるかは判断が決める
  const tags = [];
  if (item.author_is_bot) tags.push('bot_author');
  if (pr.isDraft && !awaitingMe.length && !newComments.length) tags.push('draft');
  if (kind === 'review_request') {
    if (item.requested_days_ago != null && item.requested_days_ago >= 30 && !pinged) tags.push('requested_30d_ago');
    if (((item.my_last_review && !item.pushed_since_my_review) || item.my_comment_unanswered) && !pinged) tags.push('waiting_on_author');
    if (item.team_request_satisfied && !item.approved_but_ci_failing) tags.push('team_request_satisfied');
  }
  if (kind === 'involved' && !pinged && !newComments.length) tags.push('no_new_activity');
  item.tags = tags;

  // quiet: 一覧にも判断にも出さず、件数だけ数える。ユーザーが「見ない」と決めたものに限る
  const quiet = [];
  // 他人の PR で、STALE_DAYS のあいだ更新が無く、自分への言及も無い: 置いておかれたもの。自分の PR はこの理由では隠さない
  if (kind !== 'own_pr' && (item.updated_days_ago || 0) >= STALE_DAYS && !pinged) quiet.push('stale');
  // レビュー依頼を受けると自動で subscribe される。他人の PR が UNSUBSCRIBED / IGNORED なのは、ユーザーが自分で通知を切ったということ
  if (kind !== 'own_pr' && ['UNSUBSCRIBED', 'IGNORED'].includes(item.subscription) && !pinged) quiet.push('unsubscribed');
  item.quiet = quiet;
  item.updated_at = isoSeconds(ts(pr.updatedAt));
  return item;
}

/** mute.txt を読む。1 行に OWNER/REPO#N か PR の URL。「 #」以降と # で始まる行はコメント。 */
export function parseMuted(text) {
  const keys = new Set();
  for (let line of String(text ?? '').split(/\r?\n/)) {
    line = line.split(' #')[0].trim();
    if (!line || line.startsWith('#')) continue;
    const m = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(line) ?? /^([^/\s]+\/[^/\s#]+)#(\d+)$/.exec(line);
    if (m) keys.add(`${m[1]}#${m[2]}`);
  }
  return keys;
}

/**
 * 集めた PR を、出力（標準出力に出す形）と、保存する形（state/last.json）にまとめる。
 * found: [{ kind, pr }]（review_request → own_pr → involved の順。同じ PR は先に見つかった kind で 1 回だけ）。
 */
export function assemble({ found, me, teams, now, muted = new Set(), org = null, kinds = KINDS, preReviewOf }) {
  const teamSlugs = teams.map((t) => t.split('/').slice(1).join('/'));
  const items = found.map(({ kind, pr }) => prFacts(pr, kind, me, teamSlugs, now, preReviewOf, teams));

  // 同じリポジトリで同じ依存を上げる bot の PR: 古い方は置き換えられている
  const bumps = new Map();
  for (const i of items) {
    const m = i.author_is_bot ? DEP_BUMP.exec(i.title) : null;
    if (!m) continue;
    const k = i.repo + '\0' + m[1].toLowerCase();
    (bumps.get(k) ?? bumps.set(k, []).get(k)).push(i);
  }
  for (const group of bumps.values()) {
    const newest = group.reduce((a, b) => ((b.created_days_ago || 0) < (a.created_days_ago || 0) ? b : a));
    for (const i of group) if (i !== newest) { i.superseded_by = newest.key; i.tags.push('superseded_bot_pr'); }
  }
  for (const i of items) if (muted.has(i.key)) i.quiet.push('muted');

  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  items.sort((a, b) => cmp(a.kind, b.kind) || (a.updated_days_ago || 0) - (b.updated_days_ago || 0));

  const hidden = new Set(items.filter((i) => i.quiet.length).map((i) => i.key));
  const rr = items.filter((i) => i.kind === 'review_request');
  const keys = (list) => list.map((i) => i.key);
  const pre = (i) => i.pre_review?.status;
  const LOW = ['bot_author', 'draft', 'requested_30d_ago', 'waiting_on_author'];
  const out = {
    generated_at: isoSeconds(now),
    viewer: me,
    teams,
    counts: Object.fromEntries(kinds.map((k) => [k, items.filter((i) => i.kind === k).length])),
    summary: {
      active: items.filter((i) => !i.quiet.length).length,
      quiet: items.filter((i) => i.quiet.length).length,
      muted: keys(items.filter((i) => i.quiet.includes('muted'))).sort(),
      unsubscribed: keys(items.filter((i) => i.quiet.includes('unsubscribed'))).sort(),
      stale: items.filter((i) => i.quiet.includes('stale')).length,
      stale_days: STALE_DAYS,
      bot_review_requests: rr.filter((i) => i.author_is_bot).length,
      bot_ci_failing: rr.filter((i) => i.author_is_bot && (i.ci === 'FAILURE' || i.ci === 'ERROR')).length,
      bot_conflicting: rr.filter((i) => i.author_is_bot && i.mergeable === 'CONFLICTING').length,
      bot_superseded: keys(rr.filter((i) => i.tags.includes('superseded_bot_pr'))),
      requested_30d_ago_human: rr.filter((i) => !i.author_is_bot && !i.quiet.length && i.tags.includes('requested_30d_ago')).length,
      team_request_satisfied: rr.filter((i) => i.team_request_satisfied).length,
      approved_but_ci_failing: keys(rr.filter((i) => i.approved_but_ci_failing && !hidden.has(i.key))),
      draft_review_requests: rr.filter((i) => i.draft).length,
      own_drafts: keys(items.filter((i) => i.kind === 'own_pr' && i.draft)),
      own_stale_drafts: keys(items.filter((i) => i.kind === 'own_pr' && i.draft && (i.updated_days_ago || 0) >= 14)),
      own_ready_to_merge: keys(items.filter((i) => i.ready_to_merge)),
      own_awaiting_my_reply: keys(items.filter((i) => i.kind === 'own_pr' && i.threads_awaiting_me.length)),
      pre_review_hit: keys(rr.filter((i) => !hidden.has(i.key) && pre(i) === 'hit')),
      pre_review_stale: keys(rr.filter((i) => !hidden.has(i.key) && pre(i) === 'stale')),
      // 新しく事前レビューを書く候補: 作者が人、draft でない、依頼から 30 日以内、自分の番
      pre_review_missing_active: keys(rr.filter((i) => !i.quiet.length && !LOW.some((t) => i.tags.includes(t)) && pre(i) === 'miss')),
    },
    items,
  };
  const snapshot = { generated_at: out.generated_at, scope: { org, kinds: [...kinds].sort() }, summary: out.summary, items };
  return { out, snapshot };
}

/** 標準出力用: quiet な item は要点だけにする（--all なら全部）。 */
export function compact(items) {
  const keep = ['kind', 'key', 'title', 'url', 'author', 'author_is_bot', 'draft', 'quiet', 'tags', 'review_weight',
    'requested_days_ago', 'updated_days_ago', 'ci', 'mergeable', 'pre_review', 'superseded_by'];
  return items.map((i) => (i.quiet.length ? Object.fromEntries(keep.filter((k) => k in i).map((k) => [k, i[k]])) : i));
}
