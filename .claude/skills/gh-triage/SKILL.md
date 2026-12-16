---
name: gh-triage
description: Collects what is waiting on you on GitHub (review requests; comments, approvals, CI failures and conflicts on your own PRs; mentions), decides the order to handle it in with a reason and a next action for each, and puts the result on Paddock (a local board). For PRs you should review, a subagent writes a pre-review (summary of the change, risk points, weight) into a cache, and it opens from the Paddock row. Always use this when asked about unhandled GitHub work, priorities, the progress of your own PRs or review load, for example "Are review requests piling up?", "Check the state of my PRs", "What should I start with today?", "Check GitHub for anything I missed", "Any PRs where I haven't replied to comments?", "morning check", "periodic check", "update Paddock". Also meant to be called from /loop or a scheduled run. Not for reviewing one specific PR in depth (that is code-review).
argument-hint: "[--org ORG] [reviews only | my PRs only | show everything | no pre-reviews]"
---

# gh-triage: decide what to do now on GitHub and put it on Paddock

The goal is to turn scattered GitHub notifications into a list where what to do next is obvious at a glance.
**The list lives on Paddock** (http://paddock.localhost:7502). This skill writes the following three things to the cache directory (`$GH_TRIAGE_CACHE`; if unset, `.cache/gh-triage` under the directory where Claude Code was started), and Paddock's `gh-triage` connector turns them into rows:

- `state/last.json` … the facts the scripts collected (written by `collect.mjs`)
- `state/plan.json` … this skill's (Claude's) plan for each PR: urgency, kind of work, why, next action, order (written by `plan.mjs`)
- `pre-review/` … pre-reviews written by subagents (written by `pre-review.mjs`)

The only path to Paddock is the files in the cache directory. The scripts only write there, and Paddock reads the cache directory every few seconds and turns it into rows (there is no way to write items from outside Paddock).
This skill never calls Paddock's API or sends anything to Paddock itself.
The plan and the pre-review open in the row's details on Paddock (C-f). So do not copy the list or the pre-reviews into the chat. The chat reply is just the few lines in step 5.

**Write only per-PR rows.** Do not write board-wide instructions such as "start with A, then B" or a prose "summary" of counts, on Paddock or in the chat (the user decided they are not needed). Paddock shows the quiet counts straight from the facts.

No numeric scores. The scripts return facts (who is waiting on whom, CI, approvals, pushes, cache state), and Claude decides the priority by the principles in this document. There is no comparison with the previous run (no list of changes). Every run judges the whole picture as of that moment.

The scripts are in `scripts/` under this skill's base directory (`<skill-dir>/scripts/` below; they run on Node).

## Steps

### 1. Collect (leave it to the script)

Run `collect.mjs`. It fetches review requests, your own PRs and PRs you are involved in via GraphQL and saves a snapshot (`state/last.json`).

```bash
node <skill-dir>/scripts/collect.mjs > "$SCRATCH/triage.json"
```

- Takes 10–20 seconds (it searches for IDs first, then fetches details 10 at a time with 6 workers). A Bash timeout of 120000 is enough. On `HTTP 502` use `--page-size 5`; if you hit the rate limit use `--workers 2`.
- Reading order: `.summary` → items whose `quiet` is empty (active). Items with `quiet` are compressed, and the counts in `.summary` are enough for them. Field meanings are in `references/facts.md`.
- **Do not pass `--kind`.** A run with `--kind` does not save the snapshot (so that the whole of Paddock is not replaced by a part of it). Even when asked for "reviews only" or "my PRs only", collect everything, put the plan for everything on Paddock, and narrow only the chat reply to that scope. An org name in `$ARGUMENTS` becomes `--org`; "show everything" becomes `--all`. In scheduled runs, keep the arguments fixed.

### 2. Decide (from the facts)

Look at the facts of the items and order them by these principles.

