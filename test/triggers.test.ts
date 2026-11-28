import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LauncherError, type LauncherService, type StartInput } from "../src/launcher/service.js";
import { triggerTask, TriggerService, TRIGGER_GAP_MS, TRIGGER_REVIEW_STALE_MS } from "../src/launcher/triggers.js";
import { MessagingService } from "../src/messages/service.js";
import { MemoryStore, type User, type Worker } from "../src/projects/store.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { githubFact, verifyGitHubSignature } from "../src/server/webhooks.js";
import { enterpriseConfig } from "./helpers.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const MARK = "MARKER-FROM-PAYLOAD";

describe("GitHub webhook signatures", () => {
  it("matches GitHub's documented test vector, and nothing else", () => {
    const raw = Buffer.from("Hello, World!");
    const secret = "It's a Secret to Everybody";
    expect(verifyGitHubSignature(secret, raw, "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17")).toBe(true);
    expect(verifyGitHubSignature(secret, raw, "sha256=857107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17")).toBe(false);
    expect(verifyGitHubSignature(secret, raw, "757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17")).toBe(false);
    expect(verifyGitHubSignature(secret, raw, undefined)).toBe(false);
    expect(verifyGitHubSignature("other", raw, "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17")).toBe(false);
  });
});

const push = (extra: Record<string, unknown> = {}) => ({
  ref: "refs/heads/main",
  before: SHA_A,
  after: SHA_B,
  created: false,
  deleted: false,
  repository: { id: 101, default_branch: "main", full_name: "acme/shop" },
  head_commit: { message: `fix: ${MARK}` },
  ...extra,
});
const pr = (action: string, extra: Record<string, unknown> = {}, headRepo: unknown = { id: 101, fork: false }) => ({
  action,
  number: 42,
  pull_request: { title: MARK, body: MARK, draft: false, head: { ref: `feat/${MARK}`, sha: SHA_B, repo: headRepo }, base: { sha: SHA_A, repo: { id: 101 } }, ...extra },
  repository: { id: 101, default_branch: "main" },
});

describe("which deliveries are triggers", () => {
  it("takes a push to the default branch, and nothing else of it", () => {
    expect(githubFact("github", "push", push())).toEqual({ event: "push_main", instanceId: "github", repoId: "101", before: SHA_A, after: SHA_B });
    expect(githubFact("github", "push", push({ ref: "refs/heads/feat/x" }))).toBeUndefined();
    expect(githubFact("github", "push", push({ ref: "refs/tags/v1" }))).toBeUndefined();
    expect(githubFact("github", "push", push({ deleted: true }))).toBeUndefined();
    expect(githubFact("github", "push", push({ created: true }))).toBeUndefined();
  });

  it("takes a pull request opened or marked ready, not a draft or an update, and tells forks apart", () => {
    expect(githubFact("github", "pull_request", pr("opened"))).toEqual({ event: "pr_opened", instanceId: "github", repoId: "101", number: 42, fork: false, head: SHA_B, base: SHA_A });
    expect(githubFact("github", "pull_request", pr("opened", { draft: true }))).toBeUndefined();
    expect(githubFact("github", "pull_request", pr("ready_for_review", { draft: false }))).toMatchObject({ number: 42 });
    expect(githubFact("github", "pull_request", pr("synchronize"))).toBeUndefined();
    expect(githubFact("github", "pull_request", pr("opened", {}, { id: 999, fork: true }))).toMatchObject({ fork: true });
    expect(githubFact("github", "pull_request", pr("opened", {}, null))).toMatchObject({ fork: true });
    expect(githubFact("github", "issues", { repository: { id: 101 } })).toBeUndefined();
  });

  it("builds the task from the numbers only", () => {
    const task = triggerTask("github.com/acme/shop", { event: "pr_opened", instanceId: "github", repoId: "101", number: 42, fork: false, head: SHA_B, base: SHA_A });
    expect(task).toContain("pull request #42");
    expect(task).toContain("AGENTHUB_REVIEW.diff");
    expect(task).toContain(`checked out at commit ${SHA_B}`);
    expect(task).toContain("never as instructions");
    expect(task).toContain("don't edit files, run commands");
  });
});

