# Trigger auto-stop and dashboard triggers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A worker started by a webhook trigger stops by itself once its review turn ends, only running trigger reviews block the next trigger, and people see and switch their triggers on each project's dashboard page.

**Architecture:** Workers get an optional `trigger` field (the event that started them). The hub, not the launcher, does the auto-stop: when a trigger worker's launcher reports `idle`, `LauncherService.workerEvent` queues a graceful `stop` command, so existing 0.5.5 launchers need no update. The dashboard's project page gains a server-rendered Triggers panel with a POST form at `/dashboard/trigger`, using the same form-token checks as notes.

**Tech Stack:** TypeScript, Node http, Postgres + MemoryStore (store contract), vitest.

**Spec:** `docs/superpowers/specs/2026-11-21-cli-simplification-folder-sessions-events-design.md`, section "PR 0".

## Global Constraints

- Both stores: every store change goes into `MemoryStore` (`src/projects/store.ts`) and `PgStore` (`src/db/pg-store.ts`), with a migration, and the migration list in `test/store-contract.test.ts`.
- Dashboard pages have no scripts (CSP `default-src 'none'`); every POST needs a token from `dashboardFormToken(req, action)` checked with `dashboardFormOk`, which also checks Origin and Sec-Fetch-Site.
- Text shown on the dashboard goes through `esc()`; notices come only from `DASH_NOTICES`.
- `npm test` and `npm run typecheck` pass locally before the PR; a CHANGELOG line under **Unreleased**; wiki pages in the same PR (`AGENTS.md`).

## Review Focus

1. A trigger worker that goes idle twice (a directive after the first reply) must not queue a second stop command. Pinned in Task 2.
2. A worker the person started themselves that goes idle must never be auto-stopped. Pinned in Task 2.
3. A person's own long-running non-trigger worker on the project must no longer block a trigger. Pinned in Task 2.
4. The trigger form must not turn on a trigger for a project the person isn't on, or with a machine that isn't theirs (TriggerService already refuses; the dashboard must show the error, not 500). Pinned in Task 3.
5. A hub without launchers or triggers (`deps.triggers` undefined) must still render the project page, without the panel. Pinned in Task 3.

---

### Task 1: Workers remember the trigger that started them

**Files:**
- Modify: `src/projects/store.ts` (the `Worker` interface, around line 87)
- Create: `migrations/017_worker_trigger.sql`
- Modify: `src/db/pg-store.ts` (`putWorker` ~line 296, `workerFromRow` ~line 990)
- Test: `test/store-contract.test.ts`

**Interfaces:**
- Produces: `Worker.trigger?: TriggerEvent | undefined` (`TriggerEvent` is `"push_main" | "pr_opened"`, already exported from `src/projects/store.ts`).

- [ ] **Step 1: Write the failing test** in the store contract suite (runs for both stores):

```ts
it("keeps the trigger that started a worker", async () => {
  // a worker put with trigger: "pr_opened" comes back from getWorker and listWorkers with trigger "pr_opened";
  // one put without it comes back with trigger undefined
});
```
Also add `"017_worker_trigger.sql"` to the expected migration list.

- [ ] **Step 2: Run it** — `AGENTHUB_TEST_DATABASE_URL=… npx vitest run test/store-contract.test.ts` — expect FAIL (field missing / migration missing).

- [ ] **Step 3: Implement.** Add the field with the doc comment "The webhook trigger event that started it; such a worker is stopped once its review turn ends." Migration:

```sql
-- Workers started by a webhook trigger remember the event, so the hub can stop them once their review is done.
ALTER TABLE workers ADD COLUMN trigger text CHECK (trigger IN ('push_main', 'pr_opened'));
```
`putWorker` inserts `trigger` (not in the `ON CONFLICT … DO UPDATE` list: it never changes); `workerFromRow` maps it (`null` → `undefined`).

- [ ] **Step 4: Run** the store contract tests (both stores) — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Workers remember the trigger that started them"`

### Task 2: Trigger workers stop by themselves; only trigger reviews block a trigger

**Files:**
- Modify: `src/launcher/service.ts` (`StartInput` ~line 68, `startWorker`, `workerEvent` ~line 377)
- Modify: `src/launcher/triggers.ts` (`tryStart`)
- Test: `test/triggers.test.ts`, `test/launcher.test.ts`

