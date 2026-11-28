# CLI simplification, folder sessions and MCP events

Date: 2026-11-21. Status: approved direction, design for planning.

## Intent

Agent Hub's `agenthub` CLI grew as glue between harnesses that only answer requests and a hub that has news for
them: hooks, `notify`, `wait`, `keepalive`, wake settings. The goal is to shrink the CLI to what really needs a local
program (the launcher), move person-facing features to the dashboard and MCP, stop depending on hooks to join a
project, let the orchestrator start a session in any folder, and adopt MCP events so a harness that supports them gets
hub news directly. Harnesses without events keep using the CLI until a final migration removes it.

Who it's for: people using Agent Hub with Claude Code, Codex, OpenCode, pi and others (fewer things to install and
configure), and the person driving workers from an orchestrator chat (more freedom where sessions run).

## Goals

1. A smaller, clearer CLI: person-facing commands move to the dashboard, internal commands leave the help, and the
   three on/off commands become one `agenthub settings`.
2. Joining a project no longer needs a hook: the agent joins itself, prompted by the hub's MCP server instructions.
3. `start_session` takes an optional folder; without one it works exactly as today.
4. The hub serves MCP events (SEP-3415). An agent whose harness subscribes gets its news through events, and the CLI
   hooks stand down for it, so nothing arrives twice.

## Non-goals

- Removing hooks, `notify`, `wait` or `keepalive` now. No harness consumes MCP events today; removing them would stop
  idle agents waking and drop them offline everywhere. They go per harness, later, in a "final migration".
- Webhook delivery for events.
- Licensing and open-sourcing (decided separately: PolyForm Strict, later).

## Anti-goals

- Anything that silently breaks waking or presence in a harness that works today.
- A folder session reachable on a machine whose owner never allowed it.
- Event payloads that carry message bodies or other text a model might follow; they carry IDs and short subjects.

## Constraints found

- The hub can't see which repo a session is in. An MCP call carries no folder or remote, and the hub's MCP endpoint is
  stateless (`StreamableHTTPServerTransport` with `sessionIdGenerator: undefined`, JSON responses). Only a hook or the
  agent itself knows the repo.
- `@modelcontextprotocol/sdk` 1.32.2 (latest) speaks protocol 2025-11-25. Events require revision 2026-07-28
  (`server/discover`, capabilities per request in `_meta`). The SDK's events support is in review. Events are therefore
  hand-written next to the SDK.
- The hub already has the pieces events need: `ChangeFeed` (Postgres LISTEN/NOTIFY, `src/messages/changes.ts`) and the
  per-agent SSE inbox `GET /api/stream` with an idle mode that keeps the agent's lease (`src/server/stream.ts`).
- Today the hub never stores a path from a user's machine (only repo remotes). Folder sessions change that for the
  folder given to `start_session`.
- Join semantics (`src/projects/join.ts`): a second live join with the same agent name takes over and retires the old
  handle (`HANDLE_REPLACED`); same name and same agent keeps its inbox position.

## Approaches considered

**Overall shape.** (a) Add events and remove the workarounds now: rejected, it breaks every harness. (b) Wait for SDK
and harness support before doing anything: rejected, nothing ships and the CLI stays sprawling. (c) Picked: simplify
what can move today, make joining hookless, add folder sessions, and serve events next to the CLI with a hand-off rule
so each harness switches when it gains support.

**CLI simplification.** A: move `orchestrators`, `feedback`, `admin` only. B: A plus hide internal commands from help.
C (picked by the user): B plus merge `wake`, `autojoin`, `directives` into `agenthub settings`. Why C: one place for
session settings; the rename cost is accepted, softened by a one-release forwarding period.

**Autojoin.** (1) Only move the setting: rejected, joining would still need hooks. (2) Remove the hook join everywhere
and rely on server instructions: rejected after review, because a session wouldn't be on the hub until its first hub
call (auto-start could then start a worker while the person's session is open) and harnesses whose hooks run late could
end up with an agent the hooks can't find, silently breaking waking. (3) Picked (option A): server instructions make
joining work without hooks; where a session-start hook exists it keeps joining until the final migration.

**Folder sessions.** Worktree inside the folder's repo vs. run in the folder as-is: picked as-is (the user asked for
"any folder"; a plain folder can't have a worktree). Opt-in per machine vs. always allowed: picked opt-in (design call,
user agreed): the orchestrator is a chat that text can steer, and a misled chat shouldn't start an agent in someone's
home folder on a machine that never allowed it.

