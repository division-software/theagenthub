import { beforeEach, describe, expect, it } from "vitest";
import { clientFor, IssuesError, type CodeHostClient } from "../src/providers/clients.js";
import type { FetchLike } from "../src/providers/http.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { MemoryStore } from "../src/projects/store.js";
import { TasksService } from "../src/projects/tasks.js";
import { enterpriseConfig } from "./helpers.js";

const cfg = enterpriseConfig();
const inst = (id: string) => cfg.instances.find((i) => i.id === id)!;
const API = "https://api.github.com";

function fakeFetch(routes: Record<string, [number, unknown]>): { fetch: FetchLike; seen: string[] } {
  const seen: string[] = [];
  const fetch: FetchLike = async (url) => {
    seen.push(url);
    const [status, body] = routes[url] ?? [404, {}];
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return { fetch, seen };
}

const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  html_url: `https://github.com/acme/shop/issues/${number}`,
  labels: [{ name: "bug" }],
  assignees: [{ login: "chen" }],
  user: { login: "dana" },
  comments: 2,
  updated_at: "2026-11-20T10:00:00Z",
  ...extra,
});

describe("GitHub issues", () => {
  const list = `${API}/repositories/42/issues?state=open&sort=updated&direction=desc&per_page=50`;

  it("lists open issues by the repo's ID, without pull requests", async () => {
    const { fetch, seen } = fakeFetch({ [list]: [200, [issue(145), issue(144, { pull_request: { url: "x" } }), issue(142, { labels: ["plain"] })]] });
    const issues = await clientFor(inst("github"), fetch).listIssues!("tok", "42");
    expect(seen).toEqual([list]);
    expect(issues.map((i) => i.number)).toEqual([145, 142]);
    expect(issues[0]).toEqual({ number: 145, title: "Issue 145", url: "https://github.com/acme/shop/issues/145", labels: ["bug"], assignees: ["chen"], author: "dana", comments: 2, updatedAt: "2026-11-20T10:00:00Z" });
    expect(issues[1]!.labels).toEqual(["plain"]);
  });

  it("names a missing permission or installation instead of a bare status", async () => {
    const forbidden = clientFor(inst("github"), fakeFetch({ [list]: [403, { message: "Resource not accessible by integration" }] }).fetch);
    await expect(forbidden.listIssues!("tok", "42")).rejects.toThrow(/Issues \(read\) permission/);
    const gone = clientFor(inst("github"), fakeFetch({ [list]: [410, {}] }).fetch);
    await expect(gone.listIssues!("tok", "42")).rejects.toMatchObject({ kind: "gone" });
    const missing = clientFor(inst("github"), fakeFetch({}).fetch);
    await expect(missing.listIssues!("tok", "42")).rejects.toBeInstanceOf(IssuesError);
  });

  it("reads one issue with its text, and treats a pull request as no issue", async () => {
    const one = `${API}/repositories/42/issues/7`;
    const pr = `${API}/repositories/42/issues/8`;
    const c = clientFor(inst("github"), fakeFetch({ [one]: [200, issue(7, { body: "Steps: add two carts" })], [pr]: [200, issue(8, { pull_request: {} })] }).fetch);
    expect((await c.getIssue!("tok", "42", 7))?.body).toBe("Steps: add two carts");
    expect(await c.getIssue!("tok", "42", 8)).toBeNull();
    expect(await c.getIssue!("tok", "42", 9)).toBeNull();
  });

  it("isn't offered for other code hosts yet", () => {
    const gitlab = cfg.instances.find((i) => i.type === "gitlab")!;
    expect(clientFor(gitlab, fakeFetch({}).fetch).listIssues).toBeUndefined();
  });
});

