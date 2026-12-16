# How to read the facts collect.mjs returns

There are no scores. Each field is a fact, and judgment follows the principles in SKILL.md.

## Top level

| Field | Meaning |
|---|---|
| `saved` | Whether the snapshot was saved (false with `--kind` / `--no-save`, and Paddock is not updated) |
| `summary` | Counts and lists. `active` / `quiet`, breakdown of bot requests, neglected for 30 days or more, team requests already handled, `approved_but_ci_failing`, your drafts / ready_to_merge / awaiting your reply, pre-review hit / stale / missing_active |
| `items[]` | Facts per PR. Full for items whose `quiet` is empty, compressed for quiet ones |

There is no comparison with the previous run. Each run returns only the facts as of that moment.

## Main fields of items

Common: `key` (`owner/repo#N`), `head_sha`, `body_excerpt` (300 characters), `author` / `author_is_bot`, `draft`, `size`, `review_weight` (light ≤60 lines and ≤3 files / medium ≤400 lines / heavy; digest.mjs refines it), `ci`, `mergeable`, `merge_state` (BEHIND and so on), `review_decision`, `approved_by`, `changes_requested_by`, `threads_awaiting_me[]` (path, last speaker, excerpt, URL), `bot_threads_pending`, `new_comments_since_my_activity[]`, `pinged`, `team_mentioned`, `updated_days_ago` / `updated_at` (last update: days ago / timestamp), `tags[]`, `quiet[]`.

own_pr: `pending_reviewers`, `ready_to_merge`, `waiting_for_review_days` (days since the last push when it is not a draft and has neither an approval nor a human comment; at 2 days or more, remind or assign).

review_request: `requested_directly`, `requested_via_teams`, `requested_days_ago` / `requested_at`, `my_last_review`, `pushed_since_my_review`, `team_request_satisfied`, `approved_but_ci_failing`, `pre_review` (status: hit / stale / miss, path, reviewed_at).

bot PR: `superseded_by` (a newer bump PR for the same dependency; the older one is a close candidate).

## Reasons for quiet (not listed; counts only)

| Reason | Meaning |
|---|---|
| `muted` | In mute.txt, or muted on the Paddock page (the latter is what Paddock wrote to `state/paddock.json`) |
| `unsubscribed` | Someone else's PR with notifications turned off (removed if you are addressed by name) |
| `stale` | Someone else's PR, 60 days (`STALE_DAYS`) or more since the last update, not addressed to you by name. Never set on your own PRs |

## tags (listed; facts that lower priority)

| tag | Meaning |
|---|---|
| `bot_author` | dependabot and the like |
| `draft` | A draft with no comments addressed to you |
| `requested_30d_ago` | 30 days or more since the request, no mention. "Ask whether it is still needed" |
| `waiting_on_author` | You already reviewed, and there has been no push or mention since |
| `team_request_satisfied` | Addressed to a team and already APPROVED (not set if CI is failing) |
| `superseded_bot_pr` | There is a newer bot PR for the same dependency |
| `no_new_activity` | involved, with no new comments or mentions |

Comments from bots (`[bot]`, dependabot, renovate, copilot, atlantis, sonar, codecov and so on) are excluded from the "keeping a person waiting" check. Bots are not waiting.

A mention of you (`pinged`) counts when what follows `@login` is not an alphanumeric, `_` or `-` (`@login` followed directly by non-ASCII text, such as a Japanese honorific, counts; `@login-bot` does not). A mention of a team (`team_mentioned`) looks at both `@slug` and `@org/slug`.

## Where state lives

`$GH_TRIAGE_CACHE` (if unset, `.cache/gh-triage` under the directory where Claude Code was started; `~/.cache/gh-triage` when run outside Claude Code)
- `state/last.json` … the latest snapshot (with scope and summary). The facts Paddock draws
- `state/plan.json` … Claude's plan (written by `plan.mjs save`; `based_on` is the `generated_at` of the last.json it corresponds to). The per-PR order, urgency, label, why and next action Paddock draws
- `pre-review/<owner>/<repo>/<n>/<sha>.md` + `meta.json` … pre-reviews
- `mute.txt` … PRs decided not to look at (one per line: `OWNER/REPO#N` or the PR URL; what follows a `#` is a comment)
- `state/paddock.json` … the receipt Paddock writes (the skill only reads it). `generated_at`: the collection Paddock has read; `muted`: PRs muted on the page; `read_at`: when the content last changed. If it does not exist, Paddock has not read this cache directory yet

Even if the way scheduled runs are started changes, sharing this location carries the state over, and it shows on Paddock too.
