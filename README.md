# Paddock

A local board that puts agents, pull requests and TODOs on one screen and lets you act on them from there.

Paddock does not interpret what it shows. **Connectors** watch the sources and put items in; Paddock lays the items out and remembers what you did with them (done, snoozed, muted).

- No dependencies: Node 22.13 or later, with the data in the built-in SQLite
- Runs locally and listens on `127.0.0.1` by default
- The labels on the page and the messages are in English

## Quick start

```sh
make serve    # http://paddock.localhost:7502
```

No connector runs until it is configured. List the ones you want in `~/.config/paddock/config.json` (a sample is in [config.example.json](config.example.json)):

```json
{
  "connectors": {
    "herdr": {},
    "gh-triage": { "cache": "~/src/paddock/.cache/gh-triage" },
    "logseq": { "path": "~/Documents/notes" }
  },
  "open": { "schemes": ["logseq:"] }
}
```

Other commands:

```sh
make dev      # restart when the code changes
make test     # run the tests
make screenshot  # draw the page from test/fixtures into screenshots/, one PNG per scene (needs Chrome)
make agent    # macOS: keep it running under launchd
```

Every setting and option is in [docs/configuration.md](docs/configuration.md).

## Connectors

| Source | What it shows |
|---|---|
| `herdr` | herdr agents by state (needs you / done / working / idle). Opens an agent's tab, or starts a new session with a prompt |
| `gh-triage` | Pull requests waiting on you (review requests, your own PRs, mentions) with urgency, the reason and the next action, and a pre-review for the ones to review. Needs the gh-triage skill: [docs/gh-triage.md](docs/gh-triage.md) |
| `logseq` | TODO / DOING / WAITING blocks of a Logseq graph. Read-only; opens the block in Logseq |
| `demo` | A sample that uses every field |

Connectors run inside the Paddock process and are the only way items get in. To write one, read [docs/connector.md](docs/connector.md); the `paddock-connector` skill in `.claude/skills/` walks Claude Code through it.

## Keys

| Key | What it does |
|---|---|
| ↑↓ / j k / C-n C-p | Select a row |
| Enter | Open the URL. On a row without a URL (an agent), run its first action. `o` always opens the URL |
| f / l / click | Open or close the details |
| d / s / S | Done / hide for 3 hours / hide until 9:00 tomorrow |
| C-m | Mute: hide for good, even when the content changes |
| u / p / e | Restore a hidden row / pin / note |
| C-z | Undo the last done, snooze, mute, restore, pin or note, one step per press. The history belongs to the page and is gone on reload |
| a / n | Actions of this row / actions of the whole source (a new session, for example) |
| H | Also show hidden items, dimmed. `u` on a selected one brings it back |

Items marked done or snoozed come back to the list when their content changes. Muted items stay hidden.

## Security

Paddock has no authentication. It tells its own page from other requests by headers alone, so any process that can reach the port can read the board, change done and muted, and trigger actions (it cannot write items). Keep it on loopback. See "Who can do what" in [docs/DESIGN.md](docs/DESIGN.md).

## Documentation

- [docs/configuration.md](docs/configuration.md): settings, command-line options, running under launchd
- [docs/gh-triage.md](docs/gh-triage.md): setting up the gh-triage skill and connector
- [docs/connector.md](docs/connector.md): the connector contract
- [docs/DESIGN.md](docs/DESIGN.md): the design

## License

[MIT](LICENSE)
