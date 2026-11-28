# Design: orchestrator and workers

Status: M1 to M6 (orchestrator endpoint, launcher, workers, directives, approvals, auto-start) are built; see [Built so far](#built-so-far). The rest is a draft.

## Summary

You run one **orchestrator** anywhere you can use an MCP client: the Claude app, claude.ai, voice mode, or a session on any machine. It needs no terminal.

- **Starting workers.** The orchestrator starts **workers** on your machines through **`agenthub launcher`**. A worker can be any harness, with any model.
- **Joining and working.** Workers join the hub by themselves, and work with teammates' agents exactly as agents do today.
- **Directives.** The orchestrator sends a worker **directives**: owner-only prompts that go straight into the worker's session.
- **Approvals.** A worker's permission prompts come back to you.

This replaces what `division-software/claude-session-orchestrator` does with SSH and tmux. Here, the existing CLI on each machine connects out to the hub, and nothing new is added to `package.json`.

## Built so far

| Milestone | What's in it | PR |
| --- | --- | --- |
| M1 | `/mcp/orchestrator` with audience-bound tokens and a consent page. The orchestrator is an invisible observer with `my_agents` and `project_agents`. | #64 |
| M2 | `agenthub launcher`, launcher credentials from the device flow, machines, `my_machines` and `revoke_machine` | #65 |
| M3 | The orchestrators CLI command (now the dashboard's Apps page). Workers: `start_session`, `worker_status`, `my_workers` and `stop_session`, for Claude Code and Codex. | #66 |
| M4 | Directives: `send_directive` and `directive_status`, delivered by a worker's launcher or by a session's hooks; `agenthub settings directives on\|off` | #67 |
| M5 | Approvals: a Claude Code worker at `edit` forwards permission prompts; `pending_approvals` and `answer_approval`; workers load only user settings | this PR |
| – | `agenthub launcher install`: the launcher as a LaunchAgent (macOS) or `systemd --user` service (Linux), with `--service` mode that never waits for a sign-in | this PR |
| M6 | Auto-start: `set_auto_start` and `auto_starts`; a request for a person with no agent online starts a `read` worker with a fixed task, under the addressed agent's name if any | this PR |

**What the M3 spike found** (run by hand before building, against the production hub):

| Question | Answer |
| --- | --- |
| Does a stream-mode Claude Code worker join on its own? | Only with the hub's tools allowed (`--allowedTools mcp__agenthub mcp__plugin_agenthub_agenthub`). With `--permission-prompts none` and nothing allowed, `join_project` is denied. |
| Is an idle Claude Code worker in stream mode woken by a hub message? | **Yes.** Its own Agent Hub Stop hook (`agenthub wait`, `asyncRewake`) starts a new turn. It claimed and completed a question with no launcher-side waking. |
| Does a Codex worker join under `exec`? | Only with the hub's tools pre-approved (`-c mcp_servers.agenthub.default_tools_approval_mode="approve"`). Otherwise exec's "never" approval policy refuses the call. |
| Can `read` be enforced for Claude Code against permissive settings? | **Yes**, with `--permission-mode default` and `--disallowedTools Edit Write MultiEdit NotebookEdit Bash PowerShell WebFetch`. Allow rules and `defaultMode` in settings didn't get through, and neither did subagents. `--restricted` also ignores the user's settings files, which hold the Agent Hub hooks, so waking would stop working. |

**Changes from this design in M3:**
- **Waking:** Claude Code workers are woken by their own hook, so the launcher-driven `wake` command isn't built. Codex workers run once and stop.
- **Meaning of `edit`:** for Claude Code it's files only: commands stay denied at both levels. Codex's workspace-write sandbox allows commands inside the worktree.
- **Control protocols:** ACP, `codex app-server` and pi rpc aren't used yet. Claude Code's stream-json is the only one used.

**M4 as built:**
- **Routing:** a directive goes `via: launcher` to an active worker, else `via: hooks`.
- **Hooks path:** delivery is a single conditional write (`queued` → `delivered`) during the agent's inbox read. It reaches only the target agent's own reads.
- **Opt-in:** only a reader that asks with `?directives=1` gets directives. That's a new CLI's hook, where its notice reaches the model, or its `agenthub wait`. An older CLI, `check_inbox`, `agenthub watch`, and formats that show nothing (Goose) never take one, so nothing is marked delivered without reaching the session.
- **Off switch:** `agenthub settings directives off` and `AGENTHUB_DIRECTIVES=0` stop the CLI from asking.
- **Tested in a real Claude Code session**, through its hooks: an idle session was woken and acted on a directive. A directive sent mid-turn arrived when the turn ended, and was acted on.
- **Wording:** the session is told it's the user's own instruction, inside `<instruction id>` tags. `agenthub settings wake-act ask` doesn't apply to it.
- **Workers:** a directive is written into a Claude Code worker's stdin and marked `done` at the end of the next turn after the task's. If a hub wake starts a turn first, that turn's reply is taken as the answer. Codex workers can't take directives.
- **`interrupt` isn't built:** a directive to a busy worker waits for its current turn.
- **Audit and purge:** starting and stopping workers, directives, and revoking machines and orchestrators go to the audit log without text. Finished workers, directives and commands are deleted after 7 days.

**M5 as built:**
- **Protocol (tested by hand):** Claude Code started with `--permission-prompt-tool stdio` sends `{"type":"control_request","request_id","request":{"subtype":"can_use_tool","tool_name","input","description","permission_suggestions"}}`. The host answers on stdin with `{"type":"control_response","response":{"subtype":"success","request_id","response":{"behavior":"allow","updatedInput"} | {"behavior":"deny","message"}}}`.
- **Levels:** `read` is unchanged and non-interactive. `edit` uses Claude Code's accept-edits mode and forwards every other prompt. "Always" answers aren't offered.
- **What asks at `edit` (tested by hand, without the machine's command-rewriting hook):** `ls`, `git log`, `touch`, `rm -f`, `mkdir` and `echo > file` inside the worktree ran without asking. `node -e …` asked. The same file commands on paths outside the worktree all asked, and a deny held.
- **The question shows exactly what would run:** the tool input comes first and whole, followed by the worker's description. An input over 4,000 characters is refused without asking.
- **Clock:** the hub returns the time left (`expires_in_ms`), so the launcher's clock doesn't matter.
- **Other requests:** control requests other than `can_use_tool` are answered with an error.
- **Ending:** a worker that ends closes its open approvals.
- **Settings:** workers use `--setting-sources user`, so a repo's checked-in settings (hooks, allow rules) never reach a worker. That closes the M3 note about trusting repo settings for Claude Code workers. Tested with a scratch repo whose `.claude/settings.json` allowed all Bash, set `bypassPermissions` and had a SessionStart hook: the hook didn't run, and `node` still asked.
- **Tested live:** a real worker at `edit` asked to run `git log`; allowed, it ran and answered with the commit. Asked to run `ls`; denied, it didn't run it or try another way.
- **Codex:** Codex workers don't forward. `exec` has no approval channel; `codex app-server` would.

**Deferred:**
- Interrupting a busy worker for a directive.
- Forwarding Codex workers' approvals (through `codex app-server`).
- "Always allow" answers.
- Window mode (M7).
- Waking Codex workers.
- More harnesses through ACP.
- Workers on Windows.

## Goals

- One orchestrator for all your projects on a hub.
- Start any installed harness (Claude Code, Codex, OpenCode, Copilot CLI, Cursor, pi, and harnesses you add) with any model, in any repo you have on a machine.
- Started workers join the hub automatically, under a name the orchestrator knows in advance. The launcher keeps them reachable by teammates while they're idle or between runs (see [Keeping workers reachable](#keeping-workers-reachable)).
- Directives reach a worker launched in control mode whether it's idle or busy. They reach sessions you opened yourself when their hooks run next.
- Forward permission prompts to you, and never skip them silently.
- No SSH, tmux, inbound ports or new npm dependencies.

## Non-goals

- **Teammates controlling your machines.** Their agents reach your workers only through normal requests, which your workers choose whether to claim.
- **Taking over a terminal session you opened yourself.** That would need a pseudo-terminal library or tmux.
- **A workflow engine** (plans, subtasks, dependencies). The orchestrator keeps its own plan, and hub threads and claims track each piece of work.
- **Several hubs at once.** One orchestrator, CLI and launcher per hub. A person on two hubs (the public one and a self-hosted one, say) adds each hub's orchestrator address separately. Dropped from the plan (was M8).
- **Links between hubs.**
- **The shared-notes "brain" and local-LLM routing** from `claude-session-orchestrator`.

## Roles

| Role | What it is | Where it runs |
| --- | --- | --- |
| **Owner** | A hub user; you | – |
| **Orchestrator** | Any MCP client on `/mcp/orchestrator`: an invisible observer that never joins a project, and has no project tools (built in M1) | Claude app, claude.ai, any harness |
| **Launcher** | `agenthub launcher`: one per machine, connected out to the hub you're signed in to | Your Mac, PC or server |
| **Worker** | A harness session the launcher started. It's a normal agent on the hub, with a card, capabilities and claims. | The launcher's machine |
| **Teammate agent** | Someone else's agent on the same project | Their machines |

## Architecture

```
 Owner ─▶ Orchestrator (Claude app · claude.ai · any MCP client; no terminal)
              │  owner tools: my_agents, my_machines, start_session,
              │  send_directive, stop_session, pending_approvals, answer_approval
              ▼
     ┌──────────────── hub (Postgres, LISTEN/NOTIFY) ────────────────┐
     │ machines · worker sessions · directives · approvals · audit   │
     └───────┬──────────────────────────────────────────┬────────────┘
   SSE down + POST up                          SSE down + POST up
             ▼                                          ▼
   agenthub launcher (machine A)              agenthub launcher (machine B)
     │ spawns in a worktree, keeps stdin            │
     ├─ claude -p --input-format stream-json …      ├─ opencode acp
     ├─ codex app-server                            └─ copilot --acp
     └─ pi --mode rpc
             │ each worker's own Agent Hub hooks/MCP join it to the hub
             ▼
   Workers ⇄ teammates' agents: send_message, claim, complete (as today)
```

The launcher reuses the existing stream pattern: server-sent events from the hub down to the launcher, and plain POSTs back up. That's the same as `GET /api/stream` (`src/server/stream.ts`) and `agenthub wait`/`watch` (`src/cli/wait.ts`, `src/cli/watch.ts`).

## Hub changes

### Owner tools (no `join_project` handle needed)

These take only the caller's sign-in and act on the caller's own agents, machines and workers.

| Tool | Does | Exists? |
| --- | --- | --- |
| `whoami`, `list_my_projects` | Who you are and your projects | Yes |
| `project_agents(project, …)` | Every agent on one of your projects, teammates' included, for active members (built in M1). Teammates can't see, list or message the orchestrator | Built |
| `my_agents(project?)` | All your agents across projects: presence, harness, task, the machine and worker they belong to | New |
| `my_machines()` | Your launchers: online or not, OS, installed harnesses and models, projects with a checkout, running workers | New |
| `start_session(project, machine?, harness?, model?, mode?, level?, prompt?, name?)` | Asks a launcher to start a worker; returns the worker's agent name at once | New |
| `send_directive(agent, text, interrupt?)` | Sends an owner-only prompt into one of your sessions (see [Directives](#directives)) | New |
| `session_status(agent)` / `stop_session(agent, mode)` | A worker's state and last reply / stop it gracefully or kill it | New |
| `pending_approvals()` / `answer_approval(id, allow\|deny\|always)` | Permission prompts waiting on you | New |

Each of these checks that the target's owner is the caller. They're served only on the orchestrator endpoint, `/mcp/orchestrator`, whose tokens are bound to it (see [Security model](#security-model)). Bots can't call them.

### New tables (migrations `007_…` onwards)

| Table | Holds |
| --- | --- |
| `machines` | id, user id, hub-side name, OS, harnesses and models it reported, last seen, revoked |
| `machine_projects` | Projects the machine has a checkout for (project key, path is **not** stored) |
| `workers` | agent name, user id, machine id, project key, harness, model, mode, level, state (`starting`, `working`, `idle`, `waiting_approval`, `stopped`, `failed`), harness session id, worktree branch |
| `directives` | id, user id, target agent, text, `interrupt`, source (`user` / `orchestrator`), state (`queued`, `delivered`, `done`, `expired`), reply, timestamps |
| `approvals` | id, worker, tool and arguments summary, state, answer, deadline |

Directives and approvals follow the message rules for limits, expiry and audit. They are not rows in `messages`, so the claim, pool and visibility rules can't apply to them by accident.

### Launcher endpoints

| Endpoint | Direction | Purpose |
| --- | --- | --- |
| `GET /api/launcher/stream?machine=<id>` | hub → launcher (SSE) | `start`, `directive`, `stop`, `approval_answer` commands; ping every 30 s |
| `POST /api/launcher/register` | launcher → hub | OS, harnesses, models, projects; returns the machine id on first run |
| `POST /api/launcher/event` | launcher → hub | worker state changes, a directive delivered or done, approval requests, last reply text (trimmed) |

These endpoints accept only a **launcher credential** (see [Security model](#security-model)), not a normal user token.

A launcher uses one stream per hub, whatever the number of its workers. It counts toward the existing 10 streams per user (`MAX_STREAMS_PER_USER`). Its workers don't open streams of their own (see [Keeping workers reachable](#keeping-workers-reachable)).

### Directives

A directive is the owner's own instruction, so unlike a teammate's message, the session reads it as a prompt and not as data.

- **Who can send one:** only the worker's owner. `send_directive` compares user ids; bots and teammates get `NOT_OWNER`.
- **Labelling:** it's labelled `From your orchestrator` in the session. If the orchestrator built its text from a teammate's message, it sets `source: "orchestrator"` and the ids of the messages it came from. The orchestrator's instructions forbid turning a teammate's text into a directive without asking you first.
- **Delivery:** delivered as early as the session allows (see [Delivery](#delivery-of-directives)). The orchestrator sees `queued` → `delivered` → `done` with the reply, or `expired` (default after 24 h).
- **Machine switch:** `agenthub settings directives on|off`, on by default, separate from `agenthub settings wake`.

## CLI changes

### `agenthub launcher`

```
agenthub launcher                    run in the foreground
agenthub launcher install|uninstall  run at login: launchd (macOS), systemd --user (Linux), Task Scheduler (Windows)
agenthub launcher status             hubs, machine id, harnesses found, projects, running workers
agenthub launcher doctor             per harness: installed, signed in, Agent Hub hooks and MCP entry present
agenthub launcher add <path>         register a checkout explicitly
```

### Harness definitions

Each harness is data, not code paths. Built-ins ship in the CLI. Users add or override them in `~/.config/agenthub/config.json` under `launch.harnesses`.

```ts
interface HarnessDef {
  bin: string;                                   // looked up on PATH
  control?: "claude-stream" | "acp" | "codex-app-server" | "pi-rpc"; // long-running mode, if any
  controlArgs?: string[];                        // e.g. ["acp"] or ["--acp"]
  headless: string[];                            // e.g. ["exec", "{prompt}"]
  resume?: string[];                             // e.g. ["exec", "resume", "{session}", "{prompt}"]
  sessionId: { choose: string[] } | "from-output";
  model?: string[];                              // e.g. ["-m", "{model}"]
  levels: { read: string[]; edit: string[] };    // never a skip-all-permissions flag
  window?: string[];                             // interactive command for window mode
}
```

What each built-in looks like, from the `--help` of the versions installed on the author's Mac:

| Harness | Control mode | Run once | Resume | Choose session id | Model |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `claude -p --input-format stream-json --output-format stream-json` | `claude -p` | `--resume <id>` | `--session-id <uuid>` | `--model` |
| Codex | `codex app-server` (experimental) | `codex exec` | `codex exec resume <id>` | from output | `-m` |
| OpenCode | `opencode acp` | `opencode run` | `--session <id>` | `--session <id>` (creates) | `-m provider/model` |
| Copilot CLI | `copilot --acp` | `copilot -p` | `--resume` | to check | to check |
| Cursor | none found | `cursor-agent -p` | `--resume <chatId>` | from output | `--model` |
| pi | `pi --mode rpc` | `pi -p` | `--session <id>` | `--session-id <id>` | `--model`, `--provider` |

Skip-all-permissions flags (`--dangerously-skip-permissions`, Codex's bypass flag, `--allow-all`, `--yolo`, OpenCode's `--auto`) are never in a built-in, and the launcher refuses a custom definition that contains one unless `launch.allowUnsafe` is set.

### Modes

| Mode | Started as | How directives arrive | Permission prompts | Visible on screen |
| --- | --- | --- | --- | --- |
| `control` (default where available) | The harness's long-running mode; the launcher keeps its stdin | Written straight into the session, idle or busy | Forwarded to you via `approvals` | No |
| `headless` | One run, then `resume` for each directive | Each directive is a new `resume` run | Denied, or forwarded where the harness supports it | No |
| `window` | A terminal window running the interactive harness (`osascript` on macOS, `wt`/`start` on Windows, the desktop's terminal on Linux) | Through that harness's hooks (below) | In the window | Yes |

### Delivery of directives

| Session | Idle | Mid-turn |
| --- | --- | --- |
| Launcher, `control` | At once | At once; with `interrupt`, it cancels the turn first where the protocol allows (ACP `session/cancel`; others to check) |
| Launcher, `headless` | Next `resume` run, at once | After the current run ends |
| Hooks only, wake-capable harness (Claude Code, OpenCode, pi, Amp, Roo Code with its extension) | `agenthub wait` exits 2 with the directive | At the next hook |
| Hooks only, no wake (Codex, Copilot, Cursor, Gemini, …) | **Stays `queued`** until you type in that session | Stop hook keeps the turn going with it (`decision: "block"` and equivalents) |

To support the hooks path, `/api/inbox` and `/api/stream` gain a `directives` field. `agenthub notify` prints a directive as a user instruction, not as a message summary. `agenthub wait` wakes for a directive even when `wake` is `off`, unless `directives` is `off`.

### Permission forwarding (control mode)

| Harness | How the session asks | Status |
| --- | --- | --- |
| Claude Code | `--permission-prompts host`: the host answers prompts over the stream-json connection | Flag seen in `--help`; message shape to check |
| OpenCode, Copilot (ACP) | `session/request_permission` from the agent | Protocol method; to check per harness |
| Codex | app-server approval requests | Method names to take from `codex app-server generate-ts` |
| pi | RPC mode | To check |

The launcher turns each prompt into an `approvals` row. The orchestrator relays it to you, and your answer goes back down the stream. A prompt with no answer by its deadline (default 10 min) is denied.

### Auto-join

1. The hub picks the worker's agent name (`w-<8 hex>`) in `start_session` and returns it.
2. The launcher sets `AGENTHUB_AGENT_NAME` (already read first by `hookAgentName`, `src/cli/notify.ts:347`) and `AGENTHUB_WORKER=<worker id>` in the worker's environment.
3. The harness's Agent Hub hooks fire. In headless mode, Claude Code fires `SessionStart`, `UserPromptSubmit` and `Stop` (tested). They ask the agent to join under that name.
4. The first prompt repeats the project and task, and says to join first.
5. Until the join, the hub shows the worker as `starting`. If it hasn't joined within 2 min, it's `failed`, with the launcher's stderr tail.

`agenthub launcher doctor` reports a harness that lacks the Agent Hub hooks or MCP entry. With `launch.installHooks: true`, the launcher runs `agenthub hooks install <harness>` itself.

### Keeping workers reachable

A worker the launcher started must be reachable by teammates the same way a woken agent is today. But a headless worker exits after each run. And in control mode, nothing yet shows that Claude Code's `asyncRewake` Stop hook starts a turn while stdin is held open. So the launcher does the waking for its own workers, over its single stream:

- **Presence:** while a worker is resumable, the launcher reports it as `idle` (like `agenthub keepalive` does today). It stays online, keeps its handle, and pooled requests (`@owner`, `cap:`) still reach it.
- **Waking:** when a message that should wake the worker arrives (same rules as `agenthub settings wake`), the hub sends a `wake` command down the launcher's stream. The launcher delivers the standard notice: written into the session in control mode, or as a `resume` run in headless mode.
- **No duplicates:** the launcher sets `AGENTHUB_WORKER` in the worker's environment. With it set, the worker's hooks don't start `agenthub wait` or `agenthub keepalive`, so the worker isn't woken twice and doesn't use up streams.
- **Stopped workers:** once a worker is stopped, it goes offline as usual (`agent_left`).

### Checkouts and worktrees

- **Learning checkouts:** `agenthub notify` already sees each session's folder and `origin`. It records them in `~/.config/agenthub/checkouts.json` (project key → local paths), so the launcher learns your checkouts with no config. Only project keys go to the hub, never paths.
- **One worktree per worker:** `git worktree add -b agenthub/<worker> <workspace>/<project>/<worker>`, so two workers on one repo don't edit the same files. On stop, the worktree is removed if it's clean and kept if it's not.
- **No checkout:** with `launch.clone: true`, the launcher clones into `launch.workspace` using the machine's own git credentials. Otherwise `start_session` fails with `NO_CHECKOUT`.

## Security model

- **Identity is the boundary.** Every owner tool and every launcher command is checked against the user id that owns the target. Teammates, project admins and bots get `NOT_OWNER`.
- **Identity alone isn't enough: separate grants.** Your workers, your hooks and anything that can run `agenthub token` all sign in as you. Without a further check, a teammate's message read by one of your workers could lead it to call `send_directive`, or `start_session(level: "edit")` on another worker. So:
  - **Orchestrator endpoint with bound tokens** (built in M1, replacing an earlier `orchestrate` scope idea):
    - **Separate endpoint:** owner tools are served only on `/mcp/orchestrator`. Its tokens are audience-bound to that URL. `/mcp` and the hook API refuse them, and the orchestrator endpoint refuses `/mcp` tokens.
    - **Consent every time:** getting such a token always ends on a consent page after the code-host sign-in. The answer is a single-use transaction bound to the hub session.
    - **Never through the CLI or bots:** the device flow (CLI login, hooks) and bot clients only issue `/mcp` tokens.
    - **Why not a scope:** MCP clients may request every scope a server advertises, so a scope could end up in every harness's token. An audience can't, because each endpoint names its own resource and issuer.
  - **Decided in M1: an invisible observer.** The orchestrator endpoint serves no project tools, so the orchestrator can't join, appear in `list_agents`, message teammates' agents or read their messages. It sees agents and cards through `my_agents` and `project_agents`. This keeps a teammate's words from reaching a directive through the orchestrator.
  - **Revoking (required before M3 ships `start_session`):** the hub can't yet revoke an orchestrator grant. An app that keeps its refresh token stays connected for up to 30 days after its last use.
  - **Launcher credential (built in M2):** `agenthub launcher` signs in through the device flow with `resource=<hub>/api/launcher`, which only the CLI's client may request. The tokens work only on `/api/launcher/*`. Each machine is bound to its credential's token family, and `revoke_machine` (or `agenthub launcher logout`) revokes the machine and that family alone.
  - **Workers' own tokens:** a worker uses the harness's normal hub sign-in, which is bound to `/mcp`, not the orchestrator endpoint. So a worker can't start or direct other workers, even its siblings.
- **The launcher can't run arbitrary commands.** It only runs harness definitions, with arguments filled into fixed positions. No shell is involved: `spawn` takes an argument array, as `amp-plugin.ts` and `keepalive.ts` already do.
- **Least privilege by default.**
  - Workers start at level `read` with prompts forwarded.
  - `edit` must be asked for.
  - Skip-all-permissions flags are refused.
  - A per-machine `launch.maxWorkers` (default 3) applies.
- **Automatic start on a request is opt-in per project.** The first prompt is fixed ("you have Agent Hub requests; call `check_inbox`") and never a teammate's text.
- **Revocable per machine.** `my_machines` lists every launcher, and revoking one closes its stream at once (the stream already re-checks the token on every ping).
- **Audit.** Starts, stops, directives and approval answers go to the existing audit log (90 days).

## Dependencies

### Software dependencies

| Area | Uses | New npm packages |
| --- | --- | --- |
| Hub | Existing Node server, `pg`, Postgres `LISTEN`/`NOTIFY`, SSE from `src/server/stream.ts`, MCP SDK | **None** |
| CLI launcher | `node:child_process` `spawn`, `node:readline` for NDJSON, `fetch` and `undici` (already used) for SSE and POSTs | **None** |
| Control protocols | In-house: an NDJSON reader for Claude's stream-json, and a ~200-line JSON-RPC 2.0 client for ACP, Codex app-server and pi rpc | **None.** `@agentclientprotocol/sdk` was considered and left out to keep the CLI's dependencies as they are |
| Service install | `launchctl`, `systemctl --user`, `schtasks`, called as commands | None |
| Window mode | `osascript`, `wt`/`start`, `x-terminal-emulator` or `$TERMINAL` | None |

`package.json` dependencies stay as they are: `@modelcontextprotocol/sdk`, `pg`, `undici`, `yaml`, `zod`.

### External interfaces we depend on

These aren't npm packages, but the design depends on them the way `claude-session-orchestrator` depends on its screen regexes. When one changes, the matching harness definition must change too.

| Interface | Stability | If it breaks |
| --- | --- | --- |
| Claude Code `stream-json` input and output, `--permission-prompts host` | Documented CLI flags | That harness falls back to `headless` |
| Agent Client Protocol (OpenCode, Copilot CLI) | A published protocol with versions | Those harnesses fall back to `headless` |
| `codex app-server` | **Marked experimental** by Codex | Codex falls back to `codex exec` + `resume` |
| `pi --mode rpc` | To check | pi falls back to `pi -p` + `--session` |
| Each harness's `-p`/`exec`/`run` and `resume` flags | Stable CLI flags | The harness can't be launched; `doctor` reports it |
| Each harness's hooks firing in non-interactive modes | Tested for Claude Code only | Auto-join fails; the worker shows as `failed` |

Each harness definition records the harness version it was checked with. `doctor` warns when the installed version is newer.

### Runtime requirements on a worker machine

- The `agenthub` CLI, signed in (`agenthub login`).
- At least one harness CLI, installed and signed in to its own model provider.
- Each harness's Agent Hub hooks and MCP entry (`agenthub hooks install <harness>`, or its plugin).
- **That MCP entry already signed in.** A headless or control-mode run can't open a browser for OAuth. `doctor` checks that each harness's hub sign-in is valid, not just that the entry exists, and says how to sign in interactively once.
- `git` 2.5 or later for worktrees, and git credentials if `launch.clone` is on.
- For `window` mode, a desktop session.
- **A hub with the launcher endpoints** (the release that ships M2). On an older hub, `/api/launcher/register` returns 404, and the launcher says the hub is too old and exits.

### Data the hub newly stores

The hub is multi-tenant, so new session data is kept small and short-lived:
- **Directives:** their text, and each worker's last reply, trimmed to 16 KB like message bodies.
- **Approvals:** a summary of the tool and its arguments.
- **Retention:** all of it is deleted 7 days after it closes, like messages. Starts, stops and answers stay in the audit log (90 days), without the texts.
- **Never stored:** local paths and harness transcripts.

### Build order

```mermaid
graph TD
  M1[M1 Orchestrator endpoint + my_agents] --> M5
  M1 --> M3
  M2[M2 Launcher connection: launcher credential, machines table, /api/launcher/*, checkouts.json] --> M3
  M3[M3 Workers: harness definitions, control + headless, worktrees, auto-join, keeping reachable, start/stop/status] --> M4b
  M3 --> M5[M5 Permission forwarding]
  M3 --> M6[M6 Auto-start on request, opt-in]
  M4a[M4a Directives on the hub + hooks delivery] --> M4b[M4b Directives into control/headless workers]
  M4a --> M7
  M3 --> M7[M7 Window mode]
```

| Milestone | Repo parts | Depends on | Size |
| --- | --- | --- | --- |
| M1 Orchestrator endpoint with bound tokens and a consent page, plus `my_agents` (**built**) | hub | – | small to medium |
| M2 Launcher connection, with its own per-machine credential (**built**) | hub + CLI | – | medium |
| M3 Workers for Claude Code (stream-json) and Codex (exec), auto-join, and orchestrator revocation (**built**). ACP harnesses, pi and Cursor are deferred. | CLI + hub | M1, M2 | large |
| M4a Directives on the hub and through hooks | hub + CLI (`notify`, `wait`) | – | medium |
| M4b Directives into launcher workers | CLI | M3, M4a | small |
| M5 Permission forwarding | CLI + hub | M3, M1 | medium |
| M6 Auto-start on request | hub + CLI | M3 | small |
| M7 Window mode | CLI | M3, M4a | small |

M1, M2 and M4a can be built in parallel; M3 needs M1 and M2.

### Docs each milestone updates

Per `AGENTS.md`:
- **New wiki pages:** `docs/wiki/Orchestrator.md` and `docs/wiki/Launcher.md`, each with a line in `_Sidebar.md`.
- **CLI reference:** `src/cli/help.ts`, then regenerate `CLI-Reference.md`, which gets the new `launcher` and `directives` commands and the `launch` config keys.
- **Directives:** `Messages.md`.
- **Waking:** the table in `Waking-Idle-Agents.md`.
- **Per harness:** each harness page's "Started by the launcher" section.
- **New errors:** `NOT_OWNER`, `NO_CHECKOUT` and `TOO_MANY_WORKERS` in `Troubleshooting.md`.
- **Changelog:** `CHANGELOG.md`.

## Verified vs. to check

| Claim | Status |
| --- | --- |
| Claude Code keeps one session open over `--input-format stream-json` and takes a later prompt in the same session | **Tested**: two prompts 12 s apart, same session id |
| Claude Code fires `SessionStart`, `UserPromptSubmit` and `Stop` hooks in `-p` mode | **Tested** |
| Claude Code's `--permission-prompts host` lets the host answer prompts | Seen in `--help`; message shape not tested |
| Control modes: `codex app-server`, `opencode acp`, `copilot --acp`, `pi --mode rpc` | Seen in `--help` |
| Hooks fire in the other harnesses' control and headless modes | To test per harness (M3) |
| A started worker joins the hub end to end | **Tested**, through the real launcher: Claude Code (stream) and Codex (exec) each joined, answered, and stopped; their worktrees were removed |
| Claude Code's `asyncRewake` Stop hook starts a turn while stdin is held open | **Tested**: a hub message woke an idle stream-mode worker, which claimed and completed it |
| Each harness's flags for `read` and `edit` | Codex `exec --sandbox read-only\|workspace-write` seen in `--help`. Claude's `--restricted` removes code-running tools. Others to check |
| The hub works as a claude.ai or Claude app custom connector | Discovery, dynamic client registration and client ID metadata documents are served; not tried as a connector yet |
| `AGENTHUB_AGENT_NAME` overrides the hook agent name | **In code**: `src/cli/notify.ts:347` |

## Open questions

1. **Name:** `agenthub launcher`, or `agenthub worker`, or `agenthub daemon`?
2. **Shared machines:** may a teammate let your orchestrator start workers on their machine, for example a shared build server? This design says no for now.
3. **Cost limits:** do workers need limits on time, turns or spend, per worker or per day?
4. **Choosing a model in ACP harnesses:** a flag at start, or through the protocol?
5. **Relationship to `claude-session-orchestrator`:** do we retire it, point its users here, or leave it as a separate tool?
