// gh-triage skill（.claude/skills/gh-triage/）が置き場に書いた事実（state/last.json）・判断（state/plan.json）・事前レビュー（pre-review/）を、行にして入れる connector。
// GitHub を見に行くのも判断するのも skill。ここは置き場にあるものを行に直すだけ。
//
// 決めたこと:
// 1. source は gh-triage。置き場には今の全件があるので snapshot。同じ内容なら送らない（最後に入れた時刻 ≒ 最後に収集・判断した時刻になる）。
// 2. 触るのは置き場のファイルだけ。読むのは上の 3 つで、書くのは state/paddock.json の 1 つ:
//    中身が最後に変わった時刻（read_at）、どの収集まで読んだか（generated_at）、画面で「見ない」にされた PR（muted）。
//    skill は、次の収集で muted を quiet にし、判断を保存するときに「Paddock が読んでいるか」をここから言う。
// 3. key は OWNER/REPO#N（PR が開いているあいだ変わらない）。
// 4. 節（group: Pull requests、pos 200 番台）: レビュー依頼 → 自分の PR → メンション。
//    節の中は、判断があればその順（やる順）。判断の後に出てきた PR はその後ろに、事実からの順で（直接の依頼が先・依頼が新しい順 / 返信 → 修正 → マージ → レビュー待ち）。
// 5. 1 行: name = repo#N、title = PR の題、tags = 急ぎ度（今すぐ / 今日中 / 余裕があれば）と自分の PR のラベル。判断が無ければ「直接」か、事実から決めたラベル。
//    summary = 「なぜ → 次の一手」。判断が無ければ事実（作者、直接依頼かチーム経由か、返信待ちスレッドの数 …）。
//    badges = 優先度を下げる事実（bot、作者の番 …）、CI、approve / draft、重さ、事前レビューの有無。at = PR が最後に更新された時刻。
//    details = 判断（なぜ・次の一手）、事前レビュー、状況（作者・ブランチ・approve・返信待ちスレッドと新しいコメントの抜粋）。
// 6. hidden: 収集が quiet にしたもの（stale / unsubscribed / muted）。件数だけ出る。
//    revision = head の SHA・最後のコメントの時刻・レビューの結論。push・コメント・approve があると「済み」「後で」から戻る。
//    操作: 設定に review があれば、レビュー依頼に「レビューを始める」（herdr.launch。必ず確認が入る）。
import { readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defineConnector } from '../../sdk/index.mjs';

export const SOURCE = 'gh-triage';
// 置き場と読み方は gh-triage skill（.claude/skills/gh-triage/scripts/lib.mjs）と同じ。connector が skill の置き場所に頼らないよう、ここにも書く
const cacheDir = (env = process.env) => env.GH_TRIAGE_CACHE || path.join(os.homedir(), '.cache', 'gh-triage');
const readJsonOr = async (file, fallback) => { try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } };
const GROUP = 'Pull requests';
export const SECTIONS = [
  { id: 'review', title: 'Review requests', headline: true },
  { id: 'own', title: 'My PRs', headline: true },
  { id: 'involved', title: 'Mentions' },
].map((s, n) => ({ ...s, group: GROUP, pos: 200 + n }));
const SECTION_OF = { review_request: 'review', own_pr: 'own', involved: 'involved' };
const URGENCY = { now: { text: 'Now', tone: 'bad' }, today: { text: 'Today', tone: 'warn' }, later: { text: 'When free', tone: 'dim' } };
const LOW = { bot_author: 'bot', requested_30d_ago: 'requested 30+ days ago', waiting_on_author: "author's turn", team_request_satisfied: 'team covered', superseded_bot_pr: 'superseded', no_new_activity: 'no new activity' };
const OWN_LABEL = { 返信: 'Reply', 修正: 'Fix', マージ: 'Merge', レビュー待ち: 'Awaiting review' };
const MD_MAX = 250 * 1024;

const cut = (s, n) => { const c = Array.from(String(s)); return c.length > n ? c.slice(0, n - 1).join('') + '…' : String(s); };
const fill = (tpl, i) => String(tpl).replace(/\{(url|key|owner|repo|number)\}/g, (_, k) => ({ url: i.url, key: i.key, owner: i.repo.split('/')[0], repo: i.repo.split('/')[1], number: i.number })[k]);

function ownLabel(i) {
  if (i.threads_awaiting_me?.length) return ['Reply', 0];
  if (i.changes_requested_by?.length || i.ci === 'FAILURE' || i.mergeable === 'CONFLICTING') return ['Fix', 1];
  if (i.ready_to_merge) return ['Merge', 2];
  if (i.waiting_for_review_days >= 2) return ['Awaiting review', 3];
  return ['', 4];
}

