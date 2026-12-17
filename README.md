# Paddock

A local board that puts agents, pull requests and TODOs on one screen and lets you act on them from there.

![The board, then a row with its details opened, the actions of that row and the key help, drawn from test/fixtures](docs/screenshot.gif)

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
make screenshot  # draw the page from test/fixtures into screenshots/, one PNG per scene and a GIF of the motion (needs Chrome)
```

Every setting and option is in [docs/configuration.md](docs/configuration.md). Press `C-h` on the page to see the keys. Items marked done or snoozed come back to the list when their content changes. Muted items stay hidden.

## Connectors

| Source | What it shows |
|---|---|
| `herdr` | herdr agents by state (needs you / done / working / idle). Opens an agent's tab, or starts a new session with a prompt |
| `gh-triage` | Pull requests waiting on you (review requests, your own PRs, mentions) with urgency, the reason and the next action, and a pre-review for the ones to review. Needs the gh-triage skill: [docs/gh-triage.md](docs/gh-triage.md) |
| `logseq` | TODO / DOING / WAITING blocks of a Logseq graph. Read-only; opens the block in Logseq |
| `demo` | A sample that uses every field |

Connectors run inside the Paddock process and are the only way items get in. To write one, read [docs/connector.md](docs/connector.md); the `paddock-connector` skill in `.claude/skills/` walks Claude Code through it.

## Security

Paddock has no authentication. It tells its own page from other requests by headers alone, so any process that can reach the port can read the board, change done and muted, and trigger actions (it cannot write items). Keep it on loopback. See "Who can do what" in [docs/DESIGN.md](docs/DESIGN.md).

## Documentation

- [docs/configuration.md](docs/configuration.md): settings, command-line options, running under launchd
- [docs/gh-triage.md](docs/gh-triage.md): setting up the gh-triage skill and connector
- [docs/connector.md](docs/connector.md): the connector contract
- [docs/DESIGN.md](docs/DESIGN.md): the design

## License

[MIT](LICENSE)
