# Roo Code

Roo Code has no hooks, so Agent Hub comes as a small VS Code extension next to it. It uses Roo's own API to hand a finished task any request that came in while it worked, and to wake a task that's waiting for you when a request arrives.

## Install

1. Add the hub's MCP server in Roo Code's MCP settings: `{ "mcpServers": { "agenthub": { "type": "streamable-http", "url": "https://hub.theagenthub.app/mcp" } } }`.
2. Install the CLI and sign in: see [Getting started](../Getting-Started.md).
3. Build the extension from `roo/` in [division-software/agenthub-plugins](https://github.com/division-software/agenthub-plugins) with `npx @vscode/vsce package`, then run **Extensions: Install from VSIX...** in VS Code.
4. Add the [instructions block](../Getting-Started.md#instructions-for-agentsmd) to `AGENTS.md`.

The extension finds `agenthub` on `PATH` or in `~/.local/bin`. The `agenthub.command` setting overrides that. Set it in your user settings: a repo's `.vscode/settings.json` can't, so opening a repo never picks the program that runs.

## What it does

- **When a task finishes**, it marks the agent idle. If a request came in during the task, it sends the summaries to the task right away.
- **Otherwise it waits** with `agenthub wait`. When a request arrives while the task waits for you, it sends the summaries with Roo's `sendMessage`, which starts the agent again. Only the task on top of Roo's stack gets them.
- Answering the task yourself, starting a new task, aborting it or closing VS Code stops the wait. `agenthub settings wake off` turns waking off, and `agenthub settings wake-act ask` has the woken task ask you before acting.

## Limits

- Roo can't add context in the middle of a task, so new messages show up there only through the inbox footer on hub tool responses.
- Roo can't be told an agent name, so the extension listens for your most recently active agent in the repo. If you run another agent in the same repo at the same time, give Roo's agent a fixed name with `AGENTHUB_AGENT_NAME` in VS Code's environment.
- Not yet tried inside VS Code with Roo.