- **Whatever keeps other people waiting comes first.** `threads_awaiting_me` on your own PRs (the last speaker is a human other than you), `new_comments_since_my_activity`, `pinged`, and on review requests `requested_directly` and `pushed_since_my_review` (re-review). These are stopping someone else's time.
- **The scripts do not know impact.** Read `body_excerpt` and raise fixes for production incidents, security work, and anything blocking a release. Lower a typo fix even if its title is dramatic.
- **Bundle small things you can finish alone, and do them first.** `ready_to_merge`, reviews with `review_weight: light`, re-running CI. If it takes 5 minutes or less, group it as "while you're at it".
- **Do not mix review requests and your own PRs.** Think about priority across both using these principles, but Paddock draws them in separate sections by `kind` (`review_request` → review requests, `own_pr` → your PRs, `involved` → mentions). The order across sections is conveyed by urgency (`urgency`), so do not write it out separately in prose.
- **Do not show quiet items.** Quiet covers only what the user decided not to look at: `muted` (in mute.txt, or muted on Paddock) / `unsubscribed` (notifications turned off) / `stale` (someone else's PR, 60 days or more since the last update, not addressed to you by name; never set on your own PRs). Do not put them in the plan (Paddock shows the counts from the facts).
- **Items with `tags` are still listed; lower them by judgment.** `tags` are facts that lower priority: `bot_author` / `draft` / `requested_30d_ago` / `waiting_on_author` / `team_request_satisfied` / `superseded_bot_pr` / `no_new_activity`. These are active too, so put all of them in the plan. Normally make them `later` and write briefly in `why` what the tag means ("dependabot, CI passing. OK to merge", "draft, author still working", "I already reviewed; author's turn", "team request, someone else already approved", "replaced by a newer bump; close candidate"). Even for review requests that need no `next`, include something like "merge it / recommend closing" in why for bot PRs. The exception is an item that is quiet but `approved_but_ci_failing` (approved yet CI is failing; `.summary.approved_but_ci_failing`): it could be merged while broken yet has no row on Paddock, so add the PR link and one line to the chat reply.
- **Mute PRs the user says not to look at.** When the user says "I don't need to see this" or "ignore it" about a PR, append it to `$GH_TRIAGE_CACHE/mute.txt`, one per line (`OWNER/REPO#N` or the PR URL; what follows a `#` is a comment). From the next run it becomes `quiet: muted` and no longer appears in the list. If a reason was given, keep it in the trailing comment. Do not run the pre-review subagent for it either. For PRs the user muted on the Paddock page (`m`), Paddock writes them back to the cache directory and `collect.mjs` reads that and treats them the same way (no need to copy them into mute.txt).
- **PRs you unsubscribed from on GitHub get the same treatment.** GitHub subscribes you automatically when a review request arrives, so if `viewerSubscription` on someone else's PR is `UNSUBSCRIBED` / `IGNORED`, treat it as the user having turned notifications off themselves. It becomes `quiet: unsubscribed`: not listed, no pre-review. But PRs where you were mentioned by name (`pinged`) are shown. This does not apply to your own PRs.
- **A request where you spoke last and got no answer is the other side's turn.** After you submitted a review on a review request, or asked a question in an ordinary comment, if the author has neither replied nor pushed, it gets `tags: waiting_on_author`. It is not your turn to look, so make it `later` and do not rank it high as something to review. The tag goes away when the other side replies, pushes, re-requests, or addresses you by name (`pinged`).
- **For a request older than 30 days, the action is "ask whether it is still needed", not "review".** It gets `tags: requested_30d_ago`. Once the last update is more than 60 days old it is hidden as `stale`, so what stays in the list is requests that are old but recently active. Say so in why ("requested 45 days ago, updated 3 days ago"); if it is moving, you may treat it as a normal review target.
- Read `excerpt`, tell whether answering a question is enough or a code change is needed, and make the next action concrete. Not "reply" but "answer bob's 'is this dev-only and unneeded later?'".
- You may verify only the top 2–3 of your active own PRs with `gh pr checks` or `gh pr view --comments`. Do not extend this to all of them. These verification calls are independent of each other, so issue them in the same turn as launching the step 3 subagents instead of waiting for them one by one.

### 3. Pre-reviews for PRs to review (subagents + cache)

Targets are active review requests whose author is a human, that are not drafts, were requested within 30 days, and are not the author's turn (`pre_review_missing_active` is already filtered by these conditions). Paddock opens what is in the cache (hit / stale) in the row's details (C-f), so for a hit there is nothing to do in this step (read it only when the plan needs it). Have subagents write at most 5 new ones per run (prefer direct requests, new requests, and ones that were pushed to). The format and the instructions for the subagent are in `references/pre-review.md`.

1. For the ones you will write this time among `.summary.pre_review_stale` (pushed to) and `pre_review_missing_active`, do not write them yourself even if there is only one: launch **1 PR = 1 subagent**, all in the same turn. The subagent reads the material with `digest.mjs`, writes, saves with `pre-review.mjs save`, and returns only the body. For a stale one, pass the previous path and have it update only the difference.
2. If a returned body was not saved, save it yourself with `pre-review.mjs save --file`. Do not paste it into the chat.
3. Use the pre-review's weight and risk points as material for `why` in step 4 (about as much as "weight medium; JWKS cache expiry looks risky").

In scheduled runs too, refresh stale ones with subagents in that same run. The cache stays current even when nobody is watching, and the latest shows up when it is opened on Paddock. When told "no pre-reviews", skip this step.

### 4. Put it on Paddock (plan.json)

Write the plan as JSON and save it with `plan.mjs save`. plan.mjs checks it against `last.json`, and if it does not pass, it does not save and prints the reasons (fix and run again).

```bash
node <skill-dir>/scripts/plan.mjs save --file "$SCRATCH/plan.json"
```

```json
{
  "items": [
    {"key": "acme/api#101", "urgency": "now",
     "why": "Requested directly by alice. Fixes a bug that returned 200 with an empty body 5 times in 30 days in production. Weight medium (about 15 min); handlers not checking ctx.Done() looks risky"},
    {"key": "acme/infra#3041", "urgency": "now", "label": "返信",
     "why": "bob asked about schema permissions 1.4 days ago. CI is also failing",
     "next": "Reply that it is dev-only and will be removed later, if that is the policy, then re-run CI"},
    {"key": "acme/api#967", "urgency": "today", "label": "マージ",
     "why": "Approved by carol, CI passing. BEHIND", "next": "Update the branch and merge"}
  ]
}
```

- Put **every active item** in `items` (plan.mjs stops if any is missing). Do not cut by count. Do not include quiet ones.
- The array order becomes the order within each section on Paddock. Order each section most urgent first (the order across sections does not matter).
- `urgency`: `now` (right now) / `today` (by the end of today) / `later` (when there is time). At most 3 `now` across all sections.
- `label` (own PRs only, required): `返信` (reply: `threads_awaiting_me` / new comments), `修正` (fix: changes requested, CI failure, conflict), `マージ` (merge: `ready_to_merge`), `レビュー待ち` (awaiting review: `waiting_for_review_days` is 2 or more; remind or assign). The value is one of these four strings exactly (plan.mjs checks it). When several apply, pick one in the order of who is being kept waiting (`返信` → `修正` → `マージ` → `レビュー待ち`).
- `why` carries names and numbers (days elapsed, number of unresolved threads, CI state). For review requests, also the weight and the gist of the pre-review in one phrase. It shows on one line in the Paddock row, so put what matters first.
- `next` (required for own PRs and mentions) starts with a verb. For review requests the next action is always "review", so do not write it.
- The only thing allowed at the top level is `items`. There is no field for board-wide instructions or a summary (plan.mjs drops them if written).
- At the end, `plan.mjs save` prints one line to stderr (in Japanese) saying whether it reached Paddock (known from the receipt `state/paddock.json` that Paddock writes into the cache directory). If the line says Paddock has read this collection, it arrived.
  If it says Paddock has not read this collection yet (with the reason in parentheses), the save is done but nothing shows on the page. Do not retry; put that line in the step 5 reply
  (the cause is on Paddock's side: not running, the cache directory path in its config is wrong, and so on. The reason is in that line).

### 5. Chat reply (a few lines)

The list is on Paddock, so do not copy it into the chat. Reply with only this:

```
Updated Paddock (collected 10:00, 23 active).
Pre-reviews: 1 new, 1 updated
```

- Do not write instructions such as "what to start with" or "today, in this order", or a summary of the bot / draft / neglected counts.
- Only when there is a PR that is quiet but `approved_but_ci_failing`, add one line with its link (because it has no row on Paddock).
- For a question narrowed to a scope ("my PRs only", "any I haven't replied to?"), update Paddock with everything, then add just the answer to what was asked, in a few lines with URLs.
- When collecting or saving failed, or the plan on Paddock was left stale, say so clearly. When the output says Paddock has not read it yet, replace the first line with "Updated the cache directory (not on Paddock: …)".
- A follow-up suggestion is optional and one line only ("Draft the reply for 3041?", "Review 101 in depth with `/code-review`?"). Do not write one in scheduled runs.

## Prerequisites and constraints

- `gh auth status` must pass. If it fails, relay the error as is, point to `gh auth login`, and stop. Node 22.13 or later (same as Paddock).
- Read-only toward GitHub. No posting comments, approving or merging. Doing any of that needs a separate instruction from the user.
- The scripts decide the cache directory: `GH_TRIAGE_CACHE` if set, otherwise `.cache/gh-triage` under the directory where Claude Code was started (the start directory, even if you `cd` along the way; `$GH_TRIAGE_CACHE` in this document means this location).
  When you write `mute.txt` yourself, write it to the same place (the path appears in the line `plan.mjs save` prints when it saves, and in `dir` of `pre-review.mjs status`). Do not change it to another place such as home (`~/.cache`)
  (in a container, what is shared with the host is usually the start directory, not home. Paddock reads the cache directory from the host side).
- Write only under `$GH_TRIAGE_CACHE` (snapshot, plan, pre-review cache, mute.txt). Send nothing to Paddock (there is no way to write items from outside Paddock; Paddock reads the cache directory).
  Do not build another path to Paddock yourself (sending over HTTP, for example).
- The steps are the same even when Paddock is not running (the cache directory can still be written). If told it cannot be seen, point to starting Paddock (`make serve` on the machine where Paddock lives) and
  to whether `connectors.gh-triage.cache` in Paddock's config points at this cache directory (as a path seen from Paddock's side).
- How scheduled runs are started (local `/loop 1h`, a cloud scheduled run, cron) is decided separately. Whichever is used, pointing `GH_TRIAGE_CACHE` at the same place makes it show on Paddock.
- Write `why`, `next`, pre-reviews and the chat reply in the language the user is using.