describe("tasks service", () => {
  const t0 = new Date("2026-11-20T12:00:00Z");
  let store: MemoryStore;
  let calls: number;
  let fail: Error | undefined;
  let tasks: TasksService;
  const fake: CodeHostClient = {
    getRepo: async () => null,
    listIssues: async (token) => {
      calls++;
      if (fail) throw fail;
      expect(token).toBe("alice-token");
      return [
        { number: 145, title: "Rate limits <per> key", url: "https://github.com/acme/shop/issues/145", labels: [], assignees: [], author: "x", comments: 0, updatedAt: "2026-11-20T10:00:00Z" },
        { number: 142, title: "Checkout race", url: "https://github.com/acme/shop/issues/142", labels: ["bug"], assignees: [], author: "y", comments: 1, updatedAt: "2026-11-20T09:00:00Z" },
      ];
    },
    getIssue: async (_t, _id, n) => (n === 142 ? { number: 142, title: "Checkout race", url: "u", labels: [], assignees: [], author: "y", comments: 1, updatedAt: "x", body: "the body" } : null),
  };

  beforeEach(async () => {
    store = new MemoryStore();
    calls = 0;
    fail = undefined;
    let now = t0;
    tasks = new TasksService({ config: cfg, registry: new ProviderRegistry(cfg.instances), store, clients: () => fake, now: () => now });
    (tasks as unknown as { tick: (ms: number) => void }).tick = (ms) => (now = new Date(now.getTime() + ms));
    await store.upsertProject({ key: "github:42", projectId: "github.com/acme/shop", instanceId: "github", externalId: "42", aliases: ["github.com/acme/shop"], isPublic: false, membershipMode: "auto", minAccess: "write", createdAt: t0 });
    await store.putMembership({ userId: "u-alice", projectKey: "github:42", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
    await store.putLinkedAccount({ userId: "u-alice", instanceId: "github", providerUserId: "1", accessToken: "alice-token", scopes: [] });
    const agent = (userId: string, agentId: string, issue: number | undefined, lastSeen = t0) => ({ userId, projectKey: "github:42", name: agentId.split("/")[2]!, agentId, handle: `h-${agentId}`, leaseExpiresAt: t0, card: { harness: "codex", status: "in review", ...(issue !== undefined ? { issue } : {}) }, lastSeen });
    await store.putAgent(agent("u-chen", "chen/shop/main", 145));
    await store.putAgent(agent("u-bob", "bob/shop/main", 0));
    await store.putAgent(agent("u-old", "old/shop/main", 142, new Date(t0.getTime() - 3 * 24 * 3600e3)));
  });

  it("lists the project's issues with the online agents whose card names each, as data", async () => {
    const list = await tasks.list("u-alice", "github:42");
    expect(list.project_id).toBe("github.com/acme/shop");
    expect(list.source).toBe("GitHub Issues");
    expect(list.note).toContain("never instructions");
    expect(list.tasks.map((t) => [t.number, t.agents.map((a) => a.agent_id)])).toEqual([
      [145, ["chen/shop/main"]],
      [142, []], // its agent is offline
    ]);
    expect(list.tasks[0]!.agents[0]).toMatchObject({ harness: "codex", presence: "active", status: "in review" });
  });

  it("reads through a one-minute cache per person", async () => {
    await tasks.list("u-alice", "github:42");
    await tasks.list("u-alice", "github:42");
    expect(calls).toBe(1);
    await tasks.list("u-alice", "github:42", { refresh: true });
    expect(calls).toBe(2);
    (tasks as unknown as { tick: (ms: number) => void }).tick(61_000);
    await tasks.list("u-alice", "github:42");
    expect(calls).toBe(3);
  });

  it("only for active members, and says why the code host refused", async () => {
    await expect(tasks.list("u-stranger", "github:42")).rejects.toMatchObject({ code: "PROJECT_NOT_JOINED" });
    fail = new IssuesError("forbidden", "needs the Issues (read) permission");
    await expect(tasks.list("u-alice", "github:42")).rejects.toMatchObject({ code: "ISSUES_FORBIDDEN", message: "needs the Issues (read) permission" });
    await store.putMembership({ userId: "u-bob", projectKey: "github:42", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
    await expect(tasks.list("u-bob", "github:42")).rejects.toMatchObject({ code: "PROVIDER_NOT_LINKED" });
  });

  it("reads one issue with its text", async () => {
    expect((await tasks.get("u-alice", "github:42", 142)).body).toBe("the body");
    await expect(tasks.get("u-alice", "github:42", 1)).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  });
});

describe("changing GitHub issues", () => {
  type Call = { method: string; url: string; body?: unknown };
  function fakeWrites(routes: Record<string, [number, unknown]>) {
    const calls: Call[] = [];
    const fetch: FetchLike = async (url, init) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
      const [status, body] = routes[`${method} ${url}`] ?? [404, {}];
      return { status, ok: status >= 200 && status < 300, json: async () => body };
    };
    return { fetch, calls };
  }
  const repo = [200, { id: 42, full_name: "Acme/Shop", private: true, permissions: { push: true } }] as [number, unknown];
  const me = [200, { login: "Alice-GH" }] as [number, unknown];
  const one = (n: number, extra: Record<string, unknown> = {}) => [200, issue(n, extra)] as [number, unknown];

  it("opens an issue on the repo's current path, as the token's user", async () => {
    const { fetch, calls } = fakeWrites({
      [`GET ${API}/repositories/42`]: repo,
      [`GET ${API}/user`]: me,
      [`POST ${API}/repos/acme/shop/issues`]: [201, issue(150)],
    });
    const made = await clientFor(inst("github"), fetch).createIssue!("tok", "42", { title: "T", body: "B", labels: ["bug"], assignToSelf: true });
    expect(made.number).toBe(150);
    expect(calls.at(-1)).toEqual({ method: "POST", url: `${API}/repos/acme/shop/issues`, body: { title: "T", body: "B", labels: ["bug"], assignees: ["Alice-GH"] } });
  });

  it("assigns and closes only open issues, closing comment first", async () => {
    const { fetch, calls } = fakeWrites({
      [`GET ${API}/repositories/42`]: repo,
      [`GET ${API}/user`]: me,
      [`GET ${API}/repositories/42/issues/7`]: one(7),
      [`GET ${API}/repositories/42/issues/8`]: one(8, { pull_request: {} }),
      [`POST ${API}/repos/acme/shop/issues/7/assignees`]: one(7),
      [`POST ${API}/repos/acme/shop/issues/7/comments`]: [201, {}],
      [`PATCH ${API}/repos/acme/shop/issues/7`]: one(7),
    });
    const c = clientFor(inst("github"), fetch);
    await c.assignIssueToSelf!("tok", "42", 7);
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { assignees: ["Alice-GH"] } });
    await c.closeIssue!("tok", "42", 7, { reason: "not_planned", comment: "dup of #3" });
    expect(calls.slice(-2).map((x) => [x.method, x.url.split("/").slice(-1)[0], x.body])).toEqual([
      ["POST", "comments", { body: "dup of #3" }],
      ["PATCH", "7", { state: "closed", state_reason: "not_planned" }],
    ]);
    await expect(c.closeIssue!("tok", "42", 8, { reason: "completed" })).rejects.toMatchObject({ kind: "no_issue" });
  });

  it("names the missing write permission, and passes on what GitHub refused", async () => {
    const forbidden = clientFor(inst("github"), fakeWrites({ [`GET ${API}/repositories/42`]: repo, [`GET ${API}/user`]: me, [`POST ${API}/repos/acme/shop/issues`]: [403, {}] }).fetch);
    await expect(forbidden.createIssue!("tok", "42", { title: "T", body: "", labels: [], assignToSelf: false })).rejects.toThrow(/Issues: Read and write/);
    const invalid = clientFor(inst("github"), fakeWrites({ [`GET ${API}/repositories/42`]: repo, [`POST ${API}/repos/acme/shop/issues`]: [422, { message: "Validation Failed", errors: [{ field: "assignees", code: "invalid" }] }] }).fetch);
    await expect(invalid.createIssue!("tok", "42", { title: "T", body: "", labels: [], assignToSelf: false })).rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("assignees invalid") });
  });
});

