# gh-triage

Shows the pull requests that are waiting on you: review requests, your own PRs and mentions, each with an urgency, the reason and the next action.

It comes in two parts that share one directory:

| Part | Where | What it does |
|---|---|---|
| skill | `.claude/skills/gh-triage/` | Runs in Claude Code. Collects facts from GitHub, has Claude make the plan (urgency, why, next action per PR) and prepares pre-reviews. Writes all of it to the cache directory |
| connector | `connectors/gh-triage/index.mjs` | Runs inside Paddock. Reads the cache directory every 5 seconds and turns it into rows |

```
skill                         cache directory                                     Paddock
collect / plan / pre-review ── writes ──▶ state/last.json, plan.json, pre-review/ ── reads ──▶ gh-triage connector
                            ◀── reads ─── state/paddock.json (receipt, muted PRs) ◀── writes ──
```

The files are the only link. The skill sends nothing to Paddock, so it can run in a container that has no network route to the host, as long as both see the same folder.

## Setup

1. **Choose a cache directory that both sides can see.** By default the skill uses `.cache/gh-triage` under the directory where Claude Code was started; in this repository that is `<repository>/.cache/gh-triage`, which is gitignored. Run outside Claude Code (a terminal, cron), the default is `~/.cache/gh-triage`.
   To use another place, set `GH_TRIAGE_CACHE` to an absolute path where the skill runs, for example in `.claude/settings.local.json`:

   ```json
   { "env": { "GH_TRIAGE_CACHE": "/path/to/shared/gh-triage" } }
   ```

2. **Point the connector at the same directory**, as the path seen from the machine Paddock runs on (it differs from the path inside a container):

   ```json
   { "connectors": { "gh-triage": { "cache": "/Users/me/src/paddock/.cache/gh-triage" } } }
   ```

3. **Run the skill.** Start Claude Code in this repository (or use `/add-dir <repository>` from another session) and run `/gh-triage`. It needs `gh` authenticated with the `repo` and `read:org` scopes, and Node 22.13 or later.

The other connector settings are in [configuration.md](configuration.md).

## Checking that it arrived

Each time the connector reads the cache directory, it writes a receipt to `state/paddock.json` saying which collection it has read. `plan.mjs save` looks at the receipt and prints one line to stderr: either Paddock has read this collection, or it has not read it yet.

If it has not, Paddock is not running or the path in step 2 points somewhere else (the page then says that `last.json` is missing).

## Muting

A PR muted on the page (`C-m`) is recorded in the receipt, and the next collection treats it as quiet: it is hidden and gets no pre-review. `mute.txt` in the cache directory does the same from the skill's side (one PR per line, as `OWNER/REPO#N` or the PR's URL).

## Files in the cache directory

| File | Written by | What it holds |
|---|---|---|
| `state/last.json` | `collect.mjs` | The facts of the latest collection |
| `state/plan.json` | `plan.mjs save` | Claude's plan for each active PR |
| `pre-review/` | `pre-review.mjs save` | Pre-reviews, keyed by head SHA |
| `mute.txt` | you, or the skill when asked | PRs to hide |
| `state/paddock.json` | the connector | The receipt: the collection it has read, and the PRs muted on the page |

How the skill works is in `.claude/skills/gh-triage/` (`SKILL.md` for the procedure, `README.md` for the scripts).
