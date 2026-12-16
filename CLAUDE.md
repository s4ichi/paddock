# Paddock

A local board that lists agents, pull requests and TODOs on one screen. Paddock does not interpret items: connectors put them in, and Paddock lays them out.

| Task | Read first |
|---|---|
| Run or configure Paddock | `README.md`, `docs/configuration.md` |
| Change the core (`src/` `ui/` `sdk/`) | `docs/DESIGN.md` |
| Write or fix a connector | the `paddock-connector` skill (it sends you to `docs/connector.md`) |
| Change the gh-triage skill or connector | `docs/gh-triage.md`, `.claude/skills/gh-triage/README.md` |

- **Do not add dependencies.** Paddock runs on Node 22.13 or later alone, with the data in `node:sqlite`. No `npm install`.
- **The core (`src/` `ui/` `sdk/`) does not know item kinds.** Do not change the core for a connector's convenience.
- **Items enter only through connectors inside the Paddock process** (`src/connectors.mjs`). Do not add another way to write items: no HTTP write, socket, token, SDK client or CLI command. `test/api.test.mjs` fails if one appears.
- **Nothing that runs in a container relies on a host port or sends anything to Paddock.** It writes files into a shared folder, a connector reads them, and the connector answers with files in the same folder.
- **After a change, make `make test` pass** (`node --test "test/*.test.mjs"`; `node --test test/` does not work on Node 22).
- **When you change `.claude/skills/gh-triage/scripts/`,** keep the output matching `test/fixtures/gh-triage/expected.json`. When you change the output on purpose, write the difference in the skill's README.
- **Docs describe the current state.** History goes in commit messages. `test/docs.test.mjs` rejects dates and paths that do not exist.
- **Do not write that something is verified when it is not.** A real `hc` or `herdr-app`, the page in a browser, a real Logseq graph and registration with launchd can be verified only on a Mac. They are listed under "Not verified, and to be decided" in `docs/DESIGN.md`. When you verify one, update that list.