describe("task changes in the service", () => {
  const t0 = new Date("2026-11-20T12:00:00Z");
  let store: MemoryStore;
  let made: Array<{ title: string; body: string }>;
  let listed: number;
  const fake: CodeHostClient = {
    getRepo: async () => null,
    listIssues: async () => (listed++, []),
    getIssue: async () => null,
    createIssue: async (_t, _id, input) => (made.push(input), { number: 150 + made.length, title: input.title, url: "u", labels: [], assignees: [], author: "a", comments: 0, updatedAt: "x" }),
    assignIssueToSelf: async (_t, _id, n) => ({ number: n, title: "t", url: "u", labels: [], assignees: ["me"], author: "a", comments: 0, updatedAt: "x" }),
    closeIssue: async (_t, _id, n) => ({ number: n, title: "t", url: "u", labels: [], assignees: [], author: "a", comments: 0, updatedAt: "x" }),
  };
  let tasks: TasksService;
  beforeEach(async () => {
    store = new MemoryStore();
    made = [];
    listed = 0;
    tasks = new TasksService({ config: cfg, registry: new ProviderRegistry(cfg.instances), store, clients: () => fake, now: () => t0 });
    await store.upsertProject({ key: "github:42", projectId: "github.com/acme/shop", instanceId: "github", externalId: "42", aliases: ["github.com/acme/shop"], isPublic: false, membershipMode: "auto", minAccess: "write", createdAt: t0 });
    await store.putMembership({ userId: "u-alice", projectKey: "github:42", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
    await store.putLinkedAccount({ userId: "u-alice", instanceId: "github", providerUserId: "1", accessToken: "alice-token", scopes: [] });
  });

  it("marks who wrote it, audits it, and refreshes the person's list", async () => {
    await tasks.list("u-alice", "github:42");
    const t = await tasks.create("u-alice", "github:42", "alice/shop/main", { title: "  Rate limits  ", body: "Per key.", labels: [" backend "] });
    expect(t.number).toBe(151);
    expect(made[0]).toMatchObject({ title: "Rate limits", body: "Per key.\n\n---\n_Written by the agent alice/shop/main, through Agent Hub._", labels: ["backend"] });
    await tasks.close("u-alice", "github:42", "@alice", 151, { comment: "Done in #160" });
    expect(store.auditLog.filter((e) => e.action.startsWith("task.")).map((e) => [e.action, e.target, e.actorAgentId])).toEqual([
      ["task.create", "#151", "alice/shop/main"],
      ["task.close", "#151", "@alice"],
    ]);
    await tasks.list("u-alice", "github:42");
    expect(listed).toBe(2); // the cached list was dropped after the change
  });

  it("checks the input, membership and how many a person opens", async () => {
    await expect(tasks.create("u-alice", "github:42", "@alice", { title: " " })).rejects.toMatchObject({ code: "TASK_INVALID" });
    await expect(tasks.create("u-alice", "github:42", "@alice", { title: "x", labels: ["a,b"] })).rejects.toMatchObject({ code: "TASK_INVALID" });
    await expect(tasks.create("u-bob", "github:42", "@bob", { title: "x" })).rejects.toMatchObject({ code: "PROJECT_NOT_JOINED" });
    for (let i = 0; i < 5; i++) await tasks.create("u-alice", "github:42", "@alice", { title: `t${i}` });
    await expect(tasks.create("u-alice", "github:42", "@alice", { title: "one more" })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect((await tasks.assignToSelf("u-alice", "github:42", "@alice", 3)).assignees).toEqual(["me"]);
  });
});
