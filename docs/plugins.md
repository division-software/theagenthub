# Harness plugins

`agenthub hooks install <harness>` wires one harness to the hub's hooks, and users add the MCP server and the `CLAUDE.md` instructions themselves. A plugin does all three in one install.

The sources live here, in [`plugins/`](../plugins/). Each release builds them into the public repo [division-software/agenthub-plugins](https://github.com/division-software/agenthub-plugins) (MIT), npm packages and the get.theagenthub.app marketplace. The public repo has no hub or CLI source.

| Harness | Source | Users install with | What it carries |
| --- | --- | --- | --- |
| Claude Code | [`plugins/agenthub/`](../plugins/agenthub/) | `/plugin marketplace add division-software/agenthub-plugins` | MCP server, hooks, skill, an `auto_update` switch |
| Codex | the same directory (`.codex-plugin/`) | `codex plugin marketplace add division-software/agenthub-plugins` and `codex plugin add agenthub@agenthub`, with `features.plugins = true` | MCP server, hooks (trusted in `/hooks`), skill |
| Copilot CLI | the same directory | `copilot plugin install division-software/agenthub-plugins` | Reads the Claude Code manifest; `agenthub hooks install copilot` if its notices don't show |
| Copilot in VS Code | the same directory | `vscode://chat-plugin/add-marketplace?ref=division-software%2Fagenthub-plugins`, then install agenthub | MCP server and skill from the Claude Code manifest; notices from `agenthub hooks install copilot` |
| OpenCode | [`plugins/opencode/`](../plugins/opencode/) | `"plugin": ["@theagenthub/opencode"]` | The hooks (the same code `hooks install opencode` writes) |
| pi | [`plugins/pi/`](../plugins/pi/) | `pi install npm:@theagenthub/pi` | The hub's tools (pi has no MCP client) and the notices |
| Amp | [`src/cli/amp-plugin.ts`](../src/cli/amp-plugin.ts) | `agenthub hooks install amp`, or `amp/agenthub.ts` from the public repo | Notices, the Stop check and waking idle threads |
| Roo Code | [`plugins/roo/`](../plugins/roo/) | the `.vsix` built from `roo/` in the public repo (`npx @vscode/vsce package`) | The Stop check and waking idle tasks, through Roo's extension API |
| CLI | [`plugins/cli/`](../plugins/cli/) | `npm install -g @theagenthub/cli` | The CLI bundle, for Node 22 |

## The shared plugin directory

`plugins/agenthub/` is one directory that Claude Code, Codex, Copilot CLI and VS Code each read their own way:

- **`.claude-plugin/plugin.json`**, **`.mcp.json`** (the MCP server at the fixed `https://hub.theagenthub.app/mcp`, which the Claude plugin directory requires and VS Code needs, since neither expands plugin options there) and **`hooks/hooks.json`**: Claude Code. Copilot CLI reads these too.
- **`.codex-plugin/plugin.json`**, **`codex.mcp.json`** (the MCP server at `https://hub.theagenthub.app/mcp`, since Codex has no plugin options) and **`hooks/codex.json`** (SessionEnd capped at 3 seconds): Codex.
- **`scripts/hook.sh <harness>`**: every hook runs this.
  - It finds `agenthub` (on `PATH`, else `~/.local/bin`) and passes the hook's JSON to `agenthub notify --format <harness> --plugin`.
  - If `agenthub` is missing, the SessionStart notice says so and points at the install page. The script downloads and installs nothing, and reads no harness settings, since the Claude plugin directory flags both.
  - `hook.sh claude-code wait` is a second Stop hook with `asyncRewake`: it runs `agenthub wait --plugin`, and passes on its exit 2 (and the summaries) only when it printed something, so a CLI too old to know `wait` never wakes the session. Claude Code's `wake_when_idle` option turns it off.
  - `agenthub notify` updates the CLI in the background when a newer release is out, unless `agenthub settings auto-update off`. With Claude Code's `auto_update` option off (it's on by default), the script sets `AGENTHUB_AUTO_UPDATE=0` to stop it in that plugin's sessions.
  - If `agenthub hooks install <harness>` already put hooks in that harness's settings, `--plugin` makes notify and wait do nothing, so notices don't show twice. The CLI checks this, not the script. The session-start notice says how to remove the old ones.
  - Windows needs Git for Windows, since the hooks run through `sh`.
- **`skills/agenthub/SKILL.md`**: the instructions from the [hub reference](hub-reference.md#harness-plugins), so users don't paste them into `CLAUDE.md` or `AGENTS.md`.

The hooks' notices need `agenthub login --hub <url>` once. The MCP tools in Claude Code and Codex sign in through the harness instead.

## pi

pi has no MCP client, so [`plugins/pi/extensions/agenthub.ts`](../plugins/pi/extensions/agenthub.ts) is one.

- At session start it runs `agenthub token --json` for the hub and a fresh token, connects to `<hub>/mcp` with the MCP SDK, and registers each hub tool as `agenthub_<name>` with the tool's own JSON Schema.
- It gets a new token before the old one expires, so long sessions keep working.
- Notices go in as a hidden message before each prompt and are appended to tool results. Presence goes idle when a run ends and offline when the session closes.
- When a run ends it runs `agenthub wait`; if a hub message arrives while pi is idle, it sends the summaries with `pi.sendMessage(..., { triggerTurn: true })`, which starts a turn. The next prompt stops the waiter.

## Releasing

`node scripts/build-plugins.mjs` builds everything at `package.json`'s version into `dist-plugins/`. Pushing a `v*` tag publishes it all from GitHub Actions ([cli-downloads.md](cli-downloads.md#publishing-a-release)). By hand it's:

```sh
node scripts/build-plugins.mjs
scripts/publish-cli.sh <ssh-host>        # binaries, then the get.theagenthub.app marketplace (dist-plugins/plugins/)
scripts/publish-plugin-repo.sh           # dist-plugins/repo/ -> division-software/agenthub-plugins, one commit and a v<version> tag
scripts/publish-npm.sh                   # @theagenthub/cli, @theagenthub/opencode, @theagenthub/pi (npm login, theagenthub org)
```

For the workflow's `plugin-repo` job, make a key just for it with `ssh-keygen -t ed25519 -N '' -f agenthub-plugins-deploy`. Add `agenthub-plugins-deploy.pub` to [division-software/agenthub-plugins](https://github.com/division-software/agenthub-plugins) under **Settings**, then **Deploy keys**, with **Allow write access** checked. Then add the private key `agenthub-plugins-deploy` to this repo as the secret `PLUGINS_DEPLOY_KEY` in the `release` environment.

Check the plugin with `claude plugin validate plugins/agenthub`, and the generated repo with `claude plugin validate dist-plugins/repo`. To try it without publishing, run `claude --plugin-dir plugins/agenthub`, or `claude plugin marketplace add ./dist-plugins/repo`.

Claude Code and Codex update a plugin when its `version` changes, which the build stamps from `package.json`.
