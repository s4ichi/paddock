# Paddock design

Status (2026-12-14): the core, the SDK, the page and four connectors (herdr, gh-triage, Logseq, demo) are implemented.
For gh-triage, the skill that collects and plans (`.claude/skills/gh-triage/`) is kept in this repository too. The Slack connector is not started.
On 2026-12-16 the way to write items from outside Paddock (token-authenticated HTTP and a Unix socket) was removed. Only connectors running inside Paddock put items in. The connector contract is in [connector.md](connector.md) (it is not repeated here).

## Goals

- Paddock does not interpret information. It lays out what it is given, as given.
- Paddock is a web app that runs locally. It is written in Node and keeps its data in SQLite.
- Items are put in and updated by connectors running inside Paddock. Things like gh-triage look at online information, collect it and write it to files; a connector reads those and updates Paddock (there is no way to write from outside Paddock; see "Decisions" below).
- State can be changed and actions triggered from the Paddock page (for example, starting a new herdr session with a prompt).
- TODOs are handled on the same screen, connected to Logseq notes and Slack logs.

## Decisions

| Decision | What it means |
|---|---|
| Everything is implemented in Node | Paddock and the connectors (the gh-triage collection too) are Node. No dependencies, Node 22.13 or later (the built-in `node:sqlite`) |
| Logseq is read from a configured path | It does not rely on the Logseq app or its HTTP API; it reads the Markdown in the folder given in the settings (`connectors.logseq.path`) |
| Connectors are added through a skill | The contract is in [connector.md](connector.md); the procedure and the criteria for writing one are in the `paddock-connector` skill. Logseq and Slack are written along those lines |
| Nothing in a container relies on a host port (2026-12-15) | What is unwanted is "the container and the host being connected by network". Things inside a container (the gh-triage skill, for example) write files into a folder shared with the host, and a connector inside Paddock reads them and puts them in. What Paddock returns (mutes, the receipt of what it read) is also files in the same folder |
| No way to write items from outside (2026-12-16) | Both the Unix socket (write-only; added the same day) and token-authenticated HTTP (`PADDOCK_URL`) were removed. So were the SDK's `connect()`, the CLI's `push` / `connector run` / `ping` / `token`, and the code with which the gh-triage skill put items in by itself. Only connectors running inside Paddock put items in; what is collected outside Paddock is written to files and read by a connector. HTTP serves the page only |

## Concept: reconciling "others put items in" with "Paddock fetches herdr itself"

Paddock is split into the **core** and **connectors**.

1. **Everything on the page is an item in the DB.** The page draws only the generic fields of an item (name, title, tags, summary, badges, details, actions). It has no branches such as "because it is a PR" or "because it is an agent".
2. **Only connectors write items.** One connector per source.
3. **Connectors run inside the Paddock process.** The ones listed under `connectors` in the settings are started, and they write using only the `paddock` object (`snapshot`, `patch`, …). There is no way to write from outside Paddock.