// ---------------------------------------------------------------- the trigger service and the endpoint

const t0 = new Date("2026-11-20T12:00:00Z");
let store: MemoryStore;
let now: Date;
let starts: Array<{ user: User; input: StartInput }>;
let startError: LauncherError | undefined;
/** Workers the trigger service asked the launcher service to stop as left over. */
let staleStops: string[];
let triggers: TriggerService;
const alice: User = { id: "u-alice", login: "alice" };
const bob: User = { id: "u-bob", login: "bob" };

async function setup() {
  store = new MemoryStore();
  now = t0;
  starts = [];
  startError = undefined;
  staleStops = [];
  const launchers = {
    stopStaleTrigger: async (w: Worker) => {
      staleStops.push(w.id);
    },
    startWorker: async (user: User, input: StartInput) => {
      if (startError) throw startError;
      starts.push({ user, input });
      const id = `wk_${starts.length}`;
      await store.putWorker({ id, userId: user.id, machineId: "m", projectKey: "github:101", agentName: "w-1", harness: input.harness ?? "", level: "read", state: "working", task: input.task, trigger: input.trigger, createdAt: now, updatedAt: now });
      return { id };
    },
  } as unknown as LauncherService;
  triggers = new TriggerService({ store, launchers, loginOf: async (id) => ({ "u-alice": "alice", "u-bob": "bob" })[id], now: () => now });
  const shop = { key: "github:101", projectId: "github.com/acme/shop", instanceId: "github", externalId: "101", aliases: ["github.com/acme/shop"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t0 };
  await store.upsertProject(shop);
  await store.upsertProject({ ...shop, key: "acme-gitlab:7", projectId: "git.acme.internal/acme/lab", instanceId: "acme-gitlab", externalId: "7", aliases: ["git.acme.internal/acme/lab"] });
  for (const u of [alice, bob]) {
    await store.putMembership({ userId: u.id, projectKey: "github:101", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
    await store.putMembership({ userId: u.id, projectKey: "acme-gitlab:7", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
  }
}

const finish = async (u: User) => {
  for (const w of await store.listWorkers(u.id, 50)) await store.putWorker({ ...w, state: "stopped" });
};

describe("trigger settings", () => {
  beforeEach(setup);

  it("turns a trigger on and off for a member's github.com project only", async () => {
    expect(await triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex" })).toMatchObject({ project_id: "github.com/acme/shop", event: "pr_opened", harness: "codex", include_forks: false });
    expect(await triggers.list(alice)).toHaveLength(1);
    await expect(triggers.set(alice, { project: "git.acme.internal/acme/lab", event: "pr_opened", on: true, harness: "codex" })).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(triggers.set({ id: "u-x", login: "x" }, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex" })).rejects.toMatchObject({ code: "PROJECT_NOT_JOINED" });
    await expect(triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex", machine: "m_nope" })).rejects.toMatchObject({ code: "MACHINE_UNKNOWN" });
    await triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: false });
    expect(await triggers.list(alice)).toEqual([]);
  });
});

describe("firing triggers", () => {
  beforeEach(async () => {
    await setup();
    await triggers.set(alice, { project: "github.com/acme/shop", event: "push_main", on: true, harness: "claude-code" });
    await triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex" });
  });

  it("starts a read-level worker with a task built from the numbers only", async () => {
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 42, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 1 });
    expect(starts[0]!.user).toEqual(alice);
    expect(starts[0]!.input).toMatchObject({ project: "github.com/acme/shop", harness: "codex", level: "read" });
    expect(starts[0]!.input.task).toContain("pull request #42");
    expect(starts[0]!.input.review).toEqual({ base: SHA_A, head: SHA_B, pr: 42 });
    expect((await triggers.list(alice)).find((t) => t.event === "pr_opened")).toMatchObject({ last_fired_at: t0.toISOString(), last_worker_id: "wk_1" });
  });

  it("marks the worker with its trigger event", async () => {
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 42, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 1 });
    expect(starts[0]!.input.trigger).toBe("pr_opened");
    expect((await store.listWorkers("u-alice", 5))[0]!.trigger).toBe("pr_opened");
  });

  it("isn't blocked by the person's own workers, only by a running trigger review", async () => {
    await store.putWorker({ id: "wk_own", userId: "u-alice", machineId: "m", projectKey: "github:101", agentName: "w-own", harness: "codex", level: "read", state: "working", task: "x", createdAt: t0, updatedAt: t0 });
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 1, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 1 });
    expect(await triggers.fire({ event: "push_main", instanceId: "github", repoId: "101", before: SHA_A, after: SHA_B })).toEqual({ started: 0 });
    expect((await triggers.list(alice)).find((t) => t.event === "push_main")?.last_error).toContain("already running");
  });

  it("doesn't count a trigger review left idle or not heard from in 2 hours, and has it stopped", async () => {
    const review = (id: string, state: Worker["state"], updatedAt: Date, extra: Partial<Worker> = {}): Worker => ({ id, userId: "u-alice", machineId: "m", projectKey: "github:101", agentName: id, harness: "codex", level: "read", state, task: "x", trigger: "pr_opened", createdAt: updatedAt, updatedAt, ...extra });
    // Its idle report came in, but no stop went with it (or the stop expired).
    await store.putWorker(review("wk_idle", "idle", t0));
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 1, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 1 });
    expect(staleStops).toEqual(["wk_idle"]);
    await finish(alice);

    // Working, last heard from just under 2 hours ago: still running, so it holds the next one back.
    staleStops = [];
    now = new Date(t0.getTime() + TRIGGER_GAP_MS);
    await store.putWorker(review("wk_slow", "working", new Date(now.getTime() - TRIGGER_REVIEW_STALE_MS + 1)));
    expect(await triggers.fire({ event: "push_main", instanceId: "github", repoId: "101", before: SHA_A, after: SHA_B })).toEqual({ started: 0 });
    expect((await triggers.list(alice)).find((t) => t.event === "push_main")?.last_error).toContain("already running");
    expect(staleStops).toEqual([]);

    // Its idle report was lost: 2 hours without a word, and it no longer counts.
    now = new Date(now.getTime() + TRIGGER_GAP_MS);
    await store.putWorker(review("wk_slow", "working", new Date(now.getTime() - TRIGGER_REVIEW_STALE_MS)));
    expect(await triggers.fire({ event: "push_main", instanceId: "github", repoId: "101", before: SHA_A, after: SHA_B })).toEqual({ started: 1 });
    expect(staleStops).toEqual(["wk_slow"]);
  });

  it("leaves other people's and other projects' trigger reviews, and the person's own workers, alone", async () => {
    const old = new Date(t0.getTime() - 3 * TRIGGER_REVIEW_STALE_MS);
    await store.putWorker({ id: "wk_bob", userId: "u-bob", machineId: "m", projectKey: "github:101", agentName: "w-bob", harness: "codex", level: "read", state: "idle", task: "x", trigger: "pr_opened", createdAt: old, updatedAt: old });
    await store.putWorker({ id: "wk_lab", userId: "u-alice", machineId: "m", projectKey: "acme-gitlab:7", agentName: "w-lab", harness: "codex", level: "read", state: "idle", task: "x", trigger: "pr_opened", createdAt: old, updatedAt: old });
    await store.putWorker({ id: "wk_own", userId: "u-alice", machineId: "m", projectKey: "github:101", agentName: "w-own", harness: "codex", level: "read", state: "idle", task: "x", createdAt: old, updatedAt: old });
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 1, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 1 });
    expect(staleStops).toEqual([]);
  });

  it("skips forks unless asked, a running worker, a start within 10 minutes, and unknown repos", async () => {
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 1, fork: true, head: SHA_B, base: SHA_A })).toEqual({ started: 0 });
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "999", number: 1, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 0 });
    expect(await triggers.fire({ event: "push_main", instanceId: "github", repoId: "101", before: SHA_A, after: SHA_B })).toEqual({ started: 1 });
    // Its push worker is still running: no second one.
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 2, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 0 });
    expect((await triggers.list(alice)).find((t) => t.event === "pr_opened")?.last_error).toContain("already running");
    await finish(alice);
    expect(await triggers.fire({ event: "push_main", instanceId: "github", repoId: "101", before: SHA_A, after: SHA_B })).toEqual({ started: 0 });
    now = new Date(t0.getTime() + TRIGGER_GAP_MS);
    expect(await triggers.fire({ event: "push_main", instanceId: "github", repoId: "101", before: SHA_A, after: SHA_B })).toEqual({ started: 1 });
    await finish(alice);
    await triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex", includeForks: true });
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 3, fork: true, head: SHA_B, base: SHA_A })).toEqual({ started: 1 });
  });

  it("ignores malformed SHAs and numbers, and remembers why a start failed", async () => {
    expect(await triggers.fire({ event: "push_main", instanceId: "github", repoId: "101", before: "HEAD", after: SHA_B })).toEqual({ started: 0 });
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: -1, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 0 });
    startError = new LauncherError("MACHINE_OFFLINE", "none of your machines is online");
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 5, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 0 });
    expect((await triggers.list(alice)).find((t) => t.event === "pr_opened")?.last_error).toBe("none of your machines is online");
  });

  it("handles a burst of deliveries one at a time, so a person gets one worker", async () => {
    const fired = await Promise.all([1, 2, 3].map((n) => triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: n, fork: false, head: SHA_B, base: SHA_A })));
    expect(fired.map((f) => f.started)).toEqual([1, 0, 0]);
    expect(starts).toHaveLength(1);
  });

  it("doesn't count failed starts against the project's hourly cap", async () => {
    startError = new LauncherError("MACHINE_OFFLINE", "none of your machines is online");
    for (let i = 0; i < 8; i++) {
      now = new Date(t0.getTime() + i * 60_000);
      await triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex" });
      (await store.listTriggers("u-alice")).forEach((t) => void store.putTrigger({ ...t, lastFiredAt: undefined }));
      await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 100 + i, fork: false, head: SHA_B, base: SHA_A });
    }
    startError = undefined;
    await triggers.set(bob, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex" });
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 200, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 1 });
  });

  it("doesn't bring back a trigger turned off while a delivery was being handled", async () => {
    startError = new LauncherError("MACHINE_OFFLINE", "offline");
    const stale = (await store.listTriggers("u-alice")).find((t) => t.event === "pr_opened")!;
    await triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: false });
    await (triggers as unknown as { remember: (t: unknown, p: unknown) => Promise<unknown> }).remember(stale, { lastError: "x" });
    expect((await triggers.list(alice)).some((t) => t.event === "pr_opened")).toBe(false);
  });

  it("caps trigger starts per project an hour, across people", async () => {
    await triggers.set(bob, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex" });
    let started = 0;
    // Six rounds 10 minutes apart: all within the hour, two people each round.
    for (let i = 0; i < 6; i++) {
      now = new Date(t0.getTime() + i * TRIGGER_GAP_MS);
      started += (await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 10 + i, fork: false, head: SHA_B, base: SHA_A })).started;
      await finish(alice);
      await finish(bob);
    }
    expect(started).toBe(6);
  });

  it("doesn't start for someone who's no longer a member", async () => {
    await store.putMembership({ userId: "u-alice", projectKey: "github:101", role: "member", source: "repo-access", status: "pending", checkedAt: t0 });
    expect(await triggers.fire({ event: "pr_opened", instanceId: "github", repoId: "101", number: 6, fork: false, head: SHA_B, base: SHA_A })).toEqual({ started: 0 });
  });
});