function factual(i) {
  if (i.kind === 'review_request') return [i.author, i.requested_directly ? 'direct request' : (i.requested_via_teams ?? []).join(','), i.pushed_since_my_review ? 'pushed since my review' : ''];
  if (i.kind === 'own_pr') return [
    i.threads_awaiting_me?.length ? `threads awaiting reply: ${i.threads_awaiting_me.length}` : '', i.approved_by?.length ? 'approve: ' + i.approved_by.join(',') : '',
    i.pending_reviewers?.length ? 'waiting on: ' + i.pending_reviewers.join(',') : '', i.mergeable === 'CONFLICTING' ? 'conflict' : ''];
  return [i.author];
}

function badges(i, pre) {
  const out = (i.tags ?? []).filter((t) => LOW[t]).map((t) => ({ text: LOW[t], tone: 'dim' }));
  if (i.ci === 'SUCCESS') out.push({ text: 'CI ok', tone: 'ok' });
  else if (i.ci === 'FAILURE' || i.ci === 'ERROR') out.push({ text: 'CI failed', tone: 'bad' });
  else if (i.ci) out.push({ text: 'CI ' + i.ci.toLowerCase(), tone: 'dim' });
  if (i.draft) out.push({ text: 'draft', tone: 'dim' });
  else if (i.review_decision === 'APPROVED') out.push({ text: 'approved', tone: 'ok' });
  else if (i.review_decision === 'CHANGES_REQUESTED') out.push({ text: 'changes requested', tone: 'bad' });
  if (i.review_weight) out.push(i.review_weight);
  if (pre) out.push(pre.status === 'stale' ? { text: 'Pre-review (stale)', tone: 'warn' } : 'Pre-review');
  return out;
}

