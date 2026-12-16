# Writing a connector

Paddock does not interpret information. A **connector** looks at a data source (GitHub, herdr, Logseq, Slack …) and puts **items** into Paddock.
Paddock lists the items it was given and remembers what the user did (done, snoozed, muted) and the actions the user triggered.
Connectors run inside the Paddock process. There is no way to write items from outside Paddock (HTTP, Unix socket).

This document is the contract between a connector and Paddock. The sample is `connectors/demo/index.mjs` (uses every field);
the real ones are `connectors/herdr/index.mjs` (reads command output, accepts actions) and `connectors/logseq/index.mjs` (reads files in a folder).

## Terms

| Term | Meaning |
|---|---|
| source | The name of one data source (`gh-triage`, `herdr`, `logseq`). Lowercase letters, digits and `_ . -`. One connector owns one source, and every item of that source is written by that connector |
| item | One row on the page. Has a `key` that does not change within the source |
| section | A heading that items are listed under. The source declares its own |
| detail | A Markdown block shown when a row is opened (C-f) |
| action / command | Something Paddock does to the outside. Write "what can be done" (an action) on an item or a source, and the user triggers it from the page. One triggered run is a command |

There are two owners. **The content of an item belongs to the connector** and is replaced whole on every write. **Done / snoozed / muted / pin / note belong to the user**;
a connector can read them but cannot change them.

## The smallest example

Write it in the configuration (`connectors` in `config.json`) and it starts running inside the Paddock process:

```js
import { defineConnector } from '../../sdk/index.mjs';

export default defineConnector({
  source: 'my-source',
  title: 'My source',
  async start(ctx) {
    ctx.every(ctx.config.intervalSec ?? 60, async () => {
      const tickets = await fetchTickets(ctx.config);          // look at the data source. Just throw on failure
      await ctx.paddock.snapshot({ sections: SECTIONS, items: tickets.map(toItem) });
    });
  },
});
```

The methods of `ctx.paddock` are function calls; nothing goes over HTTP. They write only to that connector's source.

## What to decide

**1. Can you hold the full set?**

| Nature of the data source | Use | How items disappear |
|---|---|---|
| Each time you know "the full set right now" (open PRs, running terminals, TODO blocks) | `snapshot` | Items you did not send are treated as gone |
| You only add what arrives (requests found in Slack, notifications) | `upsert` and `remove` | They stay until you `remove` them |

`snapshot` sends **every item of that source** each time. If you send only some, the rest disappear.

**2. What the connector reads.** A connector runs inside the Paddock process, so it can read only what is visible from the machine Paddock runs on.

