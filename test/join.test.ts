import { describe, expect, it } from "vitest";
import { heartbeat, leaveProject } from "../src/projects/handles.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore } from "../src/projects/store.js";
import type { CodeHostClient } from "../src/providers/clients.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import type { RepoInfo } from "../src/providers/types.js";
import { enterpriseConfig } from "./helpers.js";

const alice = { id: "u-alice", login: "alice" };
/** The clock `setup` starts at. */
const T0 = new Date("2026-11-11T12:00:00Z");

function setup(repos: Record<string, RepoInfo>, opts: { allowlist?: string[]; now?: Date; usernamesOn?: (userId: string, instanceId: string) => Promise<string[] | undefined> } = {}) {
  const config = { ...enterpriseConfig(), ...(opts.allowlist ? { allowlist: opts.allowlist } : {}) };
  const registry = new ProviderRegistry(config.instances);
  const store = new MemoryStore();
  store.addLinkedAccount({ userId: alice.id, instanceId: "github", providerUserId: "1", accessToken: "gh-token" });
  store.addLinkedAccount({ userId: alice.id, instanceId: "acme-gitlab", providerUserId: "2", accessToken: "gl-token" });
  const calls: string[] = [];
  const client: CodeHostClient = {
    async getRepo(token, path) {
      calls.push(`${token}:${path}`);
      return repos[path] ?? null;
    },
  };
  let now = opts.now ?? new Date("2026-11-11T12:00:00Z");
  const joins = new JoinService({ config, registry, store, clients: () => client, now: () => now, ...(opts.usernamesOn ? { usernamesOn: opts.usernamesOn } : {}) });
  return { joins, store, calls, setNow: (d: Date) => (now = d) };
}

const shop: RepoInfo = { externalId: "101", path: "acme/shop", isPublic: false, access: "write" };