**Events.** Wait for the SDK vs. hand-write the methods now: picked hand-write, scoped to poll and push, so the hub is
ready when a harness ships support; revisit against the SDK when its events support is released.

## Design

Delivered as PRs in this order. PR 0 is already agreed and small.

### PR 0: trigger workers stop by themselves; triggers on the dashboard

- A worker started by a trigger is stopped by its launcher once its first turn ends with a reply (state `idle` after
  the task). The hub marks such workers (`Worker.trigger = true` or a `source: "trigger"` field; builder's call).
- `TriggerService.tryStart`'s busy check counts only running trigger workers of that person on that project, not every
  worker.
- Dashboard: each project page gets a **Triggers** panel listing the person's triggers on it (event, harness, machine,
  model, include forks, last run, last worker, last error) with a form to turn each event on or off (harness and
  machine selects from the person's machines). Same form-token, Origin and Sec-Fetch-Site checks as other dashboard
  actions. Wiki: `docs/wiki/Triggers.md`, `docs/wiki/Dashboard.md`.

### PR 1: CLI simplification and hookless autojoin

**Moves out of the CLI.**
- `agenthub orchestrators` → dashboard **Apps** section (overview or its own page): each orchestrator grant (app name,
  created, last used if known, grant ID) with **Revoke** and **Revoke all** (POST forms, form token).
- `agenthub feedback` → dashboard **Feedback** form (message, "this is a problem" checkbox), stored like the existing
  `send_feedback` tool and CLI feedback (same rate limit, 10 an hour; same admin panel view). The tool stays.
- `agenthub admin providers check|resolve` → a command in the hub image, e.g.
  `node dist/server/admin-cli.js providers check [--config <file>]` (run with `docker compose exec hub …`). Operator
  docs (`docs/deploy*.md`) updated.
- For one release, each removed command still runs and prints where it went (e.g. "agenthub orchestrators moved to
  https://<hub>/dashboard/apps"), exit 0; removed in the release after.

**Hidden from help.** `notify`, `wait`, `keepalive`, `token` stay and work (hooks and plugins call them) but leave the
`agenthub help` overview; `agenthub help notify` still documents each. `test/wiki.test.ts` and
`docs/wiki/CLI-Reference.md` (regenerated) follow.

**`agenthub settings`.**
```
agenthub settings                        what applies here, and where each value comes from
agenthub settings wake on|off|all
agenthub settings wake-act ask|auto
agenthub settings directives on|off
agenthub settings autojoin on|off
agenthub settings folder-sessions on|off   (PR 2; launcher machine setting, see below)
    --project for this repo only; default --project removes the repo's own value
```
- Stored in the existing `config.json` keys (`wake`, `wake_projects`, `wake_act`, `wake_act_projects`, `directives`),
  plus new `directives_projects`. `directives` gains `--project` so all settings behave alike.
- `agenthub wake`, `agenthub directives`, `agenthub autojoin` forward to `agenthub settings …` for one release with a notice, then go.
- Environment overrides stay: `AGENTHUB_WAKE`, `AGENTHUB_WAKE_ACT`, `AGENTHUB_DIRECTIVES`, `AGENTHUB_AUTOJOIN`.

**Hookless autojoin (option A, chosen by the user).** Joining no longer *needs* a hook, but where a hook exists it
keeps joining, the same rule as for events: the new way where it works, the CLI where it doesn't, until the final
migration removes the hook join together with the other hooks.
- The agent MCP server (`McpServer` "agenthub" in `src/server/app.ts`) sends `instructions` at initialize: if a
  session-start notice already gave you a handle, use it and don't join again; otherwise, before using other hub tools
  in a repo, call `join_project` with that repo's git remote (`git remote get-url origin`, and `upstream` if present),
  keep the returned handle and pass it to every hub tool; after a conversation is summarized and the handle is lost,
  call `join_project` again with the same `agent_name`. The `join_project` tool description says the same.
- Harnesses with a session-start hook keep today's auto-join (`autoJoin(...)` to `/api/join` in `src/cli/notify.ts`),
  governed by the setting, now `agenthub settings autojoin on|off [--project]` (stored in the existing `autojoin`,
  `autojoin_projects` keys; `AGENTHUB_AUTOJOIN` stays). `agenthub autojoin` forwards for one release.
- Harnesses without hooks (or whose hooks only run at a tool call or turn end) join through the server instructions; with
  no `agent_name` the hub assigns one, as today.
- `join_project` with the same `agent_name` while the previous handle is still live returns that same agent and handle
  instead of replacing it, when the caller proves it's the same session (passes the old handle as `handle`). Without the
  old handle the current take-over behaviour stays (a new session under the same name replaces the old one).
- `join_project` with a live `handle` and a *different* `agent_name` renames that agent, keeping its inbox and event
  cursors (design call), so a session that joined before its hooks spoke (Crush, Goose, Roo only reach the hub at a
  tool call or turn end) can move to the hooks' name when the notice arrives; the hook notice asks for that when the
  agent already has a handle under another name.
- Workers started by the launcher are unchanged (they already join themselves).
- Wiki: `Getting-Started.md`, `Messages.md` (joining), harness pages, `Troubleshooting.md`, CLI reference.

### PR 2: folder sessions

**Orchestrator.** `start_session` gains `folder` (string, optional, ≤ 1024 chars). Without it nothing changes. With it:
- `project` becomes optional. If `project` is given too, the worker joins that project (the folder should be a checkout
  of it; the launcher checks the folder's `origin` matches and fails clearly if not).
- If only `folder` is given: no hub membership check, no `NO_CHECKOUT` check; machine choice requires `machine` or picks
  the most recently seen online machine with the `folder` capability.
- If `folder` and `project` are both given (design call): the membership check stays; `NO_CHECKOUT` is skipped (a
  fresh clone isn't in `machine.projectKeys` yet) and the launcher's origin check stands in for it; machines are picked
  by the `folder` capability.
- `Worker.projectKey` becomes optional; `Worker.folder` (string) is stored and shown only to its owner (orchestrator
  `my_workers`/`worker_status`, dashboard).
- The hub refuses `folder` together with a trigger review.

**Launcher.**
- New capability `folder` reported by launchers whose machine allows folder sessions.
- Machine opt-in: `launch.allow_folders: true` in `config.json`, set with `agenthub settings folder-sessions on|off`
  (no `--project`). Default off. Without it the launcher doesn't report the capability, and a start with a folder fails
  with "this machine doesn't allow folder sessions: on the machine, run agenthub settings folder-sessions on".
- The folder: `~` expanded, must then be absolute; created (`mkdir -p`, mode 0700) if missing; refused if it exists
  and isn't a directory.
- The worker runs with `cwd` = the folder, no worktree, no branch. Cleanup leaves the folder untouched.
- If the folder is inside a git repo with an `origin` and no `project` was given, the first prompt still doesn't join
  (keeps "folder only" predictable); with `project`, it joins as today but says it works directly in the folder.
- Without a project the worker gets no hub MCP connection; directives, approvals, activity and replies all flow
  through the launcher as today. Its first prompt omits the join step and the hub rules about teammates.
- `allow_edit`, `max_workers`, approvals at edit level apply unchanged (paths shown relative to the folder).

**Dashboard.** The overview gets a **Sessions without a project** panel for the signed-in person only: machine, folder,
harness, state, last reply, **Instruct** and **Stop** (a new stop action with form token). Workers with a project keep
appearing through their agent as today.

**Docs.** `docs/wiki/Orchestrator.md` (folder sessions, opt-in), CLI reference (`settings folder-sessions`),
`Troubleshooting.md` (the opt-in error), Dashboard page.

### PR 3: MCP events, with the CLI as fallback

**Hub endpoints.** On both `/mcp` (agents) and `/mcp/orchestrator`, before the SDK transport:
- Advertise the extension `io.modelcontextprotocol/events` (in the initialize result's capabilities for 2025-11-25
  clients, and in `server/discover` for 2026-07-28 clients; builder to follow SEP-3415 and the spec in
  `modelcontextprotocol/ext-events`, `specification/beta/events/`).
- `events/list`, `events/poll` (cursor-based, `maxEvents`, `maxAgeMs`, `nextPollMs`, `truncated`, `hasMore`),
  `events/stream` (SSE on the POST response: `notifications/events/active`, `…/event`, `…/heartbeat`, `…/error`,
  `…/terminated`). No webhook (`events/subscribe` answers that the delivery mode isn't offered).
- Cursors reuse the inbox/event cursors the stream already keeps per agent; new events are found the same way
  `/api/stream` finds them (ChangeFeed signal → re-read with visibility rules).

**Event types.**

| Server | Event | Arguments | Payload |
| --- | --- | --- | --- |
| agents | `message_received` | `handle` | message ID, kind, from, subject, project ID |
| agents | `directive` | `handle` | directive ID |
| orchestrator | `worker_replied` | none | worker ID, agent name, state |
| orchestrator | `worker_needs_approval` | none | worker ID, approval ID, tool name |

Payloads never include message bodies, directive text, card text or issue text; the client fetches them with the
existing tools, which mark them as data.

`task_assigned` is dropped (design call): nothing assigns an issue *to* an agent today (`assign_task` assigns to the
calling agent's own person, and issue events aren't received), so it would have no source.

**Reading directives (design call).** No agent tool returns a directive's text today (`check_inbox` never takes them;
only hooks and `/api/stream?directives=1` do). PR 3 adds an agent tool `read_directive(handle, directive_id)` that
returns the text of a directive addressed to the caller's own session, marked as the person's own instruction (unlike
messages, which are data), and marks it delivered. The session answers with the existing `reply_directive`, which
closes it; the hooks' turn-end answer path stays for hook harnesses.

**Cursors (design call).** Events use a client-held cursor over a monotonic sequence (message and event IDs/creation
order already used by the inbox), and never move the agent's server-side inbox cursors (`messageCursor`,
`eventCursor`), so polling doesn't flip `new` for `check_inbox` or hook notices, and a lost poll can be replayed.
Orchestrator events get a small per-person `worker_events` log (worker ID, kind `replied` | `needs_approval`, approval
ID, created) written when a launcher reports a reply or an approval request, kept 7 days; a migration for both
stores.

**Presence.** An open `events/stream` for an agent's `handle` renews its lease and marks it idle when no tool call is in
flight, like `/api/stream?idle=1`, so a harness with events needs no `keepalive`. Polling doesn't count.

**Hand-off rule (the fallback).**
- The hub records, per agent, whether it has an open `events/stream` for its handle (design call: polling never counts,
  since a client that only polls can't be assumed to wake an idle model).
- `/api/inbox` and `/api/stream` (used by `notify`, `wait`, `keepalive`, plugins) include `events_subscriber: true`
  while that holds.
- When true: `agenthub notify` prints no message notices (it still prints the handle reminder), `agenthub wait` exits
  without waking, `agenthub keepalive` exits quietly. Directives follow the same rule.
- Harnesses without events see `false` and work exactly as today.

**Final migration (later, per harness).** When a harness ships events support: `agenthub hooks install <harness>` says
hooks aren't needed and offers to remove them; its plugin drops `wait`/`keepalive` wiring; its wiki page changes. When
all supported harnesses are on events, `notify`, `wait`, `keepalive`, `token`, `watch` and the hook installer are
removed (with the hook auto-join and the `autojoin` setting), `login`/`status` go with them, and the CLI is the
launcher.

**Tests.** A small events client in the test suite (poll and stream) against MemoryStore and PgStore; the hand-off rule
end to end with a fake `wait`. Later, the MCP Inspector once it supports events.

## Decided by the user

- Option C for the CLI, including `agenthub settings`.
- Autojoin stops needing a hook; where a hook exists it keeps joining until the final migration (option A).
- Folder sessions: any folder, from the orchestrator; without a folder, as today; a worker without a project is still
  controlled by the orchestrator and visible on the dashboard to its owner.
- Opt-in per machine for folder sessions (agreed).
- MCP events: use them when the client supports them, the CLI otherwise, until a final migration.
- Order: PR 0 (triggers), then CLI simplification with hookless autojoin, then folder sessions, then events.

## Left to the builder

- Exact dashboard layout of Apps, Feedback, Triggers and Sessions-without-a-project panels (within the existing light
  design and the no-script CSP).
- Field names (`Worker.trigger` vs `source`, `folder`), migration numbers, error codes for new failures.
- How `server/discover` and per-request capabilities are recognised next to the SDK.
- Wording of the MCP server instructions and the forwarding notices.
- Whether `events/poll` and `events/stream` share one implementation with `/api/stream`.

Each PR follows `AGENTS.md`: tests and typecheck run locally, a CHANGELOG line under Unreleased, wiki pages in the same
PR.
