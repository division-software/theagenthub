# ask_worker and MCP events Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The orchestrator gets one tool, `ask_worker`, that sends a person's instruction into a session and waits for the reply (replacing the `send_directive` + `directive_status` pair), and `await_events`, a long-poll for news from the person's workers. The hub serves MCP events (SEP-3415, poll and stream; no webhooks) so a harness that supports them gets hub news directly, and the CLI's hooks stand down for an agent while its harness holds an event stream.

**Architecture:** A small `worker_events` log (migration 021) records each worker's finished turn, approval request, stop and failure with a monotonic sequence; `await_events` and the orchestrator's MCP events read it by cursor. Agent events (`message_received`, `directive`) are derived from the existing messages and directives with an opaque client-held cursor that never moves the agent's server-side inbox cursors. `events/*` JSON-RPC requests are handled by the hub before the MCP SDK's transport (the SDK 1.32 has no events support); `events/stream` answers with an SSE response fed by the existing `ChangeFeed`. A new agent tool `read_directive` lets an events client read a directive's text.

**Tech Stack:** TypeScript, Node http, MCP SDK 1.32, Postgres + MemoryStore, vitest.

**Spec:** `docs/superpowers/specs/2026-11-21-cli-simplification-folder-sessions-events-design.md`, section "PR 3", as amended by the builder check recorded there (task_assigned dropped; read_directive added; client-held cursors; worker_events log; only an open stream makes the CLI stand down). User decisions 2026-11-28: don't continue PR #104; combine `send_directive` and `directive_status` into `ask_worker`; implement events; all on one new branch.

## Global Constraints

- Both stores change together, with migrations and the store contract test's list.
- `send_directive` and `directive_status` stay for one release as deprecated tools whose descriptions say "Deprecated: use ask_worker" (so saved prompts and routines keep working); they're removed the release after.
- Event payloads never carry message bodies, directive text, card text, task text or worker replies' full text beyond what `my_workers` already shows: IDs, kind, sender, subject, state. Clients fetch details with existing tools, which mark them as data.
- Events are scoped like the tools: an agent's events only for its own handle; the orchestrator's only for the signed-in person's workers.
- Without an events subscriber, everything behaves exactly as today (hooks, `wait`, `keepalive`, plugins).
- Tests that need Postgres: `AGENTHUB_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55433/agenthub_test` (container `agenthub-pg`). Never port 55432. Full suite `--maxWorkers=3`.
- `npm test` and `npm run typecheck` pass; CHANGELOG under **Unreleased**; wiki in the same PR.

## Review Focus

