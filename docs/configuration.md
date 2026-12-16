# Configuration

## Command line

```sh
node bin/paddock.mjs serve [--port N] [--host ADDR] [--config FILE] [--data DIR]
node bin/paddock.mjs check FILE     # validate the shape of a snapshot JSON (see connector.md)
```

| Option | Default | Meaning |
|---|---|---|
| `--port` | 7502 | Port to listen on. `make serve PORT=7600` passes it |
| `--host` | `127.0.0.1` | Address to listen on |
| `--config` | `$PADDOCK_CONFIG`, else `~/.config/paddock/config.json` | The config file |
| `--data` | the `dataDir` setting below | Where the DB is kept |

`XDG_CONFIG_HOME` and `XDG_DATA_HOME` are honored for the default locations.

## Config file

Without a config file the defaults apply and no connector runs.

| Key | Default | Meaning |
|---|---|---|
| `port` | 7502 | Port to listen on |
| `host` | `127.0.0.1` | Address to listen on. Only the page (the browser) uses it |
| `dataDir` | `$PADDOCK_DATA`, else macOS: `~/Library/Application Support/Paddock`, elsewhere: `~/.local/share/paddock` | Where the DB (`paddock.db`) and the daily backups (7 days) are kept. Do not put it in a folder shared with a container |
| `allowHosts` | `paddock.localhost` `localhost` `127.0.0.1` | Host names under which the page may be opened |
| `open.hosts` | `github.com` `slack.com` | https host names that "open" may hand to the default browser |
| `open.schemes` | none | Other URL schemes that "open" may hand over, written like `"logseq:"` |
| `connectors` | none | The connectors to run, each with its settings. Only the connectors listed here put items in |

Paddock ignores the keys `socket` and `tokenFile`. When either is present, startup prints one line saying so.

## Connector settings

Each connector reads its settings from `connectors.<name>`. An empty object (`{}`) runs it with the defaults.
This page is the one list of connector settings. When a connector gains a setting, add it here.

### herdr

| Key | Default | Meaning |
|---|---|---|
| `intervalSec` | 3 | Seconds between refreshes |
| `launch.template` / `launch.cwd` | none | Initial values of the "new session" form |
| `launch.templates` | any | Template names that may be started |
| `git` | `true` | `false` stops reading the git branch of each terminal's working directory (shown in the details) |
| `hcSnapshot` / `appSnapshot` | none | JSON files to read instead of running `hc ls --json` / `herdr-app ls` (for trying it out) |

### gh-triage

Setup is described in [gh-triage.md](gh-triage.md).

| Key | Default | Meaning |
|---|---|---|
| `cache` | `$GH_TRIAGE_CACHE`, else `~/.cache/gh-triage` | The cache directory the skill writes to. A leading `~/` is expanded |
| `intervalSec` | 5 | Seconds between reads of the cache directory |
| `expectEverySec` | none | How often a collection is expected, in seconds (3600, for example). The page marks the source as late when nothing changes for twice that long |
| `review` | none | Adds a "start review" action (`herdr.launch`) to review-request rows: `{ "template": "reviewer", "task": "/code-review {url}", "cwd": "/src/{repo}" }`. `{url}` `{key}` `{owner}` `{repo}` `{number}` are filled in |

### logseq

| Key | Default | Meaning |
|---|---|---|
| `path` | required | The graph folder (the one that holds `journals/` and `pages/`). A leading `~/` is expanded |
| `dirs` | `["journals", "pages"]` | Folders to read |
| `markers` | `{ "doing": ["DOING", "NOW", "IN-PROGRESS"], "todo": ["TODO", "LATER"], "waiting": ["WAITING", "WAIT"] }` | Which markers go to which section. DONE and CANCELED are never shown |
| `graph` | the folder name of `path` | Graph name used in `logseq://` links |
| `intervalSec` | 30 | Seconds between reads |

Rows link to `logseq://…`. To open them with Enter, allow the scheme: `"open": { "schemes": ["logseq:"] }`.

### demo

| Key | Default | Meaning |
|---|---|---|
| `intervalSec` | 30 | Seconds between refreshes |

## Running under launchd (macOS)

```sh
make agent            # register with launchd and start (make agent PORT=7600 changes the port)
make agent-print      # only print what would be registered
make log              # follow the log (~/Library/Logs/paddock-server.log)
make agent-uninstall  # stop it and remove the registration
```

It starts at login and is restarted if it dies. The registered name is `local.paddock-server`.
The PATH at the time of `make agent` is written into the registration, so run it again when the location of node or `hc` changes.