"Paddock does not go and fetch" is about the core; it is a connector that fetches herdr. Seen from the core, herdr and gh-triage are the same kind of thing: "someone who puts items in".
What a connector looks at by itself is a source readable from the same machine as Paddock (herdr, local files).
For everything else (things collected inside a container, things that need an LLM's judgment: gh-triage), the collecting side writes files into a shared folder and the connector reads those files.

```
                                             Paddock (Mac, one process)
                                           ┌────────────────────────────────────────────────────────┐
  ┌────────────────────────────┐           │  connectors                                            │
  │ container: gh-triage skill │           │  ┌───────────┐                                         │
  └─────────────┬──────────────┘           │  │ gh-triage │ ──▶ ingest ──▶ store (SQLite)           │
                │ reads and writes files   │  │ logseq    │                  │                      │
  ┌─────────────▼──────────────┐           │  │ herdr     │                  ▼                      │
  │ shared folder (cache dir)  │ ◀───────▶ │  └───────────┘         page (generic list)             │
  │ Logseq folder              │ ────────▶ │        ▲                        │                      │
  │ herdr (hc / herdr-app)     │ ◀───────▶ │        └──── commands ◀─────────┘ (actions)            │
  └────────────────────────────┘           │  HTTP /api/v1 … serves the page only (no item writes)  │
                                           └────────────────────────────────────────────────────────┘
   Nothing writes from outside Paddock. The only route from a container is files in the shared folder
```

Information has two owners.

- **What the connector owns**: the facts and how they are shown (title, state, tags, order, details, available actions). It is replaced wholesale on every write.
- **What the user owns**: done / snoozed / muted / pin / note. Only Paddock writes it; a connector can read it but cannot overwrite it.

Paddock keeps no diff against the previous state and sends no notifications. Instead, when a connector sets `revision` (a value that changes when the content moves), an item marked done or snoozed comes back to the list when it moves.

## Data (SQLite)

Only the Paddock process opens the DB. It lives on the local disk of the machine Paddock runs on (on macOS, `~/Library/Application Support/Paddock/`).
It is not put in a folder shared with a container (opening SQLite across a shared file system can corrupt it; only the single Paddock process opens it).

| Table | What it holds |
|---|---|
| `sources` | A source's title, order, expected update interval, time of the last write, reason for failure, and the actions for the whole source |
| `sections` | Sections (title, heading group, order, color) |
| `items` | One row per `source + key`. The content the connector wrote (as JSON), its hash, `revision`, the time it disappeared, and the user's status |
| `details` | The detail panes of each item (Markdown) |
| `commands` | Triggered actions and their results |
| `meta` | `rev` (a number that increases whenever what the page shows changes; the page refetches only when `rev` changes) |

- An item's content is kept as JSON, not split into columns. Paddock neither searches nor decides by content, so adding a field does not change the shape of the DB.
- Whether the same content arrived is decided by hash. If it is the same, nothing is written and the page is not redrawn.
- The DB can be rebuilt. Items come back when the connectors write them again. Only the user's status does not come back, so a backup is taken once a day (7 days are kept).
- Items are discarded 30 days after they disappear. Muted ones are kept (so that the same thing stays hidden when it comes again).
- When the shape of the DB changes, `PRAGMA user_version` is checked at startup and the migrations are applied in order.

## Who can do what

| | Read | Write items | Done, mute and so on | Trigger actions |
|---|---|---|---|---|
| Connector (inside the Paddock process; `connectors` in the settings) | Items of its own source | yes (its own source only) | no | no (it executes actions triggered from the page) |
| The page (HTTP, a page opened under an allowed Host name; changes need the custom header and the same origin) | yes | no | yes | yes |
| Anything else (arrives over HTTP but is not the page) | no | no | no | no |

Actions reach as far as starting a session on the Mac. The herdr API lets "anyone who can connect run anything", so Paddock narrows the entry.

- **Items cannot be written over HTTP (2026-12-16).** Previously, writing from outside was possible through token-authenticated HTTP (writing, reading, receiving actions) and a Unix socket (writing only). Both were removed, and there is no token any more.
  A sender that still uses the former path is told that it was closed, as the reason of a 403 (the token's content is not looked at). `socket` / `tokenFile` left in the settings are not read; startup says they are not used.
- **Only the page (the user) can trigger actions.** A connector is the side that executes a triggered action and cannot trigger one itself. An action whose executing connector is not running in this Paddock fails immediately instead of waiting
  (previously it was left pending until an outside connector came to fetch it).
- **What a container is given goes no further than the shared folder.** What is written into the cache directory can decide, at most, the content of the items of the source of the connector that reads that directory (actions are "suggestions"). Other sources are out of reach.
- **However, that alone does not mean a container cannot reach Paddock (not addressed).** Depending on the VM's settings, a container can reach the host's loopback.
  Paddock tells the page apart only by headers (the Host name and `x-paddock`), so a process that sends the same headers is treated as the page and can set done and muted and run actions (`herdr.launch`) (it cannot write items).
  This check only keeps out other pages in the browser (it has not been tried by actually sending from a container).
  There are two ways to close it: drop traffic from the container to the host on the VM side (close the route), or require of the page, too, a secret the container cannot read (a one-time link and a cookie).
  Removing the way to write from outside leaves this hole open (closing it has been postponed; 2026-12-16).
- An action written on an item is a "suggestion" and never runs automatically. An action that the executing side declares as "always confirm" (`herdr.launch`) shows its content on the page for confirmation, regardless of what the item says.
- `herdr.launch` accepts only herdr template names. It does not accept arbitrary shell lines. The settings (`launch.templates`) can narrow which templates may be started.
- The only arguments that can be changed from the page are the ones the action declares as `fields`.
- "Open" hands the browser only destinations allowed in the settings (by default `github.com` and `slack.com`).

## Connectors

### herdr (implemented)

- Looks at `hc ls --json` and `herdr-app ls` every 3 seconds and turns agents into items (sections: needs you / done · unseen / working / idle).
- "The time it entered that state" is kept on the item, so the elapsed time survives a Paddock restart.
- Actions: `herdr.focus` (bring that terminal to the front), `herdr.launch` (start a new session from a template and a prompt; from `n`, or from an item's action).
- A terminal started from an item gets the label `paddock.item=<source>|<key>`, and that label ties it to the item. The PR's row shows "agent: working".
- Not connected to a real herdr (see "Not verified, and to be decided" below). It can later be switched to `events.subscribe` (change notifications).

### gh-triage (implemented)

The work is split: the collection command looks at GitHub, Claude in the skill makes the plan, and the connector turns the result into Paddock rows. Files in the cache directory connect them.
The collection command and the planning procedure are in the skill (`.claude/skills/gh-triage/`: `SKILL.md` and `scripts/`); how rows are built is in the connector (`connectors/gh-triage/index.mjs`).

```
collect.mjs ──▶ state/last.json ─────────────────────┐
(Claude's plan) ─ plan.mjs save ──▶ state/plan.json ─┼─▶ connector (index.mjs) ──▶ Paddock
(subagent) ─ pre-review.mjs save ──▶ pre-review/ ────┘
collect.mjs / plan.mjs save ◀── state/paddock.json (receipt, muted PRs) ◀── connector
```

- Every time, the connector puts in all PRs with facts, plan and pre-review layered together, using `snapshot` (`patch` is not used because the next `snapshot` would wipe it). If the content is the same, nothing is sent.
- The only route from the skill to Paddock is the cache directory. The connector reads it every few seconds inside Paddock, and the skill's scripts send nothing to Paddock. The reverse direction is the cache directory too (`state/paddock.json`).
  - History: a route where the scripts put items in through the API (`PADDOCK_URL`) was built once and removed, because connecting the container and the host by network was unwanted (2026-12-15).
    After that a socket that does not go through the network was added, and the scripts put items in by themselves again, only when a destination was given (2026-12-16).
    On the same day it was decided to remove every way to write from outside, so the socket, `PADDOCK_URL` and the scripts' own code for putting items in were all removed.
- What a row contains: tags = urgency and the label of your own PR; summary = "why → next action"; badges = CI, approvals, weight, whether a pre-review exists. A PR without a plan is shown with tags and a summary decided from the facts.
  Details = the plan, the pre-review, and the situation (excerpts of and links to threads awaiting a reply and new comments).
- What is hidden = what the collection marked quiet (stale / unsubscribed / muted). `revision` = the head SHA, the time of the last comment, and the review decision.
- The reverse direction (Paddock → skill) is files as well. Each time it reads, the connector writes a receipt to `state/paddock.json` in the cache directory (only when its content changes): which collection it has read (`generated_at`) and the PRs muted on the page (`muted`).
  The collection (`collect.mjs`) combines `muted` with `mute.txt` and marks those PRs quiet (so that pre-review subagents are not run for nothing). `plan.mjs save` says in one line whether Paddock has read that collection (this is the only way for the skill side to know whether it arrived).
  Rows are shown even when the receipt cannot be written to the cache directory (the log says so once).
- With `review` in the settings, review-request rows get a "start review" action (`herdr.launch`).
- State that the skill uses for its own work (the pre-review cache and so on) stays in the cache directory. Paddock holds only "what is shown" and "what the user did".

### Logseq (read-only part implemented)

- Reads the Markdown in the configured folder (`connectors.logseq.path`) every 30 seconds and turns blocks that carry a marker into items (sections: in progress = DOING / NOW, to do = TODO / LATER, waiting = WAITING).
- The key is the block's `id::`, or else "the file's relative path + a hash of the text". A block whose text was rewritten becomes a different item (a mute no longer applies). Changing the marker keeps it the same item.
- Overdue and due-today blocks get a tag and a color; blocks scheduled for tomorrow or later are hidden and only counted. `revision` is the marker, the schedule and the deadline, so when those change the item comes back from done or snoozed.
- It was written by a separate agent that was given only the `paddock-connector` skill and the manual (to find gaps in the manual; the gaps found were added to the manual). Not verified with a real graph.
- Writing back (rewriting the marker when an item is completed in Paddock, adding a Slack request to the journal) will be added later as actions with confirmation.
  Because it can collide with a page the Logseq app has open, it is limited to "rewrite only when exactly one matching line is found".

### Slack (not started)

- There is no way to write from outside, so it takes one of two shapes: a connector reads Slack inside Paddock, or a skill collects and writes files and a connector reads them (the same shape as gh-triage).

- Statements in mentions and DMs that read as "something I should do" are put in as candidates (the key is the permalink; a muted statement stays hidden when it comes again).
- It does not hold the full set, so it writes with `upsert` / `remove`.
- How to read it (reading the Slack API directly with a token, or having a Claude skill read through MCP and add a judgment) is undecided.

## Code layout

```
bin/paddock.mjs        CLI (serve / check)
src/store.mjs          opens SQLite, migrates, reads and writes (the only place that touches the DB)
src/ingest.mjs         what happens when something is put in (snapshot, upsert, patch, detail, user status)
src/commands.mjs       records and runs actions
src/board.mjs          builds the list handed to the page
src/api.mjs            the HTTP entry (it serves the page only; items cannot be written)
src/connectors.mjs     runs connectors inside Paddock (the only place items can be put in)
sdk/                   for connectors (defineConnector, validation). Paddock uses the same validation
connectors/            herdr, gh-triage, logseq, demo
.claude/skills/        gh-triage (collection commands and the planning procedure), paddock-connector (how to write a connector)
ui/                    the page (a generic list; it does not know item kinds)
scripts/launchd.mjs    keeps it running under launchd on macOS (make agent)
test/                  make test
```

## Non-goals

- The core (`src/`, `ui/`) looking at GitHub, Slack or herdr directly (that is the connectors' job).
- Having a way to write items from outside Paddock (HTTP, a Unix socket). What is collected outside is written to files and read by a connector.
- Change history and notifications (only "come back when it moves", through `revision`).
- Sharing among several people or machines; access from anywhere but local.
- The page reading a connector's facts (`data`) to change what it displays.

## Not verified, and to be decided

1. **The Node version on the Mac** (`node --version`; 22.13 or later is required. If it is too old, startup says so and stops. That the tests pass on 22.13.0 is verified).
2. **herdr**: not connected to a real `hc` / `herdr-app`. Whether `labels` appears in `hc ls --json`, the form of the arguments of `hc run --bg --cwd DIR --label K=V -- <template> <task>`, and where in Herdr.app a started terminal shows up have to be looked at on a Mac.
   Which templates may be started (the output of `hc templates`) is also to be decided.
3. **Logseq**: not run against a real graph (the format assumptions are at the top of `connectors/logseq/index.mjs`). The location of the graph, how markers are split (NOW / LATER style or not),
   how far back TODOs left in old journals should be shown (all of them, for now), whether blocks scheduled for tomorrow or later may be hidden, and whether Paddock may write.
4. **Slack**: how to read it (above), and which channels and DMs to cover.
5. **The page**: not viewed in a browser yet (only the rendered HTML and key handling are checked by tests).
6. **Running as an agent**: for registering with launchd (`make agent`), only the assembly of what gets registered is verified. Actual registration and startup are possible only on a Mac.
7. **A container can pose as the page** ("Who can do what" above). Decide whether to close the route or to require a secret of the page. Settle it before keeping Paddock running as an agent (postponed; 2026-12-16).
8. **The gh-triage cache directory**: the skill's default became "`.cache/gh-triage` under the directory where Claude Code was started" (2026-12-16; in a container the home directory is usually not shared with the host,
   so what is written to the earlier default `~/.cache/gh-triage` is not visible from the host. How it is chosen is in the skill's README). The cache directory must be visible from both the container and the host (it is the only route).
   On the same day it ran as far as this: Paddock outside the container read, under its own path, the cache directory written by the skill inside the container, and wrote the receipt (`state/paddock.json`).
   What remains is seeing the rows on the page in that shape, and confirming that a mute on the page takes effect in the next collection.
   To carry over what is in the earlier cache directory (`~/.cache/gh-triage`: pre-reviews, `mute.txt`), point `GH_TRIAGE_CACHE` at it or copy it.
9. **Replacing an earlier version** (2026-12-16): that the way to write from outside is removed was verified on a single Linux machine (by tests, and by actually starting `serve` and seeing the former requests refused).
   Not verified yet: replacing a running earlier version (including one kept running as an agent) with this version. When replacing, delete `socket` / `tokenFile` from the config file (it starts even if they remain; startup prints one line).
   Also delete `PADDOCK_SOCKET` / `PADDOCK_URL` / `PADDOCK_TOKEN` from the settings of the side that runs the skill (they are ignored even if they remain).
