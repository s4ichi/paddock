# Paddock

A local board that lists agents, pull requests and TODOs on one screen. Paddock itself does not interpret anything; it lays out the items that connectors put in.
The overall design is in `docs/DESIGN.md`, the connector contract in `docs/connector.md`, how to run it in `README.md`, and the settings in `docs/configuration.md`.

- **Do not add dependencies.** It runs on the standard features of Node 22.13 or later alone (data is in `node:sqlite`). No `npm install` is needed.
- **The core (`src/` `ui/` `sdk/`) does not know item kinds.** Do not change the core for a connector's convenience. When adding or fixing a connector, follow the procedure of the `paddock-connector` skill.
- **Do not create or bring back a way to write items from outside Paddock (removed on 2026-12-16).** HTTP serves the page only, and items cannot be written through it (`src/api.mjs`).
  There is no Unix socket, no token, no `connect()` in the SDK, and no `push` / `connector run` / `ping` in the CLI. Only connectors running inside Paddock put items in (`src/connectors.mjs`).
- **Do not make anything that runs inside a container (the gh-triage skill, for example) rely on a host port or send anything to Paddock.** The only way to deliver is files in a shared folder (a connector reads them; the reverse direction is files too).
- **After a change, make `make test` pass** (= `node --test "test/*.test.mjs"`; `node --test test/` does not work on Node 22).
- **When you change the gh-triage skill's scripts** (`.claude/skills/gh-triage/scripts/`), keep them matching `test/fixtures/gh-triage/expected.json` (the recorded output). When you change the output on purpose, write the difference in the skill's README.
- **Do not write that something is verified when it is not.** A real `hc` / `herdr-app`, the page in a browser, a real Logseq graph and registration with launchd can be verified only on a Mac (the list is under "Not verified, and to be decided" in `docs/DESIGN.md`; when you verify something, update it there).
