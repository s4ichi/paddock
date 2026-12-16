// gh-triage が集めた事実（state/last.json）・判断（state/plan.json）・事前レビュー（pre-review/）を、Paddock の行にして入れる connector。
// GitHub を見に行くのも判断するのも gh-triage skill（.claude/skills/gh-triage/。スクリプトはその scripts/）。ここは、置き場にあるものを行に直して入れるだけ。
//
// skill から Paddock へ届く道は、置き場のファイルだけ（skill は Paddock に何も送らない。Paddock の外から書く口は無い）:
//   Paddock の config.json に "gh-triage": { "cache": "/path/to/.cache/gh-triage" }（Paddock の側から見た、置き場のパス）。
//   この connector が Paddock の中で数秒おきに読み、変わっていれば入れる。skill は置き場に書くだけ。
//   逆向きに state/paddock.json を書く: どの収集まで読んだか（generated_at）と、画面で「見ない」にされた PR（muted）。
//   skill は、次の収集で muted を quiet にし、判断を保存するときに「Paddock が読んでいるか」をここから言う。
//   skill がコンテナの中で動くなら、置き場を、コンテナとホストで共有しているフォルダに置く（skill の既定は、Claude Code を起動した場所の .cache/gh-triage）。
//
// 設定:
//   cache            置き場（既定: $GH_TRIAGE_CACHE、無ければ ~/.cache/gh-triage。先頭の ~/ はホームに直す）
//   intervalSec      置き場を読み直す間隔（既定 5）
//   expectEverySec   この間隔で収集されるはず、という秒数（例 3600）。2 倍たっても変わらなければ画面に「遅れている」と出る
//   review           { "template": "reviewer", "task": "/code-review {url}", "cwd": "/src/{repo}" }
//                    書くと、レビュー依頼の行に「レビューを始める」（herdr.launch）が付く。{url} {key} {owner} {repo} {number} が使える
//
// 決めたこと:
// 1. source は gh-triage。置き場には今の全件があるので snapshot。同じ内容なら送らない（最後に入れた時刻 ≒ 最後に収集・判断した時刻になる）。
// 2. 触るのは置き場のファイルだけ（読む。書くのは state/paddock.json の 1 つ）。Paddock の中で動く。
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
  { id: 'review', title: 'レビュー依頼', headline: true },
  { id: 'own', title: '自分の PR', headline: true },
  { id: 'involved', title: 'メンション' },
].map((s, n) => ({ ...s, group: GROUP, pos: 200 + n }));
const SECTION_OF = { review_request: 'review', own_pr: 'own', involved: 'involved' };
const URGENCY = { now: { text: '今すぐ', tone: 'bad' }, today: { text: '今日中', tone: 'warn' }, later: { text: '余裕があれば', tone: 'dim' } };
// 優先度を下げる事実（facts.mjs の tags）。draft は approve の欄に出すのでここには入れない
const LOW = { bot_author: 'bot', requested_30d_ago: '依頼 30 日超', waiting_on_author: '作者の番', team_request_satisfied: 'チームで充足', superseded_bot_pr: '置き換え済み', no_new_activity: '動きなし' };
const MD_MAX = 250 * 1024;

const cut = (s, n) => { const c = Array.from(String(s)); return c.length > n ? c.slice(0, n - 1).join('') + '…' : String(s); };
const fill = (tpl, i) => String(tpl).replace(/\{(url|key|owner|repo|number)\}/g, (_, k) => ({ url: i.url, key: i.key, owner: i.repo.split('/')[0], repo: i.repo.split('/')[1], number: i.number })[k]);

/** 判断が無い自分の PR に、事実から付けるラベルと並び順。 */
function ownLabel(i) {
  if (i.threads_awaiting_me?.length) return ['返信', 0];
  if (i.changes_requested_by?.length || i.ci === 'FAILURE' || i.mergeable === 'CONFLICTING') return ['修正', 1];
  if (i.ready_to_merge) return ['マージ', 2];
  if (i.waiting_for_review_days >= 2) return ['レビュー待ち', 3];
  return ['', 4];
}