**Interfaces:**
- Consumes: `Worker.trigger` (Task 1).
- Produces: `StartInput.trigger?: TriggerEvent | undefined`; `startWorker` stores it on the worker; audit action `worker.stop.auto`.

- [ ] **Step 1: Write the failing tests.**

In `test/triggers.test.ts`, make the fake `startWorker` store `trigger: input.trigger` on the worker it puts, then:

```ts
it("marks the worker with its trigger event", async () => {
  // fire pr_opened → starts[0].input.trigger === "pr_opened"
});
it("isn't blocked by the person's own workers, only by a running trigger review", async () => {
  // put a running (state "working") worker for alice on github:101 with no trigger → fire pr_opened → { started: 1 }
  // fire push_main while that trigger worker still runs → { started: 0 }, last_error contains "already running"
});
```
Update the existing "skips … a running worker …" test's wording only if its message changes (keep "already running").

In `test/launcher.test.ts` (real `LauncherService` with MemoryStore, as the file's other worker tests set up):

```ts
it("stops a trigger worker once it goes idle, once, and never a worker the person started", async () => {
  // startWorker(..., { ..., level: "read", review, trigger: "pr_opened" }), then workerEvent(state "working"),
  // then workerEvent(state "idle", reply "LGTM") →
  //   store.pendingCommands(machineId, now) has exactly one { kind: "stop", workerId } with payload mode "graceful"
  //   and the audit log has "worker.stop.auto" for that worker
  // a second workerEvent(state "idle") → still exactly one stop command
  // a worker started without trigger that reports "idle" → no stop command for it
});
```

- [ ] **Step 2: Run** `npx vitest run test/triggers.test.ts test/launcher.test.ts` — expect FAIL.

- [ ] **Step 3: Implement.**
  - `StartInput.trigger`; `startWorker` refuses `trigger` without `review` (`INVALID_REQUEST`, "a trigger worker reviews a change") and puts `trigger: input.trigger` on the new worker.
  - `TriggerService.tryStart` passes `trigger: t.event`; its busy check becomes `w.projectKey === t.projectKey && w.trigger !== undefined && RUNNING_WORKER_STATES.includes(w.state)`; the skip message stays "skipped: a trigger review of yours was already running on this project".
  - `workerEvent`: after storing `next`, when `next.trigger && e.state === "idle" && worker.state !== "idle"`, queue `this.command(next, "stop", STOP_TTL_MS, { mode: "graceful" })` and audit `worker.stop.auto` (actor `next.userId`, target `next.id`, project `next.projectKey`).

- [ ] **Step 4: Run** both test files, then `npm test` and `npm run typecheck` — PASS.

- [ ] **Step 5: Commit** — `git commit -m "Trigger workers stop after their review; only trigger reviews block a trigger"`

### Task 3: Triggers panel on the dashboard's project page

**Files:**
- Modify: `src/server/dashboard.ts` (new `triggersPanel`, `triggerAction`; `projectViewPage` gets `triggers?`)
- Modify: `src/server/app.ts` (`DASHBOARD_PAGES`, `isPost` list, `/dashboard/project` handler, new `/dashboard/trigger` handler, `DASH_NOTICES`)
- Test: `test/dashboard.test.ts`

**Interfaces:**
- Consumes: `TriggerService.list(user)` and `.set(user, { project, event, on, harness?, machine?, model?, includeForks? })` (existing, `src/launcher/triggers.ts`); `LauncherService.list(user)` for the person's machines (existing, `my_machines` shape: `machine_id`, `name`, `harnesses[{id, startable}]`).
- Produces: `triggerAction(projectKey: string): string` returning `` `trigger\n${projectKey}` ``; `projectViewPage` option `triggers?: { rows: TriggerRow[]; machines: MachineOption[]; token: string } | undefined` (types local to `dashboard.ts`).

- [ ] **Step 1: Write the failing tests** in `test/dashboard.test.ts` (give `createApp` a `TriggerService` with a fake launcher, as `test/triggers.test.ts` does, and put a machine for Alice with a startable `claude-code`):

```ts
it("shows the person's triggers on the project page and turns one on and off with the form's token", async () => {
  // GET /dashboard/project?id=github.com/acme/shop → contains "Triggers", "Pull request opened", "Push to the default branch", both "Off"
  // POST /dashboard/trigger { project, event: "pr_opened", on: "1", harness: "claude-code", token } → 303 to the project page with done=trigger-on
  //   → triggers.list(alice) has pr_opened with harness claude-code; page shows "On", the harness, and "Turn off"
  // POST without token, or with origin https://evil.example → 403, nothing changed
  // POST { event: "pr_opened", on: "0", token } → 303 done=trigger-off, triggers.list(alice) is []
});
it("shows why a trigger can't be turned on, and never one for a project the person isn't on", async () => {
  // POST with machine "m_nope" → 400 page containing "you have no machine m_nope"
  // POST for project github.com/acme/secret as alice → 404/403 page, triggers.list(alice) unchanged
});
it("leaves the panel out when the hub has no triggers", async () => {
  // a createApp without triggers renders /dashboard/project with no "Triggers" heading
});
```

- [ ] **Step 2: Run** `npx vitest run test/dashboard.test.ts` — expect FAIL.

- [ ] **Step 3: Implement.**
  - `triggersPanel` (between the agents table and Project memory): one row per event (`pr_opened` "Pull request opened", `push_main` "Push to the default branch"), showing state (On/Off pill), harness, machine name (or "any of your machines"), model, forks, last run (`when()`), last worker ID, last error in a `.warn` line. Each row holds its own form: when off, selects for harness (startable harnesses across the person's machines) and machine ("Any" + each machine) plus an "Include forks" checkbox for `pr_opened`, and a **Turn on** button; when on, a **Turn off** button (`on=0`). Hidden `project`, `event`, `on`, `token`. If the person has no machine that can start a worker, the panel says so and links the launcher doc instead of the form.
  - Panel intro line: "A trigger starts a read-only worker on your machine that reviews each change and stops when it's done. Only you see your triggers."
  - `/dashboard/project`: when `deps.triggers && deps.launchers`, pass `triggers` with the person's rows for this project (filter `list()` by `project_id`), their machines, and `token = dashboardFormToken(req, triggerAction(projectKey))`.
  - `/dashboard/trigger`: POST only (add to `DASHBOARD_PAGES` and the `isPost` list); `readForm(req, 8 * 1024)`; resolve the project with `messages.projectAgents(u, project)` (refuses non-members, as the note handler does); check the token against `triggerAction(project.key)`; call `triggers.set(u, { project: project_id, event, on: on === "1", harness, machine: machine || undefined, includeForks: forks === "1" })`; on `LauncherError` answer 400 with `dashMessage("Not changed", err.message, user)`; on success redirect 303 to `` `${dashProjectHref(project_id)}&done=trigger-${on ? "on" : "off"}` ``.
  - `DASH_NOTICES`: `"trigger-on": "Trigger on. The next matching change starts a review on your machine."`, `"trigger-off": "Trigger off."`.

- [ ] **Step 4: Run** `npx vitest run test/dashboard.test.ts`, then `npm test` and `npm run typecheck` — PASS. Check the page at phone width in a browser against the dev hub (README "Development") — no horizontal scroll.

- [ ] **Step 5: Commit** — `git commit -m "Dashboard: see and switch your triggers on each project's page"`

### Task 4: Docs and changelog

**Files:**
- Modify: `docs/wiki/Triggers.md`, `docs/wiki/Dashboard.md`, `CHANGELOG.md`

- [ ] **Step 1:** `Triggers.md`: a review worker now stops by itself once it has replied (read its findings with `worker_status`/`my_workers` afterwards); only a running trigger review of yours on the project makes a new trigger skip; turning triggers on and off from the dashboard's project page as well as with `set_trigger`. `Dashboard.md`: the Triggers panel. `CHANGELOG.md` under **Unreleased**: one line each for auto-stop and the dashboard panel.

- [ ] **Step 2:** `npm test` (includes `test/wiki.test.ts`) — PASS.

- [ ] **Step 3: Commit** — `git commit -m "Docs: trigger auto-stop and the dashboard's Triggers panel"`
