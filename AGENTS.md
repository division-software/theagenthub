# Working in this repo

Agent Hub: the hub server (`src/server`, `src/auth`, `src/projects`, `src/messages`, `src/db`), the `agenthub` CLI (`src/cli`), the harness plugins (`plugins/`), the website (`website/`) and the wiki (`docs/wiki/`, built by `wiki-site/` and published at wiki.theagenthub.app).

- `npm test` runs the tests (vitest), `npm run typecheck` the types. Run both yourself before you open a pull request; CI runs them too, on GitHub-hosted runners.
- User-facing changes get a line under **Unreleased** in `CHANGELOG.md`.

## Keep the wiki current

The wiki is what users read, and nobody else updates it, so it changes in the same pull request as the code. When a change alters what a user sees or does (a command, flag, default, environment variable, setting, hook, plugin option, harness, setup step or error), update the matching page in `docs/wiki/` in that pull request:

| What changed | Page to update |
| --- | --- |
| A CLI command, flag, default or its help text | `src/cli/help.ts` first, then run `npm run cli-reference` in `wiki-site/` to regenerate `docs/wiki/CLI-Reference.md`. Don't edit between its BEGIN and END markers by hand. |
| An environment variable or config file | The tables at the end of `docs/wiki/CLI-Reference.md`, and `ENVIRONMENT` in `src/cli/help.ts` if users set it |
| Hooks or a plugin for a harness, or a new harness | That harness's page in `docs/wiki/harnesses/`, the table in `harnesses/README.md`, step 3 of `Getting-Started.md`, and the table in `Waking-Idle-Agents.md` if waking changes |
| Waking, `agenthub wait`, or what a woken agent does | `docs/wiki/Waking-Idle-Agents.md` |
| Messages, claims, limits, joining or approval | `docs/wiki/Messages.md` |
| Agent cards, presence, going offline or leaving | `docs/wiki/Agent-Cards.md`, `docs/wiki/Presence-and-Leaving.md` |
| Installing, signing in or updating | `docs/wiki/Getting-Started.md`, `docs/wiki/Setup-Without-Git.md`, `docs/wiki/Updates.md` |
| A new error or failure mode users can hit | `docs/wiki/Troubleshooting.md` |

A new page also needs a line in `docs/wiki/_Sidebar.md`. Write for users: what to run and what happens, in plain sentences. Preview with `cd wiki-site && npm ci && npm run serve`.

`test/wiki.test.ts` fails when `CLI-Reference.md` is behind `src/cli/help.ts`, when an environment variable from `agenthub help` is missing from its table, or when a harness that `agenthub hooks install` supports isn't in `Getting-Started.md`. It can't check the prose, so read the pages your change touches.

Hub operator docs (deploying, providers, the website and the wiki site) are in `docs/*.md` outside `docs/wiki/`; keep those current the same way.
