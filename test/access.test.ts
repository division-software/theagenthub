import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CodeHostAuthError, codeHostAuth, type CodeHostAuth } from "../src/auth/codehost.js";
import { migrate } from "../src/db/migrate.js";
import { PgStore } from "../src/db/pg-store.js";
import { Sealer } from "../src/db/seal.js";
import { MessagingService } from "../src/messages/service.js";
import type { HubConfig } from "../src/providers/config.js";
import { AccessChecker } from "../src/projects/access.js";
import { ProjectAdminService } from "../src/projects/admin.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore, type Store, type User } from "../src/projects/store.js";
import { CodeHostError, type CodeHostClient } from "../src/providers/clients.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { CodeHostTokens } from "../src/providers/tokens.js";
import type { RepoInfo } from "../src/providers/types.js";
import { enterpriseConfig } from "./helpers.js";

type MakeStore = () => Promise<Store & { createUser?(login: string, now: Date): Promise<{ id: string; login: string }> }>;

function suite(name: string, makeStore: MakeStore) {
  describe(`access: ${name}`, () => {
    let store: Awaited<ReturnType<MakeStore>>;
    let clock: Date;
    let repo: Record<string, RepoInfo | "error" | "401">;
    let config: HubConfig;
    let seenTokens: string[];
    /** Runs while the code host is being asked about a repo. */
    let onLookup: (() => Promise<void>) | undefined;
    let refreshes: number;
    let refreshResult: () => Promise<{ accessToken: string; refreshToken?: string; expiresAt?: Date }>;
    let joins: JoinService;
    let msgs: MessagingService;
    let checker: AccessChecker;
    let alice: User;
    let bob: User;
    /** What the fake auth store says bob is called on the project's host; undefined: it can't tell, so the hub login counts. */
    let accountNames: string[] | undefined;
    const at = (min: number) => (clock = new Date(clock.getTime() + min * 60e3));
    const shop = (access: RepoInfo["access"], extra: Partial<RepoInfo> = {}): RepoInfo => ({ externalId: "101", path: "acme/shop", isPublic: false, access, ...extra });

    beforeEach(async () => {
      store = await makeStore();
      clock = new Date("2026-11-11T12:00:00Z");
      seenTokens = [];
      onLookup = undefined;
      refreshes = 0;
      config = enterpriseConfig();
      const registry = new ProviderRegistry(config.instances);
      const mk = async (login: string, expiresAt?: Date): Promise<User> => {
        const u = store.createUser ? await store.createUser(login, clock) : { id: `u-${login}`, login };
        await store.putLinkedAccount({ userId: u.id, instanceId: "github", providerUserId: login, accessToken: `tok-${login}`, refreshToken: `ref-${login}`, expiresAt });
        return { id: u.id, login: u.login };
      };
      alice = await mk("alice", new Date(clock.getTime() + 8 * 3600e3));
      bob = await mk("bob", new Date(clock.getTime() + 8 * 3600e3));
      repo = { alice: shop("admin"), bob: shop("write") };
      const who = (token: string) => token.split("-")[1]!;
      const client: CodeHostClient = {
        async getRepo(token) {
          seenTokens.push(token);
          await onLookup?.();
          const r = repo[who(token)];
          if (r === "error") throw new CodeHostError("github", 502, "bad gateway");
          if (r === "401") throw new CodeHostError("github", 401, "revoked");
          return r ?? null;
        },
        async getRepoById(token) {
          return this.getRepo(token, "");
        },
      };
      refreshResult = async () => ({ accessToken: `new-alice-${refreshes}`, expiresAt: new Date(clock.getTime() + 8 * 3600e3) });
      const codeHost: CodeHostAuth = {
        exchange: async () => ({ accessToken: "x" }),
        identify: async () => ({ providerUserId: "x", username: "x" }),
        refresh: async () => {
          refreshes++;
          await new Promise((r) => setTimeout(r, 10));
          return refreshResult();
        },
      };
      const now = () => clock;
      const tokens = new CodeHostTokens({ store, registry, codeHost, now });
      accountNames = undefined;
      const usernamesOn = async () => accountNames;
      joins = new JoinService({ config, registry, store, tokens, clients: () => client, now, usernamesOn });
      msgs = new MessagingService({ store, registry, now });
      checker = new AccessChecker({ config, registry, store, tokens, clients: () => client, now, usernamesOn, loginOf: async (id) => (id === alice.id ? "alice" : id === bob.id ? "bob" : undefined) });
    });

    const join = async (u: User, name = "main") => {
      const r = await joins.join(u, { remote: "github.com/acme/shop", agentName: name });
      await msgs.onJoined(r.handle, r.replacedPrevious);
      return r.handle;
    };

    it("refreshes an expiring code-host token once and keeps the refresh token", async () => {
      await store.putLinkedAccount({ userId: alice.id, instanceId: "github", providerUserId: "alice", accessToken: "old-alice", refreshToken: "ref-alice", expiresAt: new Date(clock.getTime() + 60e3) });
      await Promise.all([join(alice, "one"), join(alice, "two")]);
      expect(refreshes).toBe(1);
      expect(seenTokens).toEqual(["new-alice-1", "new-alice-1"]);
      const stored = await store.getLinkedAccount(alice.id, "github");
      expect(stored).toMatchObject({ accessToken: "new-alice-1", refreshToken: "ref-alice" });
    });

    it("asks to link again when the code host refuses the refresh, unless another instance already refreshed", async () => {
      await store.putLinkedAccount({ userId: alice.id, instanceId: "github", providerUserId: "alice", accessToken: "old-alice", refreshToken: "ref-alice", expiresAt: clock });
      refreshResult = async () => {
        throw new CodeHostAuthError("bad_refresh_token", "refused");
      };
      await expect(join(alice)).rejects.toMatchObject({ code: "PROVIDER_NOT_LINKED", details: { link_url: expect.stringContaining("/settings/linked-accounts/github") } });

      refreshResult = async () => {
        // The other instance won the race and stored its result first.
        await store.putLinkedAccount({ userId: alice.id, instanceId: "github", providerUserId: "alice", accessToken: "won-alice", refreshToken: "ref2-alice", expiresAt: new Date(clock.getTime() + 3600e3) });
        throw new CodeHostAuthError("already used", "refused");
      };
      await join(alice);
      expect(seenTokens.at(-1)).toBe("won-alice");
    });

    it("never brings back an agent whose access was revoked while one of its calls was running", async () => {
      const b = await join(bob, "reviewer");
      const revoke = async () => {
        repo.bob = null as never;
        expect(await checker.check((await store.getMembership(bob.id, "github:101"))!)).toBe("revoked");
      };
      // A call that has read the agent, and writes after the revocation.
      const running = await msgs.agent(bob, b);
      await revoke();
      await msgs.inbox(running);
      await msgs.setPresence(running, "idle");
      await expect(msgs.updateCard(running, { task: "still here" })).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      expect(await store.getAgentByHandle(b)).toBeUndefined();

      // The same with the revocation in the middle of a hook's call.
      repo.bob = shop("write");
      const again = await join(bob, "reviewer");
      const getAgent = store.getAgent.bind(store);
      store.getAgent = async (...q) => {
        const found = await getAgent(...q);
        store.getAgent = getAgent;
        await revoke();
        return found;
      };
      await expect(msgs.agentForHook(bob, { project: "github.com/acme/shop", agentName: "reviewer" })).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      expect(await store.getAgentByHandle(again)).toBeUndefined();
    });

    it("refuses an agent whose person isn't a member any more, by handle and by name", async () => {
      const b = await join(bob, "reviewer");
      // A join that was still running when the membership was removed leaves its agent behind.
      await store.deleteMembership(bob.id, "github:101");
      await expect(msgs.agent(bob, b)).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      await expect(msgs.agentReadOnly(bob, b)).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      await expect(msgs.agentForHook(bob, { handle: b })).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      await expect(msgs.agentForHook(bob, { project: "github.com/acme/shop", agentName: "reviewer" })).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      await expect(msgs.sessionAlive(bob, { project: "github.com/acme/shop" })).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      // Access checked again by a new join: a member again.
      await expect(msgs.agent(bob, await join(bob, "reviewer"))).resolves.toMatchObject({ name: "reviewer" });
    });

    it("re-checks access every 15 minutes and removes members who lost it", async () => {
      const a = await join(alice);
      const b = await join(bob, "reviewer");
      expect(await checker.sweep()).toEqual({ kept: 0, revoked: 0, retry: 0 });

      at(16);
      repo.bob = shop("read"); // below the write minimum, and no invite
      expect(await checker.sweep()).toEqual({ kept: 1, revoked: 1, retry: 0 });
      await expect(msgs.agent(bob, b)).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      await expect(msgs.agentForHook(bob, { handle: b })).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
      expect(await store.getMembership(bob.id, "github:101")).toBeUndefined();
      const events = (await msgs.inbox(await msgs.agent(alice, a))).events.map((e) => e.summary);
      expect(events).toContain("bob/shop/reviewer left (no repo access)");
      expect((await store.getMembership(alice.id, "github:101"))?.checkedAt.getTime()).toBe(clock.getTime());

      // With an invite, read access is enough again.
      await (store as unknown as { addInvite(k: string, l: string): Promise<void> | void }).addInvite("github:101", "bob");
      await join(bob, "reviewer");
      at(16);
      expect((await checker.sweep()).revoked).toBe(0);
    });

    it("checks an invite against the member's login on the project's host, so a squatted hub login keeps nothing", async () => {
      await join(alice); // makes the project
      await (store as unknown as { addInvite(k: string, l: string): Promise<void> | void }).addInvite("github:101", "bob");
      repo.bob = shop("read");
      accountNames = ["bob"];
      await join(bob, "reviewer");
      at(16);
      expect(await checker.sweep()).toEqual({ kept: 2, revoked: 0, retry: 0 });
      // The hub login "bob" is the invited one, but this person's account on the host is someone else.
      accountNames = ["mallory"];
      at(16);
      expect((await checker.sweep()).revoked).toBe(1);
    });

    it("keeps access through code-host outages, and revokes on a rejected token", async () => {
      await join(alice);
      await join(bob);
      at(16);
      repo.alice = "error";
      repo.bob = "401";
      expect(await checker.sweep()).toEqual({ kept: 0, revoked: 1, retry: 1 });
      expect(await store.getMembership(alice.id, "github:101")).toBeDefined();
      at(4);
      expect(await checker.sweep()).toEqual({ kept: 0, revoked: 0, retry: 0 });
      at(2);
      repo.alice = shop("admin");
      expect(await checker.sweep()).toEqual({ kept: 1, revoked: 0, retry: 0 });
    });

    it("keeps a member whose token refresh failed for the hub's own reasons, and removes one whose sign-in the host refused", async () => {
      await join(alice);
      const expire = () => store.putLinkedAccount({ userId: alice.id, instanceId: "github", providerUserId: "alice", accessToken: "old-alice", refreshToken: "ref-alice", expiresAt: clock });
      const answer = (status: number, body: unknown) => {
        const host = codeHostAuth(async () => ({ status, ok: status < 400, json: async () => body }));
        refreshResult = () => host.refresh(new ProviderRegistry(enterpriseConfig().instances).get("github")!, "ref-alice", clock) as Promise<{ accessToken: string }>;
      };
      for (const [status, body] of [[429, { error: "invalid_grant" }], [200, { error: "incorrect_client_credentials" }], [401, { error: "invalid_client" }]] as const) {
        at(16);
        await expire();
        answer(status, body);
        expect(await checker.sweep()).toEqual({ kept: 0, revoked: 0, retry: 1 });
      }
      at(16);
      answer(200, { error: "bad_refresh_token" });
      expect(await checker.sweep()).toEqual({ kept: 0, revoked: 1, retry: 0 });
    });

    it("follows renames and drops repos that now belong to someone else", async () => {
      await join(alice);
      await join(bob);
      at(16);
      repo.alice = shop("admin", { path: "acme/store" });
      repo.bob = shop("write", { externalId: "999" });
      expect(await checker.sweep()).toEqual({ kept: 1, revoked: 1, retry: 0 });
      const p = await store.getProjectByKey("github:101");
      expect(p?.projectId).toBe("github.com/acme/store");
      expect(p?.aliases).toEqual(["github.com/acme/shop", "github.com/acme/store"]);
    });

    it("removes members once the operator's allowlist no longer has the repo, or a rename takes it out", async () => {
      const a = await join(alice);
      at(16);
      config.allowlist = ["github.com/acme/*"];
      expect(await checker.sweep()).toEqual({ kept: 1, revoked: 0, retry: 0 });

      at(16);
      repo.alice = shop("admin", { path: "elsewhere/shop" });
      expect(await checker.sweep()).toEqual({ kept: 0, revoked: 1, retry: 0 });
      await expect(msgs.agent(alice, a)).rejects.toMatchObject({ code: "ACCESS_REVOKED" });

      repo.alice = shop("admin");
      const again = await join(alice);
      at(16);
      config.allowlist = ["github.com/other/*"];
      expect(await checker.sweep()).toEqual({ kept: 0, revoked: 1, retry: 0 });
      await expect(msgs.agent(alice, again)).rejects.toMatchObject({ code: "ACCESS_REVOKED" });
    });

    it("keeps a settings change an admin makes while a rename is being picked up", async () => {
      const agent = (await store.getAgentByHandle(await join(alice)))!;
      at(16);
      repo.alice = shop("admin", { path: "acme/store" });
      onLookup = async () => void (await new ProjectAdminService({ store }).settings(agent, { membershipMode: "approval" }));
      expect(await checker.sweep()).toEqual({ kept: 1, revoked: 0, retry: 0 });
      expect(await store.getProjectByKey("github:101")).toMatchObject({ projectId: "github.com/acme/store", membershipMode: "approval" });
    });

    it("doesn't bring back a project the operator removed during a check", async () => {
      await join(alice);
      at(16);
      onLookup = async () => void (await store.removeProject("github:101"));
      expect(await checker.sweep()).toEqual({ kept: 0, revoked: 1, retry: 0 });
      expect(await store.getProjectByKey("github:101")).toBeUndefined();
      expect(await store.getMembership(alice.id, "github:101")).toBeUndefined();
    });
  });
}

