# The launcher reuses `agenthub login` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A machine signs in once with `agenthub login`; `agenthub launcher` gets its own launcher-only credential by trading that login at the hub, with no browser. Without a login on the machine, the launcher signs in through the browser as today. The harness's own MCP sign-in is unchanged, so a person has at most two sign-ins: the CLI's and the harness's.

**Architecture:** The hub's OAuth token endpoint gains an RFC 8693 token exchange: the agenthub CLI presents a live access token from its ordinary sign-in (client `agenthub-cli`, resource the hub's `/mcp`) and receives a new grant family for the launcher resource (`<hub>/api/launcher`), for the same person, separately revocable. The CLI's launcher tries the exchange before the browser sign-in, including when it runs in the background.

**Tech Stack:** TypeScript, Node, vitest.

**Design (agreed with the user, 2026-11-27):** two sign-ins at most — `agenthub login` for the CLI (hooks and launcher), the harness's own MCP OAuth unchanged; no bridge, no plugin changes, the CLI stays optional for harness users.

## Global Constraints

- Only a token from the person's ordinary CLI sign-in can be exchanged: client `agenthub-cli`, resource the hub's own `/mcp` resource, not expired, not revoked. Refuse worker tokens (`WORKER_CLIENT_PREFIX` clients), bot tokens, orchestrator tokens, launcher tokens and tokens of any other client.
- The new launcher credential is its own grant family (new `fam_…` id), revocable on its own; revoking it never revokes the CLI login, and revoking the CLI login doesn't revoke it.
- Every exchange is audited (`launcher.exchange`, actor the person).
- If the exchange fails for any reason, the launcher falls back to today's browser sign-in (in a terminal) or today's "run agenthub launcher install to sign in" stop (in the background) — never a worse outcome than today.
- Tests that need Postgres: `AGENTHUB_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55433/agenthub_test` (container `agenthub-pg`). Never port 55432. Full suite with `--maxWorkers=3`.
- `npm test` and `npm run typecheck` pass; CHANGELOG line under **Unreleased**; wiki in the same PR.

## Review Focus

1. A stolen worker token, bot token, orchestrator token or launcher token must not be exchangeable into a launcher credential. Pinned in Task 1.
2. A refresh token (not an access token) presented as the subject must be refused (only live access tokens are exchanged). Pinned in Task 1.
3. A launcher running as a background service whose credential expired must recover by exchange when the machine's CLI login still works, and must stop with today's message when it doesn't. Pinned in Task 2.
4. A machine whose CLI login belongs to a different hub must not be used for this hub's exchange. Pinned in Task 2.
5. Signing out of the CLI (`agenthub logout`) must not sign the launcher out, and `agenthub launcher logout` must not sign the CLI out. Pinned in Task 2.

---

### Task 1: The hub exchanges a CLI sign-in for a launcher credential

**Files:**
- Modify: `src/auth/server.ts` (`token()` ~line 697: new case `urn:ietf:params:oauth:grant-type:token-exchange`; metadata `grant_types_supported` ~line 193 lists it)
- Test: `test/auth.test.ts`