function statusMd(i) {
  const link = (u) => (/^https:\/\//.test(u ?? '') ? ` [open](${u})` : '');
  const lines = [
    `- **Author** ${i.author}${i.author_is_bot ? ' (bot)' : ''} · ${i.base} ← ${i.head_ref ?? '?'} · +${i.size?.additions ?? 0} −${i.size?.deletions ?? 0} (${i.size?.files ?? 0} files)`,
    i.kind === 'review_request' ? `- **Requested** ${i.requested_directly ? 'direct' : 'team ' + (i.requested_via_teams ?? []).join(',')}${i.requested_at ? ' · ' + i.requested_at.slice(0, 10) : ''}${i.my_last_review ? ' · my last review: ' + i.my_last_review.toLowerCase() : ''}` : '',
    i.approved_by?.length ? `- **approve** ${i.approved_by.join(', ')}` : '',
    i.changes_requested_by?.length ? `- **changes requested** ${i.changes_requested_by.join(', ')}` : '',
    i.pending_reviewers?.length ? `- **Awaiting review from** ${i.pending_reviewers.join(', ')}` : '',
    i.mergeable === 'CONFLICTING' ? '- **Has conflicts**' : '',
    ...(i.threads_awaiting_me ?? []).slice(0, 5).map((t) => `- **Awaiting reply** ${t.path ?? ''} ${t.last_by}: ${t.excerpt}${link(t.url)}`),
    ...(i.new_comments_since_my_activity ?? []).slice(-3).map((c) => `- **New comment** ${c.by}: ${c.excerpt}${link(c.url)}`),
  ];
  return lines.filter(Boolean).join('\n');
}

export function toSnapshot(last, plan, { preReviews = {}, config = {} } = {}) {
  const planOf = new Map((plan?.items ?? []).map((e, n) => [e.key, { ...e, pos: n }]));
  const generated = Date.parse(last.generated_at);
  const byPlan = (fallback) => (a, b) => {
    const q = (a.quiet.length ? 1 : 0) - (b.quiet.length ? 1 : 0);
    const x = planOf.get(a.key)?.pos, y = planOf.get(b.key)?.pos;
    return q || (x != null && y != null ? x - y : x != null ? -1 : y != null ? 1 : fallback(a, b));
  };
  const of = (kind) => last.items.filter((i) => i.kind === kind);
  const ordered = [
    ...of('review_request').sort(byPlan((a, b) => (Number(!!b.requested_directly) - Number(!!a.requested_directly)) || ((a.requested_days_ago ?? 0) - (b.requested_days_ago ?? 0)))),
    ...of('own_pr').sort(byPlan((a, b) => ownLabel(a)[1] - ownLabel(b)[1])),
    ...of('involved').sort(byPlan(() => 0)),
  ];

  const items = ordered.map((i) => {
    const p = planOf.get(i.key), pre = preReviews[i.key];
    const lead = i.kind === 'review_request' ? (i.requested_directly ? 'Direct' : '') : i.kind === 'own_pr' ? ownLabel(i)[0] : '';
    const details = [];
    if (p) details.push({ name: 'plan', title: 'Plan', md: `**Why** ${p.why}` + (p.next ? `\n\n**Next** ${p.next}` : '') });
    if (pre) details.push({
      name: 'pre-review', title: pre.status === 'stale' ? 'Pre-review (stale)' : 'Pre-review',
      md: cut((pre.status === 'stale' ? `**This pre-review is stale** (written for commit ${String(pre.sha).slice(0, 7)}; new commits since)\n\n` : '') + pre.md, MD_MAX),
    });
    details.push({ name: 'status', title: 'Status', md: statusMd(i) });
    const r = config.review;
    return {
      key: i.key,
      section: SECTION_OF[i.kind],
      name: cut(i.key.replace(/^[^/]+\//, ''), 120),
      title: cut(i.title, 500),
      url: i.url,
      tags: p ? [URGENCY[p.urgency], OWN_LABEL[p.label] ?? p.label].filter(Boolean) : lead ? [lead] : [],
      summary: cut(p ? p.why + (p.next ? ' → ' + p.next : '') : factual(i).filter(Boolean).join(' · '), 2000),
      badges: badges(i, pre),
      at: i.updated_at ? Date.parse(i.updated_at) : i.updated_days_ago != null ? Math.round(generated - i.updated_days_ago * 86_400_000) : undefined,
      revision: [i.head_sha, i.last_human_comment_at, i.last_thread_comment_at, i.review_decision].map((v) => v ?? '').join('|'),
      hidden: i.quiet[0],
      details,
      actions: r?.template && i.kind === 'review_request' && !i.quiet.length ? [{
        id: 'review', label: 'Start review', type: 'herdr.launch', confirm: true,
        params: { template: r.template, ...(r.cwd ? { cwd: fill(r.cwd, i) } : {}) },
        fields: [{ name: 'task', label: 'prompt', value: fill(r.task ?? '/code-review {url}', i), multiline: true, required: true }],
      }] : [],
    };
  });

  const active = last.items.some((i) => !i.quiet.length);
  const note = !active ? null
    : !plan ? 'No gh-triage plan yet (run gh-triage to add urgency, why and next)'
      : plan.based_on !== last.generated_at ? 'The plan is for the previous collection. PRs that appeared since have no plan' : null;
  return {
    source: { title: GROUP, pos: 200, note, ...(config.expectEverySec ? { expect_every_sec: config.expectEverySec } : {}) },
    sections: SECTIONS,
    items,
  };
}

export async function loadState(cache) {
  const file = path.join(cache, 'state', 'last.json');
  const last = await readJsonOr(file, null);
  if (!last) throw new Error(`${file} not found (gh-triage has not collected yet, or this is the wrong cache directory. Inside Paddock, set connectors.gh-triage.cache to the cache directory)`);
  const plan = await readJsonOr(path.join(cache, 'state', 'plan.json'), null);
  const preReviews = {};
  await Promise.all(last.items.filter((i) => i.kind === 'review_request' && !i.quiet.length).map(async (i) => {
    const m = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(i.key);
    if (!m || m[1].startsWith('.') || m[2].startsWith('.')) return;
    const dir = path.join(cache, 'pre-review', m[1], m[2], m[3]);
    const meta = await readJsonOr(path.join(dir, 'meta.json'), null).catch(() => null);
    if (!/^[0-9a-f]{7,40}$/.test(meta?.head_sha ?? '')) return;
    const md = await readFile(path.join(dir, meta.head_sha + '.md'), 'utf8').catch(() => null);
    if (md != null) preReviews[i.key] = { md, sha: meta.head_sha, status: meta.head_sha === i.head_sha ? 'hit' : 'stale' };
  }));
  return { last, plan, preReviews };
}

async function writeReceipt(cache, receipt) {
  const file = path.join(cache, 'state', 'paddock.json');
  await writeFile(file + '.tmp', JSON.stringify(receipt, null, 1) + '\n');
  await rename(file + '.tmp', file);
}

export default defineConnector({
  source: SOURCE,
  title: GROUP,

  async start(ctx) {
    let sent = null, noted = null, complained = null;
    ctx.every(ctx.config.intervalSec ?? 5, async () => {
      const raw = ctx.config.cache;
      const cache = raw ? (raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw) : cacheDir();
      const { last, plan, preReviews } = await loadState(cache);
      const snap = toSnapshot(last, plan, { preReviews, config: ctx.config });
      const text = JSON.stringify(snap);
      if (text !== sent) {
        await ctx.paddock.snapshot(snap);
        sent = text;
      }

      const muted = (await ctx.paddock.items({ user_status: 'muted' })).map((i) => i.key).sort();
      const note = JSON.stringify({ generated_at: last.generated_at, muted });
      if (note === noted) return;
      try {
        await writeReceipt(cache, { read_at: new Date().toISOString(), generated_at: last.generated_at, muted });
        noted = note;
        complained = null;
      } catch (e) {
        if (complained !== e.message) ctx.log('cannot write state/paddock.json (the skill will not learn which PRs are muted or what Paddock has read):', e.message);
        complained = e.message;
      }
    });
  },
});
