# Folder sessions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The orchestrator can start a session in any folder on a machine that allows it. Without a folder, `start_session` works exactly as today. A session without a project is still controlled by the orchestrator (directives, approvals, status, stop) and listed on its owner's dashboard.

**Architecture:** Workers get an optional `folder` and their project becomes optional (store + migration). The hub accepts `folder` on `start_session`, picks a machine whose launcher reports the new `folder` capability, and sends the folder in the start command. The launcher, only when its machine opted in (`launch.allow_folders`), runs the harness in that folder with no worktree; a worker without a project gets no Agent Hub MCP server and a first prompt without the join step. The dashboard overview gains a "Sessions without a project" panel with Instruct and Stop.

**Tech Stack:** TypeScript, Node, Postgres + MemoryStore, vitest.

**Spec:** `docs/superpowers/specs/2026-11-21-cli-simplification-folder-sessions-events-design.md`, section "PR 2", including the user's decisions: any folder; without a folder as today; a project-less worker is controlled by the orchestrator and shown on its owner's dashboard; opt-in per machine, default off.

## Global Constraints

- Both stores change together (`src/projects/store.ts` MemoryStore, `src/db/pg-store.ts`), with a migration and the list in `test/store-contract.test.ts`.
- Without `folder`, every existing path behaves exactly as today (same checks, errors, worktree, prompt).
- A folder is shown only to the worker's owner (orchestrator tools, dashboard); never to teammates, never in project views or events.
- The machine's limits still apply: `launch.allow_edit`, `launch.max_workers`, approvals at edit level.
- Dashboard: no scripts; every POST needs `dashboardFormToken`/`dashboardFormOk`; text through `esc()`; notices only from `DASH_NOTICES`; works at 320px width.
- CLI help: edit `src/cli/help.ts`, then `cd wiki-site && npm run cli-reference`; `test/wiki.test.ts` passes.
- Tests that need Postgres: `AGENTHUB_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55433/agenthub_test`. Never port 55432.
- `npm test` and `npm run typecheck` pass; CHANGELOG line under **Unreleased**; wiki pages in the same PR.

## Review Focus