describe("join_project", () => {
  it("joins with a raw remote and returns a handle", async () => {
    const { joins } = setup({ "acme/shop": shop });
    const r = await joins.join(alice, { remote: "git@github.com:acme/shop.git", agentName: "reviewer" });
    expect(r.projectId).toBe("github.com/acme/shop");
    expect(r.agentId).toBe("alice/shop/reviewer");
    expect(r.handle).toMatch(/^ah_/);
    expect(r.leaseExpiresAt.toISOString()).toBe("2026-11-11T12:30:00.000Z");
  });

  it("uses the user's token for the instance the remote maps to", async () => {
    const { joins, calls } = setup({ "platform/api": { ...shop, externalId: "7", path: "platform/api" } });
    await joins.join(alice, { remote: "ssh://git@ssh.git.acme.internal:2222/platform/api.git" });
    expect(calls).toEqual(["gl-token:platform/api"]);
  });

  it("asks to link a provider that isn't linked", async () => {
    const { joins } = setup({});
    await expect(joins.join(alice, { remote: "git@github.acme.com:team/api.git" })).rejects.toMatchObject({
      code: "PROVIDER_NOT_LINKED",
      details: { link_url: "https://hub.example.com/settings/linked-accounts/acme-ghes" },
    });
  });

  it("points at the GitHub App's install page when a GitHub repo is invisible", async () => {
    const { joins } = setup({});
    await expect(joins.join(alice, { remote: "git@github.com:acme/secret.git" })).rejects.toMatchObject({
      code: "NO_REPO_ACCESS",
      message: expect.stringContaining("install the hub's GitHub App on it"),
    });
    const config = enterpriseConfig();
    const gh = config.instances.find((i) => i.id === "github")!;
    gh.appInstallUrl = "https://github.com/apps/hub/installations/new";
    const store = new MemoryStore();
    store.addLinkedAccount({ userId: alice.id, instanceId: "github", providerUserId: "1", accessToken: "gh-token" });
    const withApp = new JoinService({ config, registry: new ProviderRegistry(config.instances), store, clients: () => ({ getRepo: async () => null }), now: () => new Date() });
    await expect(withApp.join(alice, { remote: "git@github.com:acme/secret.git" })).rejects.toMatchObject({
      code: "NO_REPO_ACCESS",
      details: { install_url: "https://github.com/apps/hub/installations/new" },
    });
  });

  it("lets a worker's own token join only its project, as its agent", async () => {
    const { joins, store } = setup({ "acme/shop": shop, "acme/other": { ...shop, externalId: "202", path: "acme/other" } });
    const worker = { ...alice, worker: { workerId: "wk_1", projectKey: "github:101", agentName: "w-1a2b3c4d" } };
    await expect(joins.join(worker, { remote: "git@github.com:acme/other.git", agentName: "w-1a2b3c4d" })).rejects.toMatchObject({ code: "PROJECT_NOT_ALLOWED" });
    expect(await store.getProjectByKey("github:202")).toBeUndefined(); // nothing made for a project it can't join
    const r = await joins.join(worker, { remote: "git@github.com:acme/shop.git", agentName: "reviewer" });
    expect(r.agentId).toBe("alice/shop/w-1a2b3c4d");
    expect(r.warnings).toContain("this worker joins as w-1a2b3c4d, the name its launcher gave it");
  });

  it("refuses unknown hosts and non-allowlisted projects", async () => {
    const { joins } = setup({ "acme/shop": shop }, { allowlist: ["github.com/other/*"] });
    await expect(joins.join(alice, { remote: "git@nowhere.example:a/b.git" })).rejects.toMatchObject({ code: "UNKNOWN_CODE_HOST" });
    await expect(joins.join(alice, { remote: "git@github.com:acme/shop.git" })).rejects.toMatchObject({ code: "PROJECT_NOT_ALLOWED" });
  });

  it("refuses read-only users and public-repo visitors without an invite", async () => {
    const { joins, store } = setup({
      "acme/shop": { ...shop, access: "read" },
      "oss/lib": { externalId: "202", path: "oss/lib", isPublic: true, access: "read" },
    });
    await expect(joins.join(alice, { remote: "github.com/acme/shop" })).rejects.toMatchObject({ code: "INVITE_REQUIRED" });
    await expect(joins.join(alice, { remote: "github.com/oss/lib" })).rejects.toMatchObject({ code: "INVITE_REQUIRED" });
    store.addInvite("github:101", "alice");
    await expect(joins.join(alice, { remote: "github.com/acme/shop" })).resolves.toMatchObject({ role: "member" });
  });

  it("checks an invite against the person's login on the project's own code host, not their hub login", async () => {
    // alice got the hub login "alice" first, through another host; on this project's host she is "mallory".
    const usernames: Record<string, string[]> = { "github": ["mallory"], "acme-gitlab": ["alice"] };
    const { joins, store } = setup({ "acme/shop": { ...shop, access: "read" }, "platform/api": { externalId: "7", path: "platform/api", isPublic: false, access: "read" } }, { usernamesOn: async (_u, instance) => usernames[instance] });
    store.addInvite("github:101", "alice");
    store.addInvite("acme-gitlab:7", "alice");
    await expect(joins.join(alice, { remote: "github.com/acme/shop" })).rejects.toMatchObject({ code: "INVITE_REQUIRED" });
    // The right account on the right host is invited.
    await expect(joins.join(alice, { remote: "ssh://git@ssh.git.acme.internal:2222/platform/api.git" })).resolves.toMatchObject({ role: "member" });
    // A login that is only a spelling of the invited one counts: GitLab names may hold "." and "_".
    usernames.github = ["Alice"];
    await expect(joins.join(alice, { remote: "github.com/acme/shop" })).resolves.toMatchObject({ role: "member" });
  });

  it("treats someone with no account on the project's host as not invited", async () => {
    const { joins, store } = setup({ "acme/shop": { ...shop, access: "read" } }, { usernamesOn: async () => [] });
    store.addInvite("github:101", "alice");
    await expect(joins.join(alice, { remote: "github.com/acme/shop" })).rejects.toMatchObject({ code: "INVITE_REQUIRED" });
  });

  it("joins a fork's parent and checks access on the parent", async () => {
    const fork: RepoInfo = { externalId: "301", path: "alice/shop", isPublic: false, access: "admin", parentPath: "acme/shop" };
    const { joins } = setup({ "alice/shop": fork, "acme/shop": shop });
    const r = await joins.join(alice, { remote: "git@github.com:alice/shop.git" });
    expect(r.projectId).toBe("github.com/acme/shop");
    expect(r.role).toBe("member"); // admin on the fork, only write on the parent
    expect(r.warnings[0]).toMatch(/fork/);
  });

  it("refuses a fork owner who can't write to the parent", async () => {
    const fork: RepoInfo = { externalId: "301", path: "alice/lib", isPublic: true, access: "admin", parentPath: "oss/lib" };
    const { joins } = setup({ "alice/lib": fork, "oss/lib": { externalId: "202", path: "oss/lib", isPublic: true, access: "read" } });
    await expect(joins.join(alice, { remote: "git@github.com:alice/lib.git" })).rejects.toMatchObject({ code: "INVITE_REQUIRED" });
  });

  it("prefers the upstream remote when given", async () => {
    const { joins, calls } = setup({ "acme/shop": shop });
    await joins.join(alice, { remote: "git@github.com:alice/shop.git", upstream: "git@github.com:acme/shop.git" });
    expect(calls).toEqual(["gh-token:acme/shop"]);
  });

  it("keys projects by repo ID so renames keep the same project", async () => {
    const { joins, store } = setup({ "acme/shop": shop, "acme/store": { ...shop, path: "acme/store" } });
    await joins.join(alice, { remote: "github.com/acme/shop" });
    await joins.join(alice, { remote: "github.com/acme/store" });
    const p = await store.getProjectByKey("github:101");
    expect(p?.projectId).toBe("github.com/acme/store");
    expect(p?.aliases).toEqual(["github.com/acme/shop", "github.com/acme/store"]);
  });

  it("finds the new repo, not the renamed one, when a repo takes over an old path", async () => {
    const repos: Record<string, RepoInfo> = { "acme/shop": shop };
    const { joins, store } = setup(repos);
    await joins.join(alice, { remote: "github.com/acme/shop" });
    // Renamed to acme/store, which the hub hasn't noticed yet, and a new repo is made at acme/shop.
    repos["acme/shop"] = { ...shop, externalId: "102" };
    await joins.join(alice, { remote: "github.com/acme/shop" });
    expect((await store.getProjectByAlias("github.com/acme/shop"))?.key).toBe("github:102");
    repos["acme/store"] = { ...shop, path: "acme/store" };
    await joins.join(alice, { remote: "github.com/acme/store" });
    expect((await store.getProjectByAlias("github.com/acme/store"))?.key).toBe("github:101");
    expect((await store.getProjectByAlias("github.com/acme/shop"))?.key).toBe("github:102");
  });

  it("warns when the local project and the joined one differ", async () => {
    const { joins } = setup({ "acme/shop": shop });
    const r = await joins.join(alice, { remote: "github.com/acme/shop", localProjectHint: "github.com/acme/billing" });
    expect(r.warnings).toContain("your working directory resolves to github.com/acme/billing, but you joined github.com/acme/shop");
  });

  it("lets a second join with the same name take over", async () => {
    const { joins, store } = setup({ "acme/shop": shop });
    const first = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    const second = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    expect(second.replacedPrevious).toBe(true);
    await expect(heartbeat(store, alice, first.handle)).rejects.toMatchObject({ code: "HANDLE_REPLACED" });
  });

  it("returns the same agent and handle when a session joins again with its live handle", async () => {
    const { joins, store } = setup({ "acme/shop": shop });
    const first = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main", card: { task: "a" } });
    const again = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main", handle: first.handle, card: { branch: "b" } });
    expect(again.handle).toBe(first.handle);
    expect(again.agentId).toBe(first.agentId);
    expect(again.replacedPrevious).toBe(false);
    expect(again.rejoined).toBe(true);
    expect(first.rejoined).toBe(false);
    await expect(heartbeat(store, alice, first.handle, T0)).resolves.toMatchObject({ name: "main", card: { task: "a", branch: "b" } });
    // With the handle and no name, it stays the agent it is rather than becoming a new session.
    const unnamed = await joins.join(alice, { remote: "github.com/acme/shop", handle: first.handle });
    expect(unnamed).toMatchObject({ handle: first.handle, agentId: "alice/shop/main" });
  });

  it("renames a session's agent when it passes its handle with a new name, keeping its inbox place", async () => {
    const { joins, store } = setup({ "acme/shop": shop });
    const first = await joins.join(alice, { remote: "github.com/acme/shop", card: { task: "a" } });
    const old = (await store.getAgentByHandle(first.handle))!;
    expect(old.name).toMatch(/^session-/);
    await store.putAgent({ ...old, messageCursor: 7, eventCursor: 9 });

    const renamed = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "s-abc", handle: first.handle, card: { branch: "b" } });
    expect(renamed.agentId).toBe("alice/shop/s-abc");
    expect(renamed.handle).toBe(first.handle);
    expect(renamed.replacedPrevious).toBe(false);
    expect(renamed.rejoined).toBe(false);
    await expect(heartbeat(store, alice, first.handle, T0)).resolves.toMatchObject({
      name: "s-abc",
      messageCursor: 7,
      eventCursor: 9,
      card: { task: "a", branch: "b" },
    });
    expect(await store.getAgent(alice.id, "github:101", old.name)).toBeUndefined();
  });

  it("renames onto a name another session holds, taking that name over", async () => {
    const { joins, store } = setup({ "acme/shop": shop });
    const hooks = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    const session = await joins.join(alice, { remote: "github.com/acme/shop" });
    const r = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main", handle: session.handle });
    expect(r).toMatchObject({ handle: session.handle, agentId: "alice/shop/main", replacedPrevious: true });
    await expect(heartbeat(store, alice, hooks.handle, T0)).rejects.toMatchObject({ code: "HANDLE_REPLACED" });
    await expect(heartbeat(store, alice, session.handle, T0)).resolves.toMatchObject({ name: "main" });
  });

  it("ignores a handle that isn't the caller's live agent on this project", async () => {
    const shop2: RepoInfo = { ...shop, externalId: "202", path: "acme/other" };
    const { joins, store, setNow } = setup({ "acme/shop": shop, "acme/other": shop2 });
    const bob = { id: "u-bob", login: "bob" };
    store.addLinkedAccount({ userId: bob.id, instanceId: "github", providerUserId: "3", accessToken: "t" });

    const bobs = await joins.join(bob, { remote: "github.com/acme/shop", agentName: "reviewer" });
    const revoked = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "gone" });
    await store.retireHandle(revoked.handle, "revoked"); // retired, though its agent is still there
    const elsewhere = await joins.join(alice, { remote: "github.com/acme/other", agentName: "main" });
    for (const [handle, owner, name] of [
      [bobs.handle, bob, "reviewer"],
      [revoked.handle, alice, "gone"],
      [elsewhere.handle, alice, "main"],
    ] as const) {
      const r = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "mine", handle });
      expect(r.handle).not.toBe(handle);
      expect(r.agentId).toBe("alice/shop/mine");
      expect((await store.getAgentByHandle(handle))?.name).toBe(name);
      expect((await store.getAgentByHandle(handle))?.userId).toBe(owner.id);
    }
    expect((await store.getAgentByHandle(elsewhere.handle))?.projectKey).toBe("github:202");

    // Past its lease and retired: still not the caller's to keep.
    const left = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "left" });
    await store.retireHandle(left.handle, "left");
    setNow(new Date("2026-11-11T13:00:00Z"));
    const r = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "again", handle: left.handle });
    expect(r.handle).not.toBe(left.handle);
  });

  it("keeps a session's agent whose lease lapsed, as long as it hasn't left or been replaced", async () => {
    const { joins, store, setNow } = setup({ "acme/shop": shop });
    const stale = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "stale", card: { task: "a" } });
    const later = new Date("2026-11-11T13:00:00Z"); // past the lease
    setNow(later);

    // Same name: the same agent, with a fresh lease.
    const same = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "stale", handle: stale.handle });
    expect(same).toMatchObject({ handle: stale.handle, agentId: "alice/shop/stale", rejoined: true, replacedPrevious: false });
    expect(same.leaseExpiresAt.getTime()).toBe(later.getTime() + 30 * 60_000);
    await expect(heartbeat(store, alice, stale.handle, later)).resolves.toMatchObject({ name: "stale", card: { task: "a" } });

    // A new name: the same agent, renamed.
    setNow(new Date("2026-11-11T14:00:00Z"));
    const renamed = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "fresh", handle: stale.handle });
    expect(renamed).toMatchObject({ handle: stale.handle, agentId: "alice/shop/fresh", rejoined: false });
    expect(await store.getAgent(alice.id, "github:101", "stale")).toBeUndefined();

    // Announced offline in the meantime: coming back is announced again, so it isn't a silent rejoin.
    const agent = (await store.getAgentByHandle(stale.handle))!;
    await store.putAgent({ ...agent, offlineNotified: true });
    setNow(new Date("2026-11-11T15:00:00Z"));
    const back = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "fresh", handle: stale.handle });
    expect(back).toMatchObject({ handle: stale.handle, rejoined: false });
  });

  it("doesn't let a worker's token pull another of its person's agents into the worker", async () => {
    const { joins, store } = setup({ "acme/shop": shop });
    const main = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    const worker = { ...alice, worker: { workerId: "wk_1", projectKey: "github:101", agentName: "w-1a2b3c4d" } };
    const r = await joins.join(worker, { remote: "github.com/acme/shop", handle: main.handle });
    expect(r.handle).not.toBe(main.handle);
    expect(r.agentId).toBe("alice/shop/w-1a2b3c4d");
    await expect(heartbeat(store, alice, main.handle, T0)).resolves.toMatchObject({ name: "main" });
    const again = await joins.join(worker, { remote: "github.com/acme/shop", handle: r.handle });
    expect(again.handle).toBe(r.handle);
  });

  it("still lets a new session take over a name without the old handle", async () => {
    const { joins, store } = setup({ "acme/shop": shop });
    const first = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    const second = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    expect(second.handle).not.toBe(first.handle);
    expect(second.replacedPrevious).toBe(true);
    expect(await store.handleRetiredReason(first.handle)).toBe("replaced");
  });

  it("holds membership for approval when the project requires it", async () => {
    const { joins, store } = setup({ "acme/shop": shop });
    await joins.join(alice, { remote: "github.com/acme/shop" });
    const p = (await store.getProjectByKey("github:101"))!;
    await store.upsertProject({ ...p, membershipMode: "approval" });
    const bob = { id: "u-bob", login: "bob" };
    store.addLinkedAccount({ userId: bob.id, instanceId: "github", providerUserId: "3", accessToken: "t" });
    await expect(joins.join(bob, { remote: "github.com/acme/shop" })).rejects.toMatchObject({ code: "MEMBERSHIP_PENDING" });
    expect((await store.getMembership(bob.id, "github:101"))?.status).toBe("pending");
  });

  it("rejects bad agent names", async () => {
    const { joins } = setup({ "acme/shop": shop });
    await expect(joins.join(alice, { remote: "github.com/acme/shop", agentName: "../x" })).rejects.toMatchObject({
      code: "INVALID_AGENT_NAME",
    });
  });
});

describe("handles", () => {
  it("renews, expires, belongs to its user, and can leave", async () => {
    const t0 = new Date("2026-11-11T12:00:00Z");
    const { joins, store } = setup({ "acme/shop": shop }, { now: t0 });
    const r = await joins.join(alice, { remote: "github.com/acme/shop" });

    const renewed = await heartbeat(store, alice, r.handle, new Date("2026-11-11T12:10:00Z"));
    expect(renewed.leaseExpiresAt.toISOString()).toBe("2026-11-11T12:40:00.000Z");

    await expect(heartbeat(store, { id: "u-mallory", login: "mallory" }, r.handle, t0)).rejects.toMatchObject({ code: "HANDLE_NOT_YOURS" });
    await expect(heartbeat(store, alice, r.handle, new Date("2026-11-11T13:00:00Z"))).rejects.toMatchObject({ code: "HANDLE_EXPIRED" });

    const r2 = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "other" });
    await leaveProject(store, alice, r2.handle, t0);
    await expect(heartbeat(store, alice, r2.handle, t0)).rejects.toMatchObject({ code: "HANDLE_UNKNOWN" });
  });
});