**Interfaces:**
- Produces: `POST /oauth/token` with form `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `client_id=agenthub-cli`, `subject_token=<access token>`, `subject_token_type=urn:ietf:params:oauth:token-type:access_token`, `resource=<hub>/api/launcher` → `200 { access_token, token_type: "Bearer", expires_in, refresh_token, scope, issued_token_type: "urn:ietf:params:oauth:token-type:access_token" }` (the same shape `issue()` returns, plus `issued_token_type`). Errors are OAuth errors: `invalid_request` (missing or wrong `subject_token_type`), `invalid_target` (resource isn't the launcher resource), `invalid_grant` (subject token unknown, expired, revoked, or not an ordinary CLI sign-in), `invalid_client` (client isn't `agenthub-cli`).

- [ ] **Step 1: Write the failing tests** in `test/auth.test.ts` (next to the device-flow tests, reusing their helpers to get a real CLI access token):

```ts
it("exchanges a CLI sign-in for a launcher credential of the same person, as its own grant", async () => {
  // device-flow sign-in as alice → access token A (resource /mcp, client agenthub-cli)
  // POST token-exchange with A, resource <hub>/api/launcher → 200; the new access token authenticates /api/launcher as alice
  // its refresh token refreshes; its familyId differs from A's; revoking the launcher family leaves A working and vice versa
  // audit has "launcher.exchange" by alice
});
it("refuses to exchange anything but a live ordinary CLI access token", async () => {
  // a worker token, a bot (client_credentials) token, an orchestrator token, a launcher token, an expired CLI token,
  // a revoked CLI token, a CLI refresh token as subject_token, garbage → invalid_grant; nothing issued, no audit row
  // wrong subject_token_type → invalid_request; resource /mcp or orchestrator → invalid_target; client other than agenthub-cli → invalid_client
});
```

- [ ] **Step 2: Run** `npx vitest run test/auth.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** the case: look up `getAccessToken(sha256(subject_token))`; require `clientId === CLI_CLIENT_ID`, `resource === this.resource`, `expiresAt > now`, family not revoked (check how other paths decide a revoked family), the user exists and isn't a bot; then `issue(userId, CLI_CLIENT_ID, SCOPE, this.launcherResource, randomToken("fam_", 12))` and audit. Add the grant type to the metadata list.
- [ ] **Step 4: Run** the tests, the full suite (`--maxWorkers=3`), `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** — `git commit -m "The hub exchanges a CLI sign-in for a launcher credential"`

### Task 2: The launcher signs in by exchange first

**Files:**
- Modify: `src/cli/launcher.ts` (`runLauncher` ~line 130-175: the `signIn` default and `ensureSignedIn`), the `launcher install` path that "signs the launcher in first if needed" (find it in `src/cli/launcher.ts` or `src/cli/service.ts`)
- Create (if it keeps launcher.ts focused): `src/cli/exchange.ts` with `exchangeForLauncher(hub: string, deps: { store, fetch, env, now? }): Promise<boolean>`
- Test: `test/launcher.test.ts` (or the file that tests `runLauncher`'s sign-in today), `test/cli.test.ts` for `launcher install`

**Interfaces:**
- Consumes: Task 1's exchange; `accessToken(hub, session)` from `src/cli/session.ts` (the CLI's ordinary sign-in for that exact hub, key = hub); `launcherKey(hub)`; `credentialsFrom(...)` from `src/cli/login.ts` to store the result under `launcherKey(hub)`.
- Produces: `exchangeForLauncher` returns true when it stored a launcher credential, false otherwise (no throw for expected failures).

- [ ] **Step 1: Write the failing tests:**

```ts
it("signs the launcher in from the CLI's sign-in without a browser", async () => {
  // store has a CLI credential for hub H, none for the launcher → runLauncher stores a launcher credential via the exchange,
  // never calls the browser sign-in, prints "Signed the launcher in with your agenthub login."
});
it("falls back to the browser sign-in when there's no CLI sign-in or the exchange fails", async () => { /* 400 from hub, no CLI credential, older hub (unsupported_grant_type) */ });
it("recovers in the background by exchange when its credential stopped working", async () => {
  // service mode, launcher credential refused (401) → exchange succeeds → continues; exchange fails → stops with today's message
});
it("never uses a sign-in for another hub", async () => { /* CLI credential for hub X only → no exchange attempted for hub H */ });
it("keeps the two sign-ins separate on logout", async () => {
  // agenthub logout leaves the launcher credential; agenthub launcher logout leaves the CLI credential
});
```
And `agenthub launcher install` with a CLI sign-in present installs without opening a browser.

- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** `signIn` default becomes: try `exchangeForLauncher(hub, …)`; if it returns false, the existing device-flow `login(...)`. In service mode, `ensureSignedIn` tries the exchange before throwing the existing `LauncherStop`. The one-sign-in-per-run guard still applies to the browser path.
- [ ] **Step 4: Run** the tests, the full suite (`--maxWorkers=3`), `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** — `git commit -m "The launcher signs in with your agenthub login when it can"`

### Task 3: Only ask to install the GitHub App when it isn't installed

The user's report: after signing in (`agenthub login` or the launcher's browser sign-in), the success page always says "To use private repos, install the Agent Hub app on them" with an install button (`successPage` in `src/auth/pages.ts` ~line 114, shown when `instance.appInstallUrl` is set, from the device case of the sign-in callback in `src/auth/server.ts` ~line 420). A friend whose repos are already covered by the app (installed by the user on the org) was still asked.

**Files:**
- Modify: `src/providers/clients.ts` (`GitHubClient`: new `hasAppInstallation(token: string): Promise<boolean | undefined>` — `GET {api}/user/installations?per_page=1` with the person's code-host token; `true` when `total_count > 0`, `false` when 0, `undefined` on any error or timeout (2 s))
- Modify: `src/auth/server.ts` (sign-in callback, device case: for an instance with `appInstallUrl`, ask `hasAppInstallation(tokens.accessToken)` through the same client factory the hub uses elsewhere for that instance; pass "installed" to the page), `src/auth/pages.ts` (`successPage` leaves the install block out when the app is known to be installed)
- Test: `test/auth.test.ts`, `test/clients.test.ts`

**Interfaces:**
- Produces: `GitHubClient.hasAppInstallation(token): Promise<boolean | undefined>`.

- [ ] **Step 1: Write the failing tests:** clients — 200 `{"total_count":2,…}` → true; `{"total_count":0}` → false; 401, 500, network error, timeout → undefined. Auth — device sign-in where the fake code host says installed → success page without "Install on your GitHub repos"; says not installed → the install block as today; check fails → the install block as today (never worse than today); a code host without `appInstallUrl` (GitLab, Bitbucket) → no check made.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** as above. The check must never delay the page more than the 2 s timeout and never turn a sign-in into an error.
- [ ] **Step 4: Run** the tests, the full suite (`--maxWorkers=3`), `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** — `git commit -m "Sign-in only asks to install the GitHub App when it isn't installed for you"`

### Task 4: Docs and changelog

**Files:** `docs/wiki/Getting-Started.md` (the install step: you're only asked when the app isn't installed for any of your repos yet), `docs/wiki/Launcher.md` (signing in: uses `agenthub login` when the machine has one, else the browser; the credential is still the launcher's own and revocable on its own; a background launcher recovers by itself while the CLI login works), `docs/wiki/Getting-Started.md` (one CLI sign-in covers hooks and the launcher; the harness's MCP sign-in is separate), `src/cli/help.ts` launcher text if it says the first run always opens a link (then `cd wiki-site && npm run cli-reference`), `docs/wiki/Troubleshooting.md` if a new message appears, `CHANGELOG.md` (Unreleased).

- [ ] **Step 1:** Write them for users, in plain sentences.
- [ ] **Step 2:** `npm test` — PASS.
- [ ] **Step 3: Commit** — `git commit -m "Docs: the launcher reuses agenthub login"`