1. A worker's turn reported once in `await_events`/events even when its row is touched again (activity reports, renames, the trigger auto-stop). Pinned in Task 1.
2. `ask_worker` with a `directive_id` from another person refuses without revealing it exists. Pinned in Task 2.
3. Polling events never flips `new` for `check_inbox` or the hooks' notices. Pinned in Task 4.
4. An `events/stream` for a handle that isn't the caller's, or a retired handle, is refused; the stream ends when the handle is retired. Pinned in Task 5.
5. The hand-off rule never silences waking when no stream is open (polling alone doesn't count). Pinned in Task 6.

---

### Task 1: The worker events log

**Files:** `src/projects/store.ts` (types + MemoryStore), `src/db/pg-store.ts`, `migrations/021_worker_events.sql`, `src/launcher/service.ts` (write the events), `test/store-contract.test.ts`, `test/launcher.test.ts`

**Interfaces:**
- Produces: `WorkerEvent` record `{ seq: number; userId: string; workerId: string; kind: "replied" | "needs_approval" | "stopped" | "failed"; approvalId?: string; createdAt: Date }`; store `addWorkerEvent(e: Omit<WorkerEvent, "seq">): Promise<WorkerEvent>`, `listWorkerEvents(userId: string, afterSeq: number, limit: number): Promise<WorkerEvent[]>` (ascending seq), purge after the existing `PURGE_AFTER_MS`.

- [ ] **Step 1: Write the failing tests:** contract (both stores): seq strictly increases across users, `listWorkerEvents` returns only that user's, after the given seq, ascending, limited; purge drops old ones; migration list gains `021_worker_events.sql`. Launcher: a worker reporting `idle` after `working` writes one `replied`; a second identical `idle` report (or an activity report) writes nothing; an approval request writes `needs_approval` with its id; `stopped`/`failed` write once.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Migration:

```sql
-- What happened to a person's workers, in order, for await_events and the orchestrator's MCP events.
CREATE TABLE worker_events (
  seq         bigserial PRIMARY KEY,
  user_id     text NOT NULL,
  worker_id   text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('replied', 'needs_approval', 'stopped', 'failed')),
  approval_id text,
  created_at  timestamptz NOT NULL
);
CREATE INDEX worker_events_user ON worker_events (user_id, seq);
```
Write events in `LauncherService.workerEvent` on a state *transition* into `idle` (`replied`), `stopped`, `failed`, and where an approval is created (`needs_approval`).
- [ ] **Step 4: Run** tests, full suite, typecheck — PASS.
- [ ] **Step 5: Commit** — `git commit -m "A log of what happens to a person's workers"`

### Task 2: `ask_worker` and `await_events` on the orchestrator

**Files:** `src/launcher/service.ts` (`ask`, `awaitEvents`), `src/server/app.ts` (`buildOrchestratorServer`: new tools; `send_directive` and `directive_status` descriptions start with "Deprecated: use ask_worker."), `test/launcher.test.ts`, `test/server.test.ts`

**Interfaces:**
- Consumes: Task 1's log; existing `sendDirective`, `directiveStatus`, `waitUntil`.
- Produces: tool `ask_worker` input `{ text?: string; worker_id?: string; agent_id?: string; directive_id?: string; wait_seconds?: 0..50 (default 50) }` — with `text` and a target it sends then waits; with `directive_id` (no text) it keeps waiting on that directive; output = `directive_status`'s shape (`directive_id`, `state`, `reply?`, …) plus `next_step` when not done ("call ask_worker with directive_id to keep waiting"). Tool `await_events` input `{ since?: string; wait_seconds?: 0..50 }` → `{ events: Array<{ seq, kind, worker_id, agent_name?, project_id|null, state, reply?, approval_id? }>, cursor: string }`; without `since` it starts at the person's latest seq minus events from the last 10 minutes.

- [ ] **Step 1: Write the failing tests:** ask sends and returns the reply in one call; times out returning `queued`/`delivered` with the directive id; a follow-up with `directive_id` returns the reply once it lands; another person's `directive_id` → the same "unknown directive" error as a made-up id; `text` with `directive_id` → INVALID_REQUEST; neither → INVALID_REQUEST. await_events: returns an event that happens during the wait; nothing twice after its cursor; a worker touched again after its turn isn't re-reported; finds a running worker's event even with 60 newer finished workers; only the person's own. Server test: both tools listed on `/mcp/orchestrator`, not on `/mcp`; the deprecated pair still works.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** `ask` = `sendDirective` then `directiveStatus(…, wait)`; follow-up = `directiveStatus(…, wait)`. `awaitEvents` reads `listWorkerEvents` by seq (cursor = the last seq as a string), waits with `waitUntil` signalled by new events, and describes only the workers in the returned events. It must not call `expire()` on every poll (call it at most once per call, as today's `directiveStatus` does, or not at all if not needed for correctness).
- [ ] **Step 4: Run** tests, full suite, typecheck — PASS.
- [ ] **Step 5: Commit** — `git commit -m "Orchestrator: ask_worker sends and waits in one call; await_events reports worker news"`

### Task 3: `read_directive` for agents

**Files:** `src/server/app.ts` (agent server tool), `src/messages/service.ts` or `src/launcher/service.ts` (wherever directives are read for hooks), `test/server.test.ts`

**Interfaces:** tool `read_directive` input `{ handle: string; directive_id: string }` → `{ directive_id, text, from: "your person", note: "This is your person's own instruction…" }`, marks it delivered (as the hooks do); answering stays with `reply_directive`.

- [ ] **Step 1: Write the failing tests:** an agent reads its own directive (marked delivered; text returned); another agent's or another person's → `DIRECTIVE_UNKNOWN`; a worker's directive is read by its worker agent only.
- [ ] **Step 2–5:** Run (FAIL), implement, run all + typecheck (PASS), commit — `git commit -m "Agents can read a directive sent to them with read_directive"`

### Task 4: MCP events: list and poll

**Files:** Create `src/server/events.ts` (event types, cursor encoding, `eventsList`, `eventsPoll`); modify `src/server/app.ts` (route JSON-RPC `events/*` on `/mcp` and `/mcp/orchestrator` before the SDK transport; advertise `io.modelcontextprotocol/events` in the initialize result's capabilities); `test/events.test.ts` (new)

**Interfaces:**
- Event types — agents (`/mcp`): `message_received` (arguments `{ handle }`; payload `{ message_id, kind, from, subject, project_id }`), `directive` (arguments `{ handle }`; payload `{ directive_id }`). Orchestrator (`/mcp/orchestrator`): `worker_replied` (no arguments; payload `{ worker_id, agent_name?, state }`), `worker_needs_approval` (payload `{ worker_id, approval_id, tool }`).
- `events/list` → `{ events: [{ name, description, delivery: ["poll","push"], inputSchema, payloadSchema }] }`.
- `events/poll` params `{ name, arguments, cursor: string|null, maxEvents?, maxAgeMs? }` → `{ events: [{ eventId, name, timestamp, data, cursor }], cursor, truncated, hasMore, nextPollMs }`. Cursor: opaque base64url of the last position (messages: created_at+id; directives: created_at+id; worker events: seq); `cursor: null` starts at "now" (no replay unless `maxAgeMs`). Polling never moves `messageCursor`/`eventCursor` on the agent.
- `events/subscribe` → JSON-RPC error "webhook delivery isn't offered".

- [ ] **Step 1: Write the failing tests** (`test/events.test.ts`, both stores): initialize advertises the extension; list on each endpoint; poll returns a message sent after the cursor, in order, with `hasMore` when over `maxEvents`; `maxAgeMs` replays recent ones; a poll then `check_inbox` still shows the message as new; another handle's events refused (`-32602` or the extension's error); a retired handle refused; orchestrator poll returns `worker_replied` from Task 1's log; payloads carry no body/directive text.
- [ ] **Step 2–5:** Run (FAIL), implement, run all + typecheck (PASS), commit — `git commit -m "MCP events: list and poll for agents and the orchestrator"`

### Task 5: MCP events: stream, and presence

**Files:** `src/server/events.ts` (`eventsStream`), `src/server/app.ts`, `src/server/stream.ts` (reuse the ChangeFeed subscription and the idle-lease logic), `test/events.test.ts`

**Interfaces:** `events/stream` params `{ name, arguments, cursor }` answered as an SSE response: `notifications/events/active` first, then `notifications/events/event` per event, `notifications/events/heartbeat` every 30 s, `notifications/events/error` for recoverable problems, `notifications/events/terminated` when it ends (handle retired, access lost, or after the stream's maximum age, like `/api/stream`). While an agent's `message_received` or `directive` stream is open, its lease is renewed and it shows as idle when no tool call is in flight (like `/api/stream?idle=1`). Per-user stream cap like `MAX_STREAMS_PER_USER`.

- [ ] **Step 1: Write the failing tests:** a stream gets `active`, then an event when a message arrives, then `terminated` when the handle is retired; the agent stays online/idle while it's open; heartbeat with fake timers; the cap; orchestrator stream gets `worker_replied`.
- [ ] **Step 2–5:** Run (FAIL), implement, run all + typecheck (PASS), commit — `git commit -m "MCP events: stream, with presence while it's open"`

### Task 6: The CLI stands down while an events stream is open

**Files:** `src/messages/service.ts` or `src/server/stream.ts` (track open event streams per agent), `src/server/app.ts` (`/api/inbox` and `/api/stream` responses gain `events_subscriber: boolean`), `src/cli/notify.ts`, `src/cli/wait.ts`, `src/cli/keepalive.ts`, tests in `test/cli.test.ts` / `test/stream.test.ts`

- [ ] **Step 1: Write the failing tests:** with an open `events/stream` for the agent, `/api/inbox` says `events_subscriber: true`; `agenthub notify` prints no message notices (still the handle reminder), `agenthub wait` exits without waking, `keepalive` exits quietly; with only polling, or after the stream ends, everything is as today.
- [ ] **Step 2–5:** Run (FAIL), implement, run all + typecheck (PASS), commit — `git commit -m "Hooks stand down for an agent whose harness has an events stream open"`

### Task 7: Docs and changelog

**Files:** `docs/wiki/Orchestrator.md` (`ask_worker`, `await_events`; `send_directive`/`directive_status` deprecated), new `docs/wiki/Events.md` (+ `_Sidebar.md` line) for harness builders and curious users, `docs/wiki/Waking-Idle-Agents.md` (events take over waking when the harness supports them), `docs/wiki/Messages.md` (`read_directive`), `CHANGELOG.md`.

- [ ] **Step 1:** Write them for users, in plain sentences; the Events page lists event names, arguments, payloads, and that no client in our harness list supports events yet.
- [ ] **Step 2:** `npm test` — PASS.
- [ ] **Step 3: Commit** — `git commit -m "Docs: ask_worker, await_events and MCP events"`