/** 判断が無いときに summary に出す事実。 */
function factual(i) {
  if (i.kind === 'review_request') return [i.author, i.requested_directly ? '直接依頼' : (i.requested_via_teams ?? []).join(','), i.pushed_since_my_review ? 'レビュー後に push' : ''];
  if (i.kind === 'own_pr') return [
    i.threads_awaiting_me?.length ? `返信待ちスレッド ${i.threads_awaiting_me.length}` : '', i.approved_by?.length ? 'approve: ' + i.approved_by.join(',') : '',
    i.pending_reviewers?.length ? '待ち: ' + i.pending_reviewers.join(',') : '', i.mergeable === 'CONFLICTING' ? 'コンフリクト' : ''];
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
  if (pre) out.push(pre.status === 'stale' ? { text: '事前レビュー（古い）', tone: 'warn' } : '事前レビュー');
  return out;
}

/** 状況（C-f で開く）: 行には出さない事実。返信するときに要る抜粋とリンクを含む。 */
function statusMd(i) {
  const link = (u) => (/^https:\/\//.test(u ?? '') ? ` [開く](${u})` : '');
  const lines = [
    `- **作者** ${i.author}${i.author_is_bot ? '（bot）' : ''} · ${i.base} ← ${i.head_ref ?? '?'} · +${i.size?.additions ?? 0} −${i.size?.deletions ?? 0}（${i.size?.files ?? 0} files）`,
    i.kind === 'review_request' ? `- **依頼** ${i.requested_directly ? '直接' : 'チーム ' + (i.requested_via_teams ?? []).join(',')}${i.requested_at ? ' · ' + i.requested_at.slice(0, 10) : ''}${i.my_last_review ? ' · 自分の前回のレビュー: ' + i.my_last_review.toLowerCase() : ''}` : '',
    i.approved_by?.length ? `- **approve** ${i.approved_by.join(', ')}` : '',
    i.changes_requested_by?.length ? `- **changes requested** ${i.changes_requested_by.join(', ')}` : '',
    i.pending_reviewers?.length ? `- **レビュー待ちの相手** ${i.pending_reviewers.join(', ')}` : '',
    i.mergeable === 'CONFLICTING' ? '- **コンフリクトしている**' : '',
    ...(i.threads_awaiting_me ?? []).slice(0, 5).map((t) => `- **返信待ち** ${t.path ?? ''} ${t.last_by}: ${t.excerpt}${link(t.url)}`),
    ...(i.new_comments_since_my_activity ?? []).slice(-3).map((c) => `- **新しいコメント** ${c.by}: ${c.excerpt}${link(c.url)}`),
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * 事実・判断・事前レビューを snapshot に直す（純粋な関数）。
 * last: state/last.json、plan: state/plan.json か null、preReviews: { key: { md, sha, status } }、config: 上の設定。
 */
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
    const lead = i.kind === 'review_request' ? (i.requested_directly ? '直接' : '') : i.kind === 'own_pr' ? ownLabel(i)[0] : '';
    const details = [];
    if (p) details.push({ name: 'plan', title: '判断', md: `**なぜ** ${p.why}` + (p.next ? `\n\n**次の一手** ${p.next}` : '') });
    if (pre) details.push({
      name: 'pre-review', title: pre.status === 'stale' ? '事前レビュー（古い）' : '事前レビュー',
      md: cut((pre.status === 'stale' ? `**この事前レビューは古い**（commit ${String(pre.sha).slice(0, 7)} のもの。その後に push があった）\n\n` : '') + pre.md, MD_MAX),
    });
    details.push({ name: 'status', title: '状況', md: statusMd(i) });
    const r = config.review;
    return {
      key: i.key,
      section: SECTION_OF[i.kind],
      name: cut(i.key.replace(/^[^/]+\//, ''), 120),
      title: cut(i.title, 500),
      url: i.url,
      tags: p ? [URGENCY[p.urgency], p.label].filter(Boolean) : lead ? [lead] : [],
      summary: cut(p ? p.why + (p.next ? ' → ' + p.next : '') : factual(i).filter(Boolean).join(' · '), 2000),
      badges: badges(i, pre),
      // updated_at の無い last.json では、「何日前」から戻す
      at: i.updated_at ? Date.parse(i.updated_at) : i.updated_days_ago != null ? Math.round(generated - i.updated_days_ago * 86_400_000) : undefined,
      revision: [i.head_sha, i.last_human_comment_at, i.last_thread_comment_at, i.review_decision].map((v) => v ?? '').join('|'),
      hidden: i.quiet[0],
      details,
      actions: r?.template && i.kind === 'review_request' && !i.quiet.length ? [{
        id: 'review', label: 'レビューを始める', type: 'herdr.launch', confirm: true,
        params: { template: r.template, ...(r.cwd ? { cwd: fill(r.cwd, i) } : {}) },
        fields: [{ name: 'task', label: 'prompt', value: fill(r.task ?? '/code-review {url}', i), multiline: true, required: true }],
      }] : [],
    };
  });

  const active = last.items.some((i) => !i.quiet.length);
  const note = !active ? null
    : !plan ? 'gh-triage の判断がまだ無い（急ぎ度・なぜ・次の一手は gh-triage を実行すると付く）'
      : plan.based_on !== last.generated_at ? '判断は 1 つ前の収集に対するもの。その後に出てきた PR には判断が無い' : null;
  return {
    source: { title: GROUP, pos: 200, note, ...(config.expectEverySec ? { expect_every_sec: config.expectEverySec } : {}) },
    sections: SECTIONS,
    items,
  };
}

/** 置き場を読む（I/O）。事前レビューは、収集の後に書かれたものも拾えるよう、毎回キャッシュの側を見る。 */
export async function loadState(cache) {
  const file = path.join(cache, 'state', 'last.json');
  const last = await readJsonOr(file, null);
  if (!last) throw new Error(`${file} が無い（gh-triage の収集をまだ実行していないか、置き場が違う。Paddock の中で動かすなら connectors.gh-triage.cache に置き場を書く）`);
  const plan = await readJsonOr(path.join(cache, 'state', 'plan.json'), null);
  const preReviews = {};
  await Promise.all(last.items.filter((i) => i.kind === 'review_request' && !i.quiet.length).map(async (i) => {
    const m = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(i.key);
    if (!m || m[1].startsWith('.') || m[2].startsWith('.')) return;
    const dir = path.join(cache, 'pre-review', m[1], m[2], m[3]);
    const meta = await readJsonOr(path.join(dir, 'meta.json'), null).catch(() => null); // 書いている途中なら次の回で読める
    if (!/^[0-9a-f]{7,40}$/.test(meta?.head_sha ?? '')) return;
    const md = await readFile(path.join(dir, meta.head_sha + '.md'), 'utf8').catch(() => null);
    if (md != null) preReviews[i.key] = { md, sha: meta.head_sha, status: meta.head_sha === i.head_sha ? 'hit' : 'stale' };
  }));
  return { last, plan, preReviews };
}

/**
 * 読んだ控えを置き場に書く（Paddock → skill の向き）。中身が変わったときだけ書くので、read_at は「最後に中身が動いた時刻」になる。
 * 別名で書いてから置き換える（skill が書きかけを読まないように）。
 */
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
      if (text !== sent) { // 変わっていなければ送らない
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
        // 置き場に書けなくても（読み取り専用で共有している、など）行は出す。同じ理由を何度も言わない
        if (complained !== e.message) ctx.log('state/paddock.json を書けない（「見ない」と、読んだ控えが skill に伝わらない）:', e.message);
        complained = e.message;
      }
    });
  },
});
