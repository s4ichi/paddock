# gh-triage

A skill for Claude Code and Codex that collects GitHub review requests, your own PRs and mentions, decides the order to handle them in with a reason and a next action, and puts the result on Paddock.
For PRs you should review, a subagent writes "summary of the change, risk points, review weight" into a cache, and it opens from the Paddock row.

```
gh-triage/
├── SKILL.md                     # steps and output format
├── references/
│   ├── facts.md                 # how to read the returned facts, and the files in the cache directory
│   └── pre-review.md            # how to write a pre-review, checklist of risk points, instructions for the subagent
├── scripts/                     # Node (no dependencies)
│   ├── collect.mjs              # collects and saves the snapshot state/last.json (GraphQL, read-only)
│   ├── facts.mjs                # computes the facts per PR (used by collect.mjs)
│   ├── plan.mjs                 # checks the triage plan and saves it to state/plan.json
│   ├── digest.mjs               # compresses one PR into pre-review material (weight, candidate risk points, compressed diff)
│   ├── pre-review.mjs           # pre-review cache (keyed by head SHA)
│   └── lib.mjs                  # shared parts (calling gh, writing, reading Paddock's receipt)
└── evals/                       # test cases in the claude plugin eval format
```

## The cache directory

This skill and Paddock share only the files in the cache directory. Which files go each way is in `<paddock>/docs/gh-triage.md`.
The scripts do not use Paddock's code, so the skill still works when copied elsewhere (into a plugin, for example).

The skill uses the configured Paddock cache when available. For direct script invocations, `cacheDir` in `lib.mjs` uses these defaults:

| Condition | Cache directory |
|---|---|
| `GH_TRIAGE_CACHE` is set | that |
| unset, inside Claude Code (`CLAUDECODE` is set) | `.cache/gh-triage` under the directory where Claude Code was started |
| unset, outside Claude Code (Codex, terminal, cron) | `~/.cache/gh-triage` |

"The directory where Claude Code was started" is the working directory of the Claude Code process itself (`/proc/$CLAUDE_PID/cwd`). Unlike Bash's working directory, it does not move when you `cd` along the way.
If `CLAUDE_PID` or `/proc` is missing (macOS, for example), the scripts use the directory they were run from.
In a container, the host usually shares the start directory, not home. Paddock on the host cannot see anything written to home.

## Usage

Invoke `/gh-triage` in Claude Code or `$gh-triage` in Codex, or ask one of the following.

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
