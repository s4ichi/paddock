---
name: paddock-connector
description: Steps and decision criteria for writing, fixing and verifying a connector that puts information into Paddock (a local board). Always use it for work that makes Paddock show something or makes Paddock act on something, such as "show my Logseq TODOs on Paddock", "put Slack requests into Paddock", "write a connector", "add X as a Paddock source", "the connector is deleting items", or "add an action to a Paddock row". Not for changing Paddock itself (DB, API, the page).
---

# paddock-connector: write a connector that puts information into Paddock

Paddock does not interpret information. A connector looks at a data source and puts in **items whose presentation is already decided**.
So what you decide when writing a connector is less "what to fetch" than "what to show on one row and how, what to hide, and what can be done from it".

The materials are the following, in the Paddock directory (the parent of the `.claude/` this skill is in; `<paddock>` below):

| Read | What it tells you |
|---|---|
| `<paddock>/docs/connector.md` | The contract (item fields, methods, actions, how to run, rules to keep). **Read all of it before writing** |
| `<paddock>/connectors/demo/index.mjs` | A sample that uses every field. Copy it to start |
| `<paddock>/connectors/herdr/index.mjs` and `<paddock>/test/herdr.test.mjs` | A real one (reads command output, accepts actions) and its tests |
| `<paddock>/connectors/logseq/index.mjs` and `<paddock>/test/logseq.test.mjs` | A real one (reads files in a folder) and its tests. How to verify "when it is gone, the row goes too" and "when the configuration is missing" is here |

## Steps

### 1. Look at the real data source

Before writing, get one piece of real output from the data source (for files, read a few; for an API or a CLI, call it once and save the result).
Do not write field names or shapes from memory. If the real thing cannot be obtained in your environment, say so first, then cite where the spec you know comes from.
Put the output you obtained in `<paddock>/test/fixtures/`, with secrets and personal information removed, and use it as test input.

### 2. Decide six things

Write what you decided in the connector's header comment (so that a later reader can tell why it is the way it is).

1. **The source name, and whether you can hold the full set.** If each time you know "the full set right now", use `snapshot`; if you only add what arrives, use `upsert` / `remove`. When in doubt, `snapshot` (nothing is left undeleted).
2. **What to read.** A connector runs inside the Paddock process (there is no way to write items from outside Paddock). For files or commands on the same machine as Paddock, the connector reads them directly.
   For things collected in a container (a skill doing collection that needs an LLM's judgment or MCP, for example), the collecting side writes files to a shared folder and the connector reads them.
   Do not make the collecting side rely on a host port or send anything to Paddock. What Paddock returns to the collecting side (muted, how far it has read) is also written by the connector as a file in the same folder. The model is gh-triage.
3. **The key.** An identifier that does not change on the data source's side. If there is none, build it from "content that rarely changes" and note in a comment what it is built from. Also write down weaknesses, such as becoming a different item when the title changes.
4. **Sections and order.** Split sections by "the order the user looks next" (by state, by kind). `pos`: 100s = agents, 200s = PRs, 300s = TODOs, 900s = other.
5. **How one row looks.** Following "How to show it" below, make a mapping of which value of the data source goes in which field.
6. **What to hide, what to bring back, what can be done.** What is not listed (`hidden` and the reason), which changes should bring an item back even after it was marked done (what goes in `revision`), and the actions available from the row (`actions`).

Things determined only by the data source's spec or by how the user works (which folder to look at, which states count as "to do") become configuration (`ctx.config`) with defaults.
Ask the user only about things that defaults cannot settle and that change the result a lot.

### 3. How to show it

| Field | What goes in | What does not |
|---|---|---|
| `name` | A short identifier that is meaningful on its own (`api#1011`, a page name, a channel name) | Long sentences, the same word every time |
| `title` | What the item is, in one sentence | State or reasons (those go in `tags` / `summary`) |
| `tags` | Short tags that change the user's next move. One or two (`reply`, `direct`, `WAITING`) | Tags that appear on every item, three or more |
| `summary` | Why it is here and what to do next. Include people's names and numbers | A rewording of `title` |
| `badges` | Short displays of facts (`CI ok`, `approved`, `3 threads`). Color only when it means something | Sentences |
| `tone` | `bad` / `warn` for urgent or abnormal, `info` for in progress, `ok` for done or healthy. Usually none | Coloring everything |
| `at` | A time that tells "since when it has been waiting" (when it was requested, when the state changed) | The time it was fetched |
| `details` | Long things to open and read. Split into blocks (`why`, `pre-review`, `thread`) | Things that fit on one line |

The more colors and tags you add, the less they work. When in doubt, leave them off.

### 4. Write it

Write `<paddock>/connectors/<name>/index.mjs` by copying demo.

- Separate the part that reads the data source (I/O) from the part that turns it into items (pure functions). `export` the converting functions so that tests can call them directly.
- Make the data source replaceable through configuration (a fixture path, for example). Do not hit the real thing in tests.
- Throw when fetching fails. `ctx.every` shows the reason on the page and tries again on the next run. **Do not send a `snapshot` when only part was fetched** (the rest disappears).
- When the configuration is missing or wrong, throw with what to write where (for example, "set `connectors.logseq.path` to the Logseq folder").
  Do this validation inside `ctx.every` too (if `start` throws, it is not retried until Paddock is restarted).
- Paddock ignores a `snapshot` with the same content, so you need no change detection of your own. Skip only heavy fetches, using modification times and the like.
- For actions (`commands`), validate the values received, and pass arguments to external commands one by one without going through a shell. Destructive or launching actions get `confirm: true`.

### 5. Verify

1. Write `<paddock>/test/<name>.test.mjs`. Start a temporary Paddock with `startPaddock(t, { connectors: { <name>: { …fixture configuration } } })` and look at "which section, in what order, what shows" with `p.board()` / `p.rows()`
   (the shape of `p.board()` and how to see hidden rows are in "Verifying" in `docs/connector.md`).
   At minimum verify: every field of one ordinary item, what is hidden, that a row disappears when it is gone from the data source, and that the reason shows on the page when the configuration is missing. If there are actions, the function that builds the arguments and "that a confirmation happens".
2. `cd <paddock> && make test` (= `node --test "test/*.test.mjs"`) passes entirely (existing tests included).
3. If the real data source is at hand, start Paddock with a trial configuration that adds it to `connectors`, and look at the page
   (`node bin/paddock.mjs serve --port 7600 --config <trial config.json> --data <temporary folder>`; it runs separately from your regular Paddock).
   If it is not at hand or you cannot look at the page, report that as something you could not verify.

### 6. Wire it up

- Add a row to the connector table in `<paddock>/README.md` (source name, what it shows).
- Write how to configure it (`connectors.<name>` in `config.json`) in the connector's header comment and in `<paddock>/docs/configuration.md`. Rewrite the user's `config.json` only when asked.

## What not to do

- Do not change Paddock itself (`src/`, `ui/`, `sdk/`) for a connector's convenience. If a field seems to be missing, first consider whether `details`, `tags` or `data` is enough; if it still is not, tell the user what cannot be expressed.
- Do not write one source from two connectors.
- Do not create or restore a way to write from outside Paddock (HTTP, socket, a connector run outside).
- Do not add dependencies.
- Do not add writes to the data source (rewriting files, posting comments) unless asked. When you do, make them actions (`commands`) with confirmation.