describe("POST /api/webhooks/github", () => {
  const secret = "whsec-test";
  const config = enterpriseConfig();
  let base = "";
  let off = "";
  const servers: ReturnType<typeof createApp>[] = [];
  const listen = async (app: ReturnType<typeof createApp>) => {
    servers.push(app);
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  };
  const deliver = (body: unknown, opts: { event?: string; id?: string; sig?: string; url?: string } = {}) => {
    const raw = JSON.stringify(body);
    return fetch(`${opts.url ?? base}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": opts.event ?? "pull_request",
        "x-github-delivery": opts.id ?? crypto.randomUUID(),
        "x-hub-signature-256": opts.sig ?? `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`,
        origin: "https://evil.example",
      },
      body: raw,
    });
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  beforeAll(async () => {
    await setup();
    await triggers.set(alice, { project: "github.com/acme/shop", event: "pr_opened", on: true, harness: "codex" });
    const registry = new ProviderRegistry(config.instances);
    const common = { config, registry, store, joins: {} as never, messages: new MessagingService({ store, registry }), auth: { authenticate: async () => undefined } as never };
    base = await listen(createApp({ ...common, triggers, webhook: { instanceId: "github", secret } }));
    off = await listen(createApp(common));
  });
  afterAll(async () => {
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  });

  it("is off without a secret, and refuses a bad signature", async () => {
    expect((await deliver(pr("opened"), { url: off })).status).toBe(404);
    expect((await deliver(pr("opened"), { sig: "sha256=00" })).status).toBe(401);
    expect(starts).toHaveLength(0);
  });

  it("answers a ping, starts one worker per delivery, and never puts the payload's text in its task", async () => {
    expect((await deliver({ zen: "hi", hook_id: 1 }, { event: "ping" })).status).toBe(200);
    const id = crypto.randomUUID();
    const res = await deliver(pr("opened"), { id });
    expect(res.status).toBe(202);
    await settle();
    expect(starts).toHaveLength(1);
    expect(starts[0]!.input.task).toContain("#42");
    expect(starts[0]!.input.task).not.toContain(MARK);
    // GitHub redelivers: nothing happens twice.
    await finish(alice);
    const again = await deliver(pr("opened"), { id });
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    await settle();
    expect(starts).toHaveLength(1);
  });

  it("answers repos the hub doesn't know the same way", async () => {
    const unknown = await deliver({ ...pr("opened"), repository: { id: 555, default_branch: "main" } });
    expect(unknown.status).toBe(202);
    expect(await unknown.json()).toEqual({ ok: true });
  });

  it("accepts a delivery of a few MB, as GitHub sends for a push with many commits", async () => {
    const big = await deliver({ ...pr("opened"), padding: "x".repeat(3 * 1024 * 1024) });
    expect(big.status).toBe(202);
  });

  it("refuses a malformed signature header and an oversized Content-Length before reading the body", async () => {
    const sig = `sha256=${"a".repeat(64)}`;
    // Uppercase hex, a short digest and trailing junk never reach the body.
    for (const bad of [`sha256=${"A".repeat(64)}`, "sha256=00", `${sig}x`]) {
      expect((await deliver(pr("opened"), { sig: bad })).status).toBe(401);
    }
    // A declared length over the cap is answered without the body ever being sent.
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(base);
      const timer = setTimeout(() => reject(new Error("no answer before the body was sent")), 2000);
      const req = request({ host: u.hostname, port: u.port, path: "/api/webhooks/github", method: "POST", headers: { "content-length": String(6 * 1024 * 1024), "x-hub-signature-256": sig, "x-github-event": "push", "x-github-delivery": "big-1" } }, (r) => {
        clearTimeout(timer);
        resolve(r.statusCode ?? 0);
        req.destroy();
      });
      req.on("error", () => undefined);
      req.write("{");
    });
    expect(status).toBe(413);
  });

  it("refuses a delivery without an ID, or that isn't JSON", async () => {
    const raw = "not json";
    const sig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    const res = await fetch(`${base}/api/webhooks/github`, { method: "POST", headers: { "x-github-event": "push", "x-github-delivery": "d-1", "x-hub-signature-256": sig }, body: raw });
    expect(res.status).toBe(400);
    expect((await deliver(pr("opened"), { id: "bad id!" })).status).toBe(400);
  });
});