1. A machine that never opted in must refuse a folder start with the exact message from Task 3, even if the hub was told otherwise (the launcher is the last word). Pinned in Task 3.
2. A folder path like `~/x`, `../x`, `relative/x`, an existing file, or a path with a NUL byte: `~` expands; anything not absolute after expansion, or a file, is refused with a clear error; nothing is created outside the given path. Pinned in Tasks 2 and 3.
3. A project-less worker must have no Agent Hub MCP server and must not be able to act on any project with its token. Pinned in Task 3.
4. Stopping or instructing a project-less worker works from the orchestrator and the dashboard, and only for its owner. Pinned in Tasks 2 and 4.
5. Code that assumed every worker has a project (auto-start busy check, triggers' busy check, `ended()` agent cleanup, directives, audit rows, `stopForRemoval`) must not crash or misbehave on a project-less worker. Pinned in Task 1.

---

### Task 1: Workers and directives can be without a project; workers remember a folder

**Files:**
- Modify: `src/projects/store.ts` (`Worker.projectKey?: string | undefined`, new `Worker.folder?: string | undefined`; the directive record's `projectKey` optional likewise), MemoryStore
- Create: `migrations/019_folder_sessions.sql`
- Modify: `src/db/pg-store.ts` (`putWorker`/`workerFromRow`, directive insert/row mapping)
- Modify: every reader of `worker.projectKey` / directive `projectKey` that the type change flags (`npm run typecheck` lists them): `src/launcher/service.ts` (`ended`, `stopWorker` audit, `stopForRemoval`, directive send, auto-start busy check), `src/launcher/triggers.ts`, `src/server/auth.ts`, `src/server/app.ts`, `src/server/dashboard.ts` callers
- Test: `test/store-contract.test.ts`, `test/launcher.test.ts`

**Interfaces:**
- Produces: `Worker.projectKey?: string | undefined`, `Worker.folder?: string | undefined` (absolute path, as the hub received it), directive `projectKey?: string | undefined`.

- [ ] **Step 1: Write the failing tests.** Store contract (both stores): a worker put with no `projectKey` and `folder: "/Users/a/notes"` round-trips through `getWorker`, `listWorkers`, `listMachineWorkers`; `listProjectWorkers(key)` never returns it; a directive with `workerId` and no `projectKey` round-trips. Add `"019_folder_sessions.sql"` to the migration list. Launcher: a project-less worker reported `stopped` runs `ended()` without touching agents or messages; it never counts as busy for auto-start or triggers.
- [ ] **Step 2: Run** them — FAIL.
- [ ] **Step 3: Implement.** Migration:

```sql
-- Folder sessions: a worker may run in a folder outside any hub project.
ALTER TABLE workers ALTER COLUMN project_key DROP NOT NULL;
ALTER TABLE workers ADD COLUMN folder text;
ALTER TABLE directives ALTER COLUMN project_key DROP NOT NULL;
```
Where code needs a project (agent lookup, events, hand-over, auto-start, triggers), skip project-less workers; audit rows pass `projectKey` only when present.
- [ ] **Step 4: Run** the tests, `npm test`, `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** — `git commit -m "Workers can run without a project and remember their folder"`

### Task 2: The hub starts a worker in a folder

**Files:**
- Modify: `src/launcher/service.ts` (`StartInput.folder`, `StartInput.project` optional, `CAPABILITIES` gains `"folder"`, `startWorker`, `workerView`/`workerStatus`, directive send by worker id)
- Modify: `src/server/app.ts` (`start_session` schema and description; `my_workers`/`worker_status` output)
- Test: `test/launcher.test.ts`, `test/server.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces: `StartInput.folder?: string`, start command payload `folder?: string`; machine capability `"folder"`; worker view field `folder` (owner only) and `project_id: null` when project-less.

- [ ] **Step 1: Write the failing tests** (in `test/launcher.test.ts`):

```ts
it("starts a worker in a folder without a project on a machine that allows folders", async () => {
  // machine registered with capabilities ["start","directive","review","folder"] → startWorker(user, { folder: "/Users/alice/notes", task }) →
  // worker has no projectKey, folder "/Users/alice/notes"; pending start command payload has folder and no project_id
});
it("needs a machine that allows folders", async () => {
  // only machines without "folder" online → MACHINE_OFFLINE "none of your online machines allows folder sessions; on the machine, run agenthub settings folder-sessions on"
  // naming such a machine → NOT_SUPPORTED with the same advice
});
it("checks membership but not the checkout when a folder and a project are both given", async () => {
  // folder + project the person is a member of, machine without that checkout → starts, payload has folder and project_id
  // folder + project they're not on → PROJECT_NOT_JOINED
});
it("refuses a folder that isn't a usable path, and a folder with a trigger review", async () => {
  // "", "   ", "a\u0000b", 1025 chars → INVALID_REQUEST "folder is an absolute path on the machine, or one starting with ~/"
  // "relative/x" and "../x" → same; "~/notes" and "/abs" accepted
  // folder with review → INVALID_REQUEST
});
it("shows a worker's folder to its owner only", async () => {
  // workerStatus / listWorkers for the owner include folder; nothing else exposes it
});
it("sends a directive to a project-less worker by its worker id", async () => {
  // sendDirective(user, { worker_id, text }) → queued directive with no projectKey; launcher command "directive" for it
});
```
In `test/server.test.ts`: the `start_session` tool's input schema has optional `project` and optional `folder`, and a call with neither returns INVALID_REQUEST "give a project, a folder, or both".

- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Validation in `startWorker` (hub side: shape only — the launcher resolves `~`): trimmed, 1..1024 chars, no NUL, starts with `/` or `~/` (or is exactly `~`), and contains no `..` path segment. Machine choice with a folder: `can(m)` also requires `"folder"`; the `projectKeys` check is skipped. The `start_session` description adds: "Pass folder (an absolute path on the machine, or ~/…) to start it in that folder instead of a worktree; the machine must allow folder sessions. Without a project it joins nothing: only you see it, in my_workers and on your dashboard."
- [ ] **Step 4: Run** the tests, `npm test`, `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** — `git commit -m "start_session takes a folder; the hub picks a machine that allows folder sessions"`

### Task 3: The launcher runs a worker in a folder, only where the machine allows it

**Files:**
- Modify: `src/cli/settings.ts` (`launch.allow_folders?: boolean`), `src/cli/settings-command.ts` (`agenthub settings folder-sessions on|off`, no `--project`; shown in the list as "folder-sessions")
- Modify: `src/cli/launcher.ts` (~line 315: report `"folder"` when `launch.allow_folders` is true)
- Modify: `src/cli/workers.ts` (`StartCommand.folder?`, `project_id` optional; `start`; `cleanup`; `firstPrompt`; MCP config)
- Modify: `src/cli/help.ts` (settings usage/details), regenerate `docs/wiki/CLI-Reference.md`
- Test: `test/launcher.test.ts` (the CLI `Workers` tests with a fake harness), `test/cli.test.ts`

**Interfaces:**
- Consumes: Task 2's start payload.

- [ ] **Step 1: Write the failing tests:**

```ts
it("refuses a folder start unless the machine allows folder sessions", async () => {
  // policy without allowFolders → fail "this machine doesn't allow folder sessions: on the machine, run agenthub settings folder-sessions on"
});
it("runs a worker in its folder, creating it, with no worktree and no hub server when it has no project", async () => {
  // allowFolders, folder "~/notes-x" under a temp HOME → spawned with cwd <HOME>/notes-x (created, mode 0700), no git worktree,
  // its MCP config has no agenthub server, AGENTHUB_WORKER_TOKEN not in its env, first prompt has no join_project step
});
it("refuses a folder that is a file, or not absolute after ~", async () => { /* clear failures, nothing created */ });
it("leaves the folder in place when the worker stops", async () => { /* files written there survive cleanup */ });
it("joins the project when given one, after checking the folder's origin", async () => {
  // folder is a git repo whose origin maps to project_id → prompt has the join step, cwd is the folder, no worktree
  // origin of another repo, or no git repo → fail "<folder> isn't a checkout of <project_id>"
});
```
`test/cli.test.ts`: `agenthub settings folder-sessions on` writes `launch.allow_folders: true`; `off` writes false; `--project` is a usage error; `agenthub settings` lists it.

- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Folder resolution: `~` and `~/…` against the launcher's `HOME`; then `path.isAbsolute` and no `..` segments, else fail "folder <given> isn't an absolute path"; `mkdirSync(path, { recursive: true, mode: 0o700 })`; if it exists and isn't a directory, fail "<path> is a file, not a folder". No branch, no worktree, `cwd` = folder; `cleanup` for a folder worker only removes the worker's own MCP config file. Without `project_id`: the MCP config is `{"mcpServers":{}}` (Claude Code keeps `--strict-mcp-config`), Codex gets no `mcp_servers.agenthub` arguments and no `AGENTHUB_WORKER_TOKEN`; the hub token is still fetched only if the harness needs it for approvals (keep today's approval path working at edit level). With `project_id`: check the folder's `origin` maps to `project_id` the same way `checkoutFor` maps checkouts, then start as today but in the folder. First prompt without a project: "You were started by your person's orchestrator, through agenthub launcher, in <folder>. Do the task below. You work in this folder directly, not in a copy, so be careful with changes." plus the existing level line and the task.
- [ ] **Step 4: Run** the tests, `cd wiki-site && npm run cli-reference`, `npm test`, `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** — `git commit -m "The launcher runs a worker in a folder where the machine allows it"`

### Task 4: Sessions without a project on the dashboard

**Files:**
- Modify: `src/server/dashboard.ts` (`overviewPage` gets a `folderSessions` panel; `stopAction(workerId)`), `src/server/app.ts` (`/dashboard` passes the person's project-less workers; new POST `/dashboard/stop`; directive form accepts `worker=<id>`; `DASH_NOTICES` `"worker-stopping": "Stopping. Its machine ends it within seconds."`)
- Test: `test/dashboard.test.ts`

- [ ] **Step 1: Write the failing tests:**

```ts
it("lists the person's sessions without a project with Instruct and Stop", async () => {
  // a running project-less worker of alice → overview shows "Sessions without a project", machine name, folder (escaped), harness, state, last reply
  // bob's overview doesn't show it
});
it("stops one with the form's token, and only the owner's", async () => {
  // POST /dashboard/stop without token / foreign origin → 403, no stop command; with token → 303 done=worker-stopping, a stop command queued
  // bob posting alice's worker id with his own token → 404, nothing queued
});
it("instructs one from the dashboard", async () => {
  // GET /dashboard/directive?worker=<id> → form; POST with token → directive queued for that worker
});
```

- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** with the existing directive and trigger patterns. The panel shows only active workers (`starting`, `working`, `waiting_approval`, `idle`) and is left out when there are none.
- [ ] **Step 4: Run** the tests, `npm test`, `npm run typecheck` — PASS (check the overview at 320px).
- [ ] **Step 5: Commit** — `git commit -m "Dashboard: your sessions without a project, with Instruct and Stop"`

### Task 5: Docs and changelog

**Files:** `docs/wiki/Orchestrator.md` (folder sessions: how to ask for one, the opt-in, what a project-less session can and can't do), `docs/wiki/Launcher.md` (the opt-in and that it works in the folder directly), `docs/wiki/Dashboard.md` (the panel), `docs/wiki/Troubleshooting.md` (the two "doesn't allow folder sessions" errors and "isn't a checkout of"), `CHANGELOG.md` (Unreleased).

- [ ] **Step 1:** Write them for users, in plain sentences, matching the exact error texts from Tasks 2 and 3.
- [ ] **Step 2:** `npm test` — PASS.
- [ ] **Step 3: Commit** — `git commit -m "Docs: folder sessions"`
