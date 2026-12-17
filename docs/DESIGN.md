# Paddock design

Paddock lists the items that connectors put in and remembers what the user did with them. It does not interpret the items.
The connector contract is in [connector.md](connector.md) and is not repeated here.

## Core and connectors

1. **Everything on the page is an item in the DB.** The page draws only the generic fields of an item (name, title, tags, summary, badges, details, actions). It has no branch such as "because it is a PR".
2. **Only connectors write items.** One connector owns one source.
3. **Connectors run inside the Paddock process.** `src/connectors.mjs` starts the ones listed under `connectors` in the config, and each writes only through its `ctx.paddock`. HTTP serves the page and cannot write items. `test/api.test.mjs` fails if another way to write items appears.

A connector reads what the machine running Paddock can see: a command (herdr) or a folder (Logseq).
A collector that runs elsewhere, such as the gh-triage skill in a container, writes files into a folder shared with the host, and a connector reads them.
The connector answers with files in the same folder (a receipt, the muted keys). The container and the host are never connected over the network.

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
  └────────────────────────────┘           │  HTTP /api/v1 … serves the page only                   │
                                           └────────────────────────────────────────────────────────┘
```

Information has two owners.

- **The connector owns** the facts and how they are shown (title, state, tags, order, details, available actions). Every write replaces them whole.
- **The user owns** done, snoozed, muted, pin and note. Only Paddock writes them. A connector can read them and cannot change them.

Paddock keeps no diff against the previous state and sends no notifications.
Instead, a connector sets `revision` to a value that changes when the content moves, and an item marked done or snoozed comes back to the list when that value changes.
Undo (C-z on the page) is the page's memory of the changes it made since it loaded, and nothing about it is stored.

## Data (SQLite)

Only the Paddock process opens the DB. It lives on the local disk (on macOS, `~/Library/Application Support/Paddock/`), never in a folder shared with a container, because SQLite opened across a shared file system can be corrupted.

| Table | What it holds |
|---|---|
| `sources` | A source's title, order, expected update interval, time of the last write, reason for failure, and the actions for the whole source |
| `sections` | Sections (title, heading group, order, color) |
| `items` | One row per `source + key`. The content the connector wrote (as JSON), its hash, `revision`, the time it disappeared, and the user's status |
| `details` | The detail panes of each item (Markdown) |
| `commands` | Triggered actions and their results |
| `meta` | `rev`, which increases whenever what the page shows changes. The page refetches only when `rev` changes |

- An item's content is kept as JSON, not split into columns. Paddock neither searches nor decides by content, so a new field does not change the shape of the DB.
- A hash decides whether the same content arrived. If it did, nothing is written and the page is not redrawn.
- The DB can be rebuilt: connectors write the items again. The user's status cannot, so Paddock takes a backup once a day and keeps 7.
- Items are discarded 30 days after they disappear. Muted items are kept, so the same thing stays hidden when it comes again.
- The schema is the list `MIGRATIONS` in `src/store.mjs`, and `PRAGMA user_version` records how many of them the DB has. At startup Paddock applies the rest, in order, in one transaction, so a failed migration leaves the DB as it was. It refuses a DB with a higher version, which a newer Paddock made.
- To change the schema, append a migration and never edit one that has shipped, because a DB that already has it never reads it again. `test/store.test.mjs` holds the hash of each shipped migration and fails when one changes or a new one has no hash yet.

## Who can do what

| | Read | Write items | Done, mute and so on | Trigger actions |
|---|---|---|---|---|
| Connector (inside the Paddock process) | Items of its own source | Its own source only | no | no. It executes actions that the page triggers |
| The page (an allowed Host name; changes need the `x-paddock` header and the same origin) | yes | no | yes | yes |
| Anything else over HTTP | no | no | no | no |

Actions reach as far as starting a session on the Mac, and the herdr API lets anyone who can connect run anything. So Paddock narrows the entry.

- **Only the page triggers actions.** An action whose executing connector is not running fails immediately.
- **An action written on an item is a suggestion.** It never runs by itself. An action that the executing connector declares as always confirmed (`herdr.launch`) shows its content on the page first, whatever the item says.
- **`herdr.launch` accepts only template names**, never a shell line. `launch.templates` in the config can narrow them.
- **The page can change only the arguments an action declares in `fields`.**
- **"Open" hands the browser only allowed destinations** (`open.hosts`, by default `github.com` and `slack.com`, and `open.schemes`).
- **A container reaches no further than the shared folder.** What it writes there decides, at most, the items of the source whose connector reads that folder.
- **Headers alone tell the page apart** (the Host name and `x-paddock`). This keeps out other pages in a browser. A process that sends the same headers is treated as the page, so a container that can reach the host's loopback can set done and muted and run `herdr.launch`. It cannot write items. See item 6 of "Not verified, and to be decided".

## Connectors

Each connector's header comment in `connectors/<name>/index.mjs` records its decisions: what it reads, the key, the sections, what it hides, what goes in `revision`, and its actions.
Its settings are in [configuration.md](configuration.md). How the gh-triage skill and connector divide the work is in [gh-triage.md](gh-triage.md).

## Code layout

```
bin/paddock.mjs        CLI (serve, check)
src/store.mjs          opens SQLite, migrates, reads and writes (the only place that touches the DB)
src/ingest.mjs         what happens when something is put in (snapshot, upsert, patch, detail, user status)
src/commands.mjs       records and runs actions
src/board.mjs          builds the list handed to the page
src/api.mjs            the HTTP entry (serves the page only)
src/connectors.mjs     runs connectors inside Paddock (the only place items are put in)
sdk/                   for connectors (defineConnector, validation). Paddock uses the same validation
connectors/            herdr, gh-triage, logseq, demo
.claude/skills/        gh-triage (collection scripts and the planning procedure), paddock-connector (how to write a connector)
ui/                    the page (a generic list; it does not know item kinds)
scripts/launchd.mjs    keeps it running under launchd on macOS (make agent)
scripts/screenshot.mjs draws the page from test/fixtures in headless Chrome, one PNG per scene and a GIF of the motion (make screenshot)
scripts/gif.mjs        writes the GIF (PNG frames in, one 256-color palette)
test/                  make test
.github/workflows/ci.yml  make test on Node 22.13.0 and the current LTS; screenshots on each pull request, committed to the screenshots branch and shown in a table in a comment
```

## Non-goals

- The core (`src/`, `ui/`) reading GitHub, Slack or herdr directly. That is the connectors' job.
- A way to write items from outside the Paddock process.
- Change history and notifications. `revision` brings an item back when it moves, and that is all.
- Sharing among several people or machines, or access from anywhere but local.
- The page reading a connector's `data` to change what it displays.

## Not verified, and to be decided

Each of these needs a Mac or a decision. When you verify one, remove it from this list.

1. **Node on the Mac.** Paddock needs 22.13 or later and stops at startup with a message when it is older. The tests pass on 22.13.0.
2. **herdr.** Not connected to a real `hc` or `herdr-app`. Check on a Mac whether `labels` appears in `hc ls --json`, the arguments of `hc run --bg --cwd DIR --label K=V -- <template> <task>`, and where in Herdr.app a started terminal shows up. Decide which templates may be started (the output of `hc templates`).
3. **Logseq.** Not run against a real graph. The format assumptions are at the top of `connectors/logseq/index.mjs`. Decide how markers are split (NOW and LATER style or not), how far back to show TODOs left in old journals (all of them, for now), whether to hide blocks scheduled for tomorrow or later, and whether Paddock may write to the graph.
4. **Slack.** No connector yet. Decide whether a connector reads the Slack API inside Paddock, or a skill reads Slack through MCP and writes files for a connector, and which channels and DMs to cover.
5. **The page in a browser.** Not used by hand in a browser. The tests cover the rendered HTML and key handling, and CI draws the board, opened details, a row scrolled into view with its details, the action dialog and the key help in the dark theme, and the board in the light theme, in headless Chrome with motion reduced (`make screenshot`). The motion of opening a row and its actions is drawn frame by frame into a GIF, with time stepped by hand. Nobody has watched the motion at real speed in a browser. Moving the selection and scrolling to it have no motion, so holding a key does not lag.
6. **A container posing as the page** (see "Who can do what"). Decide between dropping traffic from the container to the host on the VM side and requiring a secret the container cannot read (a one-time link and a cookie). Settle it before running Paddock under launchd for good.
7. **Registration with launchd** (`make agent`). Only the content of the registration is tested.
8. **gh-triage across a container and the host.** Not yet seen: the rows on the page when the skill runs in a container, and a mute on the page taking effect in the next collection.