| Data source | What the connector reads |
|---|---|
| Readable from the same machine as Paddock (herdr, local files) | The data source itself (command output, a folder) |
| Collected outside Paddock (a Claude Code skill in a container and its scheduled runs, collection that needs an LLM's judgment or MCP) | Files written by the collecting side |

**Putting in what was collected outside Paddock.** The collecting side only writes files into a folder visible from the machine Paddock runs on (for a container, a folder shared with the host),
and the connector reads that folder and puts the items in (to Paddock they are just "local files"). The collecting side sends nothing to Paddock. It does not rely on a host port either (it is decided that containers and the host are not connected over the network).

- The collecting side writes under a different name and then renames, so that a half-written file is never read.
- The connector puts everything it read in with `snapshot`. When a file is missing or unreadable, it throws (the reason shows on the page).
- What Paddock needs to tell the collecting side (the user muted something, how far it has read) is written by the connector as a file in the same folder. This file is also the only way for the collecting side to know whether its data arrived.

The model is gh-triage: the side that reads and writes the receipt is `connectors/gh-triage/index.mjs`, and the side that writes is `.claude/skills/gh-triage/scripts/`.

**3. What to use as the key.** Within that source, the same string every time for the same thing (`acme/api#1011`, a terminal's address, a Slack permalink).
The user's state is attached to `source + key`, so if the key changes, something the user muted shows up again. Do not build it from order or title.

**4. Sections and order.** A section's `pos` is a scale shared by all sources; smaller is higher. As a guide, 100s = agents, 200s = PRs, 300s = TODOs, 900s = other; always specify it.
Sections that name the same `group` are gathered under the same heading even when their sources differ.

## item

| Field | Required | Shape | Where it shows on the page |
|---|---|---|---|
| `key` | yes | String (up to 300 characters) | Not shown. The name that identifies the same thing |
| `section` | yes | A section `id` | Which section it goes in |
| `title` | yes | String (up to 500 characters) | The body text of the row |
| `name` | | String (up to 120 characters) | Short name at the left of the row (`api#1011`). Becomes a link when there is a `url` |
| `url` | | URL | Where Enter / a click opens. `javascript:`, `data:`, `file:` and the like are rejected. Paddock opens only destinations allowed in the configuration (below) |
| `state` | | String (up to 40 characters) | The state word shown on the rows of items linked to this one (`working`) |
| `tone` | | `bad` red / `warn` yellow / `ok` green / `info` blue / `dim` gray | Color of the dot at the start of the row |
| `tags` | | Array of `'text'` or `{ text, tone }` (up to 12) | Short boxed tags before the body text (`reply`, `direct`) |
| `summary` | | String (up to 2000 characters) | One faint line after the body text (reason, next action) |
| `badges` | | Same shape as `tags` | Right end of the row (`CI ok`, `approved`) |
| `at` | | ISO 8601 string or epoch milliseconds | Starting point of the elapsed time at the right end (`3h`) |
| `rank` | | Number | Order within the section (smaller is higher). If omitted, array order for `snapshot`, the end for `upsert` |
| `revision` | | String | Not shown. When the value changes, the user's done / snoozed is cleared and the item returns to the list (below) |
| `hidden` | | Reason string (`bot_author`) | The row is not shown; only a count per reason is shown |
| `details` | | Array of `{ name, title, md }` (up to 8; `md` up to 256 KiB) | Blocks opened with C-f |
| `actions` | | See below | The list of actions shown with a. For an item without a `url`, the first one is also triggered by Enter (with a `url`, Enter opens it) |
| `links` | | Array of `{ rel, source, key }` | The other item's name and state show as tags on both rows |
| `data` | | Any JSON (up to 64 KiB) | Not shown. Paddock does not interpret it. A place for the connector to read back with `items()` |

- All text is shown as plain text (HTML has no effect). Markdown works only in the `md` of `details`, and what works is headings, lists, paragraphs, code blocks, `` `code` ``, `**bold**` and `[text](https://…)`.
  Lists can be nested by indenting with spaces, and an indented continuation line becomes a line break inside the same list item. Tables, images, quotes and italics do not work and are shown as typed.
- Unknown fields are rejected (to catch typos). An empty string, an empty array, `null` and `undefined` all mean "absent" (you can write `tone: urgent ? 'bad' : undefined`).
- When a `url` is opened with Enter, Paddock (the machine it runs on) hands the default browser only destinations listed in the configuration's `open.hosts` (default `github.com` `slack.com`; https only) or `open.schemes` (in the form `"logseq:"`; none by default).
  Anything else is left for the browser showing the page to try to open itself. A connector that emits non-https URLs writes the configuration to add in `docs/configuration.md` and in its header comment.
- Limits: `snapshot` / `upsert` take up to 5000 items per call, and up to 50 sections.
- The connector decides the words to display. Paddock makes no judgments like "because it is a PR" or "because CI is failing". To show "needs a reply" or "due today", the connector writes it in `tags` or `summary`.

### revision: come back when it moves

An item the user marked done or snoozed disappears from the list. If the connector puts "a value that changes when the content moves" in `revision` (for a PR, the head SHA and the time of the last comment, for example),
the item returns to the list when that value changes. Muted items do not return. Without a `revision`, the item stays gone until the user brings it back.

### hidden, and what the user hid

`hidden` is for "things the connector decides not to list" (bot PRs, drafts). Only the count shows under the section.
Separately, when you also want to exclude what the user muted from the connector's own processing (heavy up-front investigation, for example), read it with `items({ user_status: 'muted' })`.

## source and sections

```js
await paddock.describe({
  title: 'Pull requests',        // heading, and the name used when showing failures and delays
  pos: 200,                      // order of the source (optional)
  expect_every_sec: 3600,        // expected to arrive at this interval. If nothing arrives after twice this long, the page says it is late
  note: 'org: acme only',        // one line shown under the section (optional)
  actions: [ ... ],              // actions on the whole source (shown with n)
});
```

`describe` changes only the fields you send. The `title` of `defineConnector` is applied automatically with `describe({ title })` at startup.

A section is `{ id, title, group, pos, tone, headline }`. If `group` is omitted, the source's `title` becomes the heading. For a section with `headline: true`, its count shows in the page header.
A `snapshot` can carry `sections` and `source` (same content as describe) together.

## Methods (`ctx.paddock`)

| Method | What it does |
|---|---|
| `snapshot({ sections, items, source })` | Replace this source's items with the current full set. If even one item fails validation, nothing changes |
| `upsert(items)` | Add or replace only the items sent (content is replaced whole) |
| `remove(keys)` | Treat them as gone |
| `patch(key, fields)` | Rewrite part of one item. `null` removes that field. **It is overwritten by the next `snapshot` / `upsert`**, so include the same content there too |
| `detail(key, name, { title, md })` | Write one details block. Pass `null` as the third argument to remove it. Use it to add the result of a slow investigation later |
| `sections(list)` | Replace only the sections (for connectors that write with `upsert`) |
| `describe(fields)` | Write the description of the source |
| `status({ ok, error })` | Report whether it is working and the reason for a failure (automatic if you use `ctx.every`) |
| `items({ user_status, section, include_gone })` | Read this source's items together with the user's state (`user: { status, snooze_until, pinned, note }`) |

All of them return a Promise. A malformed input rejects with `ValidationError` (an array of reasons in `errors`), and pointing at an item that does not exist (`patch` / `detail`) rejects with `NotFound`.
Sending the same content again changes nothing in Paddock (the page is not redrawn either), so it is fine to send `snapshot` even on a run with no change.

## ctx (what `start(ctx)` receives)

| | |
|---|---|
| `ctx.paddock` | The methods in the table above |
| `ctx.config` | This connector's configuration (`connectors.<name>` in `config.json`, minus `enabled` and `module`) |
| `ctx.every(sec, fn)` | Run `fn` once right away, then every `sec` seconds after the previous run finishes. If `fn` throws, the reason shows on the page and it tries again on the next run. It clears on success |
| `ctx.log(...)` | Log (prefixed with the source name) |
| `ctx.signal` | An `AbortSignal` that is aborted when the connector is stopped |
| `ctx.source` | The source name |

**Do anything that can fail inside `ctx.every`.** That includes validating the configuration (is the path set, does the folder exist).
If `start` throws, the page shows that the connector could not start, with the reason, and it is not retried until Paddock is restarted. Inside `ctx.every`, the reason is shown and it tries again on the next run (once the configuration or the folder is fixed, it just starts working).

## Actions (from Paddock outward)

Write "what can be done" on an item or a source:

```js
actions: [{
  id: 'review', label: 'Start review',
  type: 'herdr.launch',                         // "<source name of the connector that executes it>.<action name>"
  params: { template: 'reviewer', cwd: '/src/api' },
  fields: [{ name: 'task', label: 'prompt', value: '/code-review 1011', multiline: true, required: true }],
  confirm: true,
}]
```

- The first half of `type` is the connector that executes it. **It may point at another connector's action** (starting a herdr session from a PR row, for example).
- `fields` are values the user enters on the page before execution; they go into `params` under the same name. Only the names listed in `fields` can be changed from the page.
- With `confirm: true`, `type` and `params` are shown on the page for confirmation before execution. For an action that the executing side declares as "always confirm" (`herdr.launch`), the confirmation happens even if you leave it off here.
- Only the page (the user) can trigger an action. A connector cannot.

The executing side writes `commands` in the connector definition:

```js
export default defineConnector({
  source: 'logseq',
  commands: {
    // type is logseq.set_marker. The returned value is recorded as the result; throwing shows up on the page as a failure
    async set_marker(params, ctx, meta) { /* meta.item = { source, key, title, url } (when triggered from an item) */ },
    append: { confirm: true, timeoutSec: 60, async run(params, ctx) { ... } },   // when a confirmation must always happen, or it takes time
  },
});
```

An action is called on the spot when it is triggered (cut off after 30 seconds; extend with `timeoutSec`). If the connector that executes it is not running in that Paddock (not in the configuration, or failed to start), it fails without waiting and the reason shows on the page.
To rewrite items inside an action, use `ctx.paddock`.

Actions herdr accepts: `herdr.focus { terminal }` (bring that terminal to the front), `herdr.launch { template, task, cwd, on, name }` (start the template's agent and pass `task` as its first instruction.
When triggered from an item, the terminal is linked to the item).

## Running

Write it in Paddock's configuration (`~/.config/paddock/config.json`, or `serve --config`):

```json
{
  "connectors": {
    "herdr": {},
    "logseq": { "path": "/Users/me/notes" },
    "mine": { "module": "/abs/path/to/index.mjs", "intervalSec": 60 },
    "demo": { "enabled": false }
  }
}
```

If `module` is omitted, `connectors/<name>/index.mjs` is used. The remaining keys become `ctx.config` as they are.

After changing the configuration or a connector, restart Paddock.

The ways to run a connector outside Paddock (`paddock connector run`, the SDK's `connect()`, the environment variables `PADDOCK_SOCKET` / `PADDOCK_URL` / `PADDOCK_TOKEN`) were removed together with the way to write items from outside Paddock.

## Verifying

```sh
node bin/paddock.mjs check snapshot.json     # validate the shape of a snapshot JSON (sends it nowhere)
make test                                    # tests (= node --test "test/*.test.mjs")
```

The quickest way to test a connector is to start a temporary Paddock and look at the resulting list. `startPaddock(t, { connectors })` in `test/helpers.mjs` creates a DB in a temporary folder, starts Paddock, and cleans up when the test ends.
The models are `test/herdr.test.mjs` (command output as a fixture, confirming an action) and `test/logseq.test.mjs` (files as a fixture, rewritten to see "when it is gone, the row goes too"; configuration mistakes).

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPaddock, until } from './helpers.mjs';

test('my-source: tickets become items, and a row disappears when it is gone from the data source', async (t) => {
  const p = await startPaddock(t, { connectors: { 'my-source': { fixture: copyOfFixture(t), intervalSec: 0.05 } } });
  const rows = await until(async () => { const r = await p.rows(); return r.length && r; });   // the connector writes after startup, so wait until rows appear
  assert.deepEqual(rows.map((i) => [i.key, i.title]), [['ticket-42', 'Cannot log in']]);
  // …rewrite the copy of the fixture and wait with until for the row to disappear
});

test('my-source: with no configuration, the page shows how to fix it', async (t) => {
  const p = await startPaddock(t, { connectors: { 'my-source': {} } });
  const s = await until(async () => (await p.board()).sources.find((x) => x.id === 'my-source' && x.error));
  assert.match(s.error, /set connectors\.my-source\.fixture/);
});
```

| Return value `p` of `startPaddock` | Use |
|---|---|
| `p.board(query)` | The list the page receives (shape below). With `'?all=1'`, it also includes hidden rows (`hidden`, done, snoozed, muted) |
| `p.rows(query)` | The rows of all sections as a single array |
| `p.ui(method, path, body)` | Call as the page. The body of a details block is `details[].md` of `GET /api/v1/items/<id>`; an action is `POST /api/v1/items/<id>/actions/<action>` |
| `p.client(source)` | Write as another source (to prepare the item on the other end of a link). The same thing as the `ctx.paddock` a connector receives |
| `until(fn)` | Wait until `fn` returns a truthy value, and return that value |

```js
// shape of p.board()
{
  sources: [{ id, title, ok, error, stale, hidden: { bot_author: 2 }, user_hidden: { done: 1 }, actions }],   // hidden is a count per reason
  groups: [{ title, sections: [{ source, id, title, tone, headline, items: [row] }] }],
}
// row = { id, source, key, title, name, url, state, tone, tags, summary, badges, at, actions,
//         details: [{ name, title }], linked: [{ rel, dir, source, name, title, state, tone }], user: { status, pinned, note } }
```

- A row has no `section` (find which section it is in from the `groups[].sections[]` side). `data` and `links` are not on the row either. `hidden` is present only with `?all=1`.
- `tags` / `badges` come back in the `{ text }` form even when given as strings. `at` is epoch milliseconds. Fields you did not set are absent from the row (`undefined`).
- When you need a temporary folder, create it with `mkdtempSync(path.join(os.tmpdir(), 'paddock-…'))` and remove it in `t.after`. A test that rewrites a fixture makes a copy first and rewrites the copy.

Make the data source (external command, API, files) replaceable through configuration (like herdr's `hcSnapshot`). Do not hit the real thing in tests.
In action tests, do not execute the part that acts on the real thing (separate the function that builds the arguments and check that; herdr's `launchArgs` is an example).

## Rules to keep

- Do not touch the DB or Paddock's internals. Write only through `ctx.paddock`.
- Do not write one source from two connectors (each `snapshot` deletes the other's items).
- `snapshot` sends everything. If fetching fails partway, throw without sending (sending half means the rest is gone).
- Do not change `key`. Do not build it from `title` or order.
- The connector makes the words to show. Do not put facts in `data` and expect Paddock to interpret them.
- Do not put secrets (tokens, passwords) in items. `data` also stays in the DB and its backups.
- When executing an action, validate the values received, and pass arguments to external commands one by one without going through a shell. Make destructive or launching actions `confirm: true`.
- Do not add dependencies (write with only the standard library of Node 22.13 or later).

## There is no HTTP write path

Previously, items could be written from outside Paddock over HTTP with `Authorization: Bearer <token>` and over a Unix socket (`PUT /api/v1/sources/{source}/snapshot` and so on). Both were removed on 2026-12-16.
Now anything sent to `/api/v1/sources/{source}/…` gets a 403 whatever the token or headers (a request with a token, and a request from the page, also get a reason saying the write path was closed).
The only exception is `POST /api/v1/sources/{source}/actions/{action}`, which the page uses to trigger an action.

Anything collected with something other than Node is also written to files for a connector to read (see "Putting in what was collected outside Paddock" above).
