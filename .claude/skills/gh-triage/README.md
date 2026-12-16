# gh-triage

A Claude Code skill that collects GitHub review requests, your own PRs and mentions, decides the order to handle them in with a reason and a next action, and puts the result on Paddock.
For PRs you should review, a subagent writes "summary of the change, risk points, review weight" into a cache, and it opens from the Paddock row. It assumes a scheduled run every hour and re-judges every active item as of that moment each time (no comparison with the previous run). The chat reply is only a few lines.

```
gh-triage/
├── SKILL.md                     # steps and output format (read by Claude)
├── references/
│   ├── facts.md                 # how to read the returned facts, and the files in the cache directory
│   └── pre-review.md            # how to write a pre-review, checklist of risk points, instructions for the subagent
├── scripts/                     # Node (no dependencies)
│   ├── collect.mjs              # collects and saves the snapshot state/last.json (GraphQL, read-only)
│   ├── facts.mjs                # computes the facts per PR (used by collect.mjs)
│   ├── plan.mjs                 # checks Claude's plan and saves it to state/plan.json
│   ├── digest.mjs               # compresses one PR into pre-review material (weight, candidate risk points, compressed diff)
│   ├── pre-review.mjs           # pre-review cache (keyed by head SHA)
│   └── lib.mjs                  # shared parts (calling gh, writing, reading Paddock's receipt)
└── evals/                       # test cases in the claude plugin eval format
```

## How it connects to Paddock

This skill and Paddock are connected only by the files in the cache directory. The scripts send nothing to Paddock (there is no way to write items from outside Paddock). It works even when the network from the container to the host is closed.

`cacheDir` in `lib.mjs` decides the cache directory:

| Condition | Cache directory |
|---|---|
| `GH_TRIAGE_CACHE` is set | that |
| unset, inside Claude Code (`CLAUDECODE` is set) | `.cache/gh-triage` under the directory where Claude Code was started |
| unset, outside Claude Code (terminal, cron) | `~/.cache/gh-triage` |

"The directory where Claude Code was started" is the working directory of the Claude Code process itself (`/proc/$CLAUDE_PID/cwd`). Unlike Bash's working directory, it does not move when you `cd` along the way.
If `CLAUDE_PID` or `/proc` is missing (macOS, for example), the directory the script was run from is used instead (if you have `cd`'d, that is where it ends up).
When run in a container, what is shared with the host is usually the start directory, not home. Anything written to home is invisible to Paddock on the host.

- **skill → Paddock**: the scripts write `state/last.json`, `state/plan.json` and `pre-review/`. The gh-triage connector inside Paddock (`<paddock>/connectors/gh-triage/index.mjs`; it owns how rows are built) reads them every 5 seconds and turns them into rows.
  Write `"connectors": { "gh-triage": { "cache": "<path to the cache directory as seen from Paddock>" } }` in Paddock's config. If the skill runs in a container, put the cache directory in a folder shared with the host.
- **Paddock → skill**: every time it reads, the connector writes a receipt to `state/paddock.json` (`generated_at`: which collection it has read up to; `muted`: PRs muted on the page).
  `collect.mjs` makes `muted` quiet together with `mute.txt`, and `plan.mjs save` prints one line to stderr (in Japanese) saying whether Paddock has read this collection or has not yet (with the reason).

The scripts do not use Paddock's code, so the skill alone still works when copied elsewhere (into a plugin, for example).
Settings for how rows are built (`review` and so on; listed in the comment at the top of the connector) go in `connectors.gh-triage` in Paddock's config.

Previously, when a destination was passed in environment variables (`PADDOCK_SOCKET` / `PADDOCK_URL` and `PADDOCK_TOKEN`, `PADDOCK_HOME`), the scripts put the items into Paddock themselves. Paddock removed the ways to write items from outside, so this was removed too (2026-12-16).
Even if those environment variables are still set, the scripts send nothing and add nothing to stderr. `config.json` in the cache directory (the row-building settings of that time) is not read either.

## Usage

Talk to Claude Code like this.

- "Morning check. Review requests and my PRs: what do I start with today?"
- "Review requests are wearing me down, sort them out. No bots. Include the weight and the risky spots"
- "Any of my PRs where I haven't replied to comments?"

The scripts also work on their own (from this directory).

```bash
node scripts/collect.mjs | jq '.summary'                    # summary (also updates the facts in the cache directory)
node scripts/collect.mjs --no-save --all | jq '.items[] | select(.quiet == [])'   # look without saving
node scripts/plan.mjs show | jq '{based_on, matches_snapshot, items: (.items | length)}'   # the plan currently shown
node scripts/digest.mjs OWNER/REPO#N --no-diff | jq '{weight, risk_hints}'
node scripts/pre-review.mjs list
node scripts/pre-review.mjs show OWNER/REPO#N
node scripts/pre-review.mjs prune --days 30
```

Requirements: `gh` (authenticated with the `repo` and `read:org` scopes), Node 22.13 or later.

## Changing the output

Paddock's tests (`<paddock>/test/gh-triage.test.mjs`) verify that the same input gives the same output. The output for 18 made-up PRs (collection) and for 1 PR (the digest, `digest.mjs`) is recorded in `<paddock>/test/fixtures/gh-triage/`.
After changing a script, make `cd <paddock> && make test` pass. When you change the output on purpose, regenerate the recording and write here what changed.

Not in the recording (the tests compare without these): `updated_at` and `requested_at` in the facts (the timestamps themselves).

## Scheduled runs

All state (snapshot, plan, pre-reviews) is in the cache directory, and Paddock reads it from there.
It can be started by a local `/loop 1h /gh-triage`, a cloud scheduled run, or cron; pointing at the same cache directory makes it show on Paddock.