suite("memory", async () => new MemoryStore());

const url = process.env.AGENTHUB_TEST_DATABASE_URL;
let pool: pg.Pool | undefined;
if (url) {
  suite("postgres", async () => {
    if (!pool) {
      const admin = new pg.Pool({ connectionString: url });
      await admin.query("DROP SCHEMA IF EXISTS access_e2e CASCADE; CREATE SCHEMA access_e2e;");
      await admin.end();
      pool = new pg.Pool({ connectionString: url, options: "-c search_path=access_e2e" });
      await migrate(pool);
    }
    await pool.query("TRUNCATE users, projects, agents, retired_handles, messages, events, audit_log CASCADE");
    return new PgStore(pool, new Sealer(Buffer.alloc(32, 5).toString("base64")));
  });
}
afterAll(async () => {
  await pool?.end();
});

describe("code-host token refresh requests", () => {
  const config = enterpriseConfig();
  const registry = new ProviderRegistry(config.instances);
  const now = new Date("2026-11-11T12:00:00Z");
  const capture = (status: number, body: unknown) => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const f = async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, headers: init?.headers ?? {}, body: init?.body ?? "" });
      return { status, ok: status < 400, json: async () => body };
    };
    return { calls, auth: codeHostAuth(f) };
  };

  it("sends GitHub credentials in the body and Bitbucket's as Basic auth", async () => {
    const gh = capture(200, { access_token: "a", refresh_token: "r2", expires_in: 28800 });
    const t = await gh.auth.refresh(registry.get("acme-ghes")!, "r1", now);
    expect(t).toMatchObject({ accessToken: "a", refreshToken: "r2", expiresAt: new Date(now.getTime() + 28800e3) });
    expect(gh.calls[0]!.body).toContain("grant_type=refresh_token");
    expect(gh.calls[0]!.body).toContain("refresh_token=r1");
    expect(gh.calls[0]!.body).toContain("client_secret=s1");

    const bb = capture(200, { access_token: "b" });
    await bb.auth.refresh(registry.get("acme-bitbucket")!, "r1", now);
    expect(bb.calls[0]!.headers.Authorization).toMatch(/^Basic /);
    expect(bb.calls[0]!.body).not.toContain("client_secret");
  });

  it("treats GitHub's 200-with-error as refused and 5xx as unavailable", async () => {
    await expect(capture(200, { error: "bad_refresh_token" }).auth.refresh(registry.get("acme-ghes")!, "r", now)).rejects.toMatchObject({ kind: "refused" });
    await expect(capture(503, {}).auth.refresh(registry.get("acme-ghes")!, "r", now)).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("blames the person's sign-in only when the host's OAuth error is about it", async () => {
    const kindOf = (status: number, body: unknown) => capture(status, body).auth.refresh(registry.get("acme-ghes")!, "r", now).then(() => "ok", (e: { kind: string }) => e.kind);
    expect(await kindOf(400, { error: "invalid_grant" })).toBe("refused");
    expect(await kindOf(400, { error: "something_new" })).toBe("refused"); // unknown: don't keep access on a guess
    // The hub's own credentials, or the host asking to slow down.
    expect(await kindOf(200, { error: "incorrect_client_credentials" })).toBe("unavailable");
    expect(await kindOf(401, { error: "invalid_client" })).toBe("unavailable");
    expect(await kindOf(400, { error: "unauthorized_client" })).toBe("unavailable");
    expect(await kindOf(429, { error: "invalid_grant" })).toBe("unavailable");
    // No OAuth answer at all, such as a proxy's or a firewall's page.
    expect(await kindOf(403, {})).toBe("unavailable");
    expect(await kindOf(200, {})).toBe("unavailable");
  });
});
