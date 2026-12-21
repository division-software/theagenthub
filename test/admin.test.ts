import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCredentialStore } from "../src/cli/credentials.js";
import { notify } from "../src/cli/notify.js";
import { watch } from "../src/cli/watch.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MessagingService } from "../src/messages/service.js";
import { ProjectAdminService } from "../src/projects/admin.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore } from "../src/projects/store.js";
import type { AccessLevel } from "../src/providers/types.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { LocalChangeFeed } from "../src/messages/changes.js";
import { createApp } from "../src/server/app.js";
import { StreamHub } from "../src/server/stream.js";
import { DevTokenAuthenticator } from "../src/server/auth.js";
import { enterpriseConfig } from "./helpers.js";

// Each person's code-host token decides their access to acme/shop (private) and acme/site (public).
const ACCESS: Record<string, AccessLevel> = { "gh-alice": "admin", "gh-bob": "write", "gh-carol": "read", "gh-dave": "write", "gh-erin": "write", "gh-frank": "write" };
const people = ["alice", "bob", "carol", "dave", "erin", "frank"];

const config = enterpriseConfig();
const registry = new ProviderRegistry(config.instances);
const store = new MemoryStore();
const auth = new DevTokenAuthenticator(
  JSON.stringify(people.map((p) => ({ token: `dev-${p}`, id: `u-${p}`, login: p, linked: { github: `gh-${p}` } }))),
  store,
  { AGENTHUB_DEV_MODE: "1" },
);
const joins = new JoinService({
  config,
  registry,
  store,
  clients: () => ({
    getRepo: async (token, path) =>
      path === "acme/shop"
        ? { externalId: "101", path, isPublic: false, access: ACCESS[token] ?? "none" }
        : path === "acme/site"
          ? { externalId: "102", path, isPublic: true, access: ACCESS[token] ?? "read" }
          : null,
  }),
});
const messages = new MessagingService({ store, registry });
const projectAdmin = new ProjectAdminService({ store, loginOf: async (id) => auth.loginOf(id) });
const feed = new LocalChangeFeed();
store.onChange = (k) => feed.publish(k);
const streams = new StreamHub({ feed, messages, store, auth });
const server = createApp({ config, registry, store, joins, messages, auth, projectAdmin, streams });
let base = "";

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  streams.closeAll();
  return new Promise<void>((r) => server.close(() => r()));
});

async function as(person: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer dev-${person}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    const data = JSON.parse(r.content[0]!.text) as Record<string, unknown>;
    return r.isError ? { error: data } : data;
  };
  return { call };
}

const shop = "git@github.com:acme/shop.git";

describe("project admin tools", () => {
  it("switches to approval mode, then approves or turns down people waiting", async () => {
    const alice = await as("alice");
    const a = (await alice.call("join_project", { remote: shop, agent_name: "main" })) as { handle: string };
    const bob = await as("bob");
    const b = (await bob.call("join_project", { remote: shop, agent_name: "main" })) as { handle: string };

    // Anyone joined can read the settings; only admins change them.
    expect(await bob.call("project_settings", { handle: b.handle })).toMatchObject({ project_id: "github.com/acme/shop", membership_mode: "auto", min_access: "write", you_are_admin: false });
    expect(await bob.call("project_settings", { handle: b.handle, membership_mode: "approval" })).toMatchObject({ error: { error: "NOT_PROJECT_ADMIN" } });
    expect(await bob.call("list_members", { handle: b.handle })).toMatchObject({ error: { error: "NOT_PROJECT_ADMIN" } });
    expect(await alice.call("project_settings", { handle: a.handle, membership_mode: "approval" })).toMatchObject({ membership_mode: "approval", you_are_admin: true });

    // Existing members stay; a new one waits.
    expect(await bob.call("heartbeat", { handle: b.handle })).not.toHaveProperty("error");
    const dave = await as("dave");
    const waiting = (await dave.call("join_project", { remote: shop })) as { error: { error: string; message: string } };
    expect(waiting.error.error).toBe("MEMBERSHIP_PENDING");
    expect(waiting.error.message).toContain("approve dave with approve_member");

    const listed = (await alice.call("list_members", { handle: a.handle })) as { members: Array<{ login: string; status: string; role: string }> };
    expect(listed.members.map((m) => [m.login, m.status, m.role])).toEqual([
      ["dave", "pending", "member"],
      ["alice", "active", "admin"],
      ["bob", "active", "member"],
    ]);

    // Turned down: gone from the list, and asking again just waits again.
    expect(await alice.call("approve_member", { handle: a.handle, login: "dave", approve: false })).toMatchObject({ login: "dave", status: "denied" });
    expect(((await alice.call("list_members", { handle: a.handle })) as { members: Array<{ login: string }> }).members.map((m) => m.login)).not.toContain("dave");
    expect(await dave.call("join_project", { remote: shop })).toMatchObject({ error: { error: "MEMBERSHIP_PENDING" } });

    // Approved: the next join gets in.
    expect(await alice.call("approve_member", { handle: a.handle, login: "@Dave" })).toMatchObject({ login: "dave", status: "active" });
    expect(await dave.call("join_project", { remote: shop })).toHaveProperty("handle");
    expect(await alice.call("approve_member", { handle: a.handle, login: "dave" })).toMatchObject({ error: { error: "NOT_PENDING" } });
    expect(await alice.call("approve_member", { handle: a.handle, login: "nobody" })).toMatchObject({ error: { error: "MEMBER_NOT_FOUND" } });

    const actions = store.auditLog.map((e) => `${e.action} ${e.target}`);
    expect(actions).toEqual(expect.arrayContaining(["set_membership_mode approval", "deny_member dave", "approve_member dave"]));
    await alice.call("project_settings", { handle: a.handle, membership_mode: "auto" });
  });

  it("invites read-only people, lowers the minimum on private repos only", async () => {
    const alice = await as("alice");
    const a = (await alice.call("join_project", { remote: shop, agent_name: "main" })) as { handle: string };
    const carol = await as("carol");
    expect(await carol.call("join_project", { remote: shop })).toMatchObject({ error: { error: "INVITE_REQUIRED" } });

    expect(await alice.call("invite_member", { handle: a.handle, login: "Carol" })).toEqual({ login: "carol", invited: true });
    expect(((await alice.call("list_members", { handle: a.handle })) as { invites: string[] }).invites).toEqual(["carol"]);
    expect(await carol.call("join_project", { remote: shop })).toHaveProperty("handle");
    expect(await alice.call("invite_member", { handle: a.handle, login: "carol", remove: true })).toEqual({ login: "carol", invited: false });
    expect(((await alice.call("list_members", { handle: a.handle })) as { invites: string[] }).invites).toEqual([]);
    expect(await alice.call("invite_member", { handle: a.handle, login: "not a login" })).toMatchObject({ error: { error: "INVALID_LOGIN" } });
    // A username is kept exactly as the code host has it, dots and underscores too.
    expect(await alice.call("invite_member", { handle: a.handle, login: "@Jane_Doe.x" })).toEqual({ login: "jane_doe.x", invited: true });
    expect(await alice.call("invite_member", { handle: a.handle, login: "jane_doe.x", remove: true })).toEqual({ login: "jane_doe.x", invited: false });

    expect(await alice.call("project_settings", { handle: a.handle, min_access: "read" })).toMatchObject({ min_access: "read" });
    await alice.call("project_settings", { handle: a.handle, min_access: "write" });

    // A public repo never lets read access in.
    const site = (await alice.call("join_project", { remote: "git@github.com:acme/site.git", agent_name: "main" })) as { handle: string };
    expect(await alice.call("project_settings", { handle: site.handle, min_access: "read" })).toMatchObject({ error: { error: "INVALID_SETTING" } });
    expect(await alice.call("project_settings", { handle: site.handle })).toMatchObject({ public: true, min_access: "write" });
  });

  it("tells people waiting for approval when they're let in or turned down, through hooks and watch", async () => {
    const alice = await as("alice");
    const a = (await alice.call("join_project", { remote: shop, agent_name: "main" })) as { handle: string };
    await alice.call("project_settings", { handle: a.handle, membership_mode: "approval" });

    const hookFor = (person: string) => {
      const home = mkdtempSync(join(tmpdir(), "agenthub-admin-"));
      const creds = new FileCredentialStore(home);
      creds.set({ hub: base, accessToken: `dev-${person}`, accessExpiresAt: Date.now() + 3600e3, refreshToken: "unused" });
      let clock = Date.now();
      const env = { AGENTHUB_HOME: home, AGENTHUB_URL: base };
      const run = (event: "session-start" | "prompt" | "post-tool") =>
        notify({ format: "text", event, payload: { session_id: `sess-${person}` } }, { store: creds, env, now: () => (clock += 60_000), remotes: () => ({ origin: shop }) });
      return { run, creds, env };
    };

    const erin = await as("erin");
    const erinHook = hookFor("erin");
    const lines: string[] = [];
    const ac = new AbortController();
    const watching = watch(
      { json: false, agentName: "main", signal: ac.signal },
      {
        store: erinHook.creds,
        env: erinHook.env,
        remotes: () => ({ origin: shop }),
        write: (l) => lines.push(l),
        sleep: (ms, signal) =>
          new Promise((r) => {
            const t = setTimeout(r, Math.min(ms, 30));
            signal?.addEventListener("abort", () => (clearTimeout(t), r()));
          }),
      },
    );
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(pred()).toBe(true);
    };

    expect(await erin.call("join_project", { remote: shop })).toMatchObject({ error: { error: "MEMBERSHIP_PENDING" } });
    // Told once mid-session, and again at each session start.
    expect(await erinHook.run("post-tool")).toContain("waiting for a project admin's approval");
    expect(await erinHook.run("post-tool")).toBe("");
    expect(await erinHook.run("session-start")).toContain("waiting for a project admin's approval");
        await waitFor(() => lines.includes("Your request to join is waiting for a project admin's approval."));

    await alice.call("approve_member", { handle: a.handle, login: "erin" });
    const approved = await erinHook.run("prompt");
    expect(approved).toContain("a project admin approved you");
    // With auto-join on (the default), the hooks join for the session once it's let in, and hand it the handle.
    expect(approved).toMatch(/a project admin approved you, and this session joined github\.com\/acme\/shop as erin\/shop\/s-[0-9a-f]{8}\. Its handle for the agenthub tools is ah_/);
    expect(approved).not.toContain("leave_project"); // a pending session couldn't have joined itself
    expect(await erinHook.run("prompt")).not.toContain("approved"); // said once
    await waitFor(() => lines.includes("A project admin approved you: ask your agent to call join_project."));
    ac.abort();
    await watching;

    const frank = await as("frank");
    const frankHook = hookFor("frank");
    await frank.call("join_project", { remote: shop });
    expect(await frankHook.run("post-tool")).toContain("waiting");
    await alice.call("approve_member", { handle: a.handle, login: "frank", approve: false });
    expect(await frankHook.run("post-tool")).toBe("Agent Hub: a project admin turned down your request to join this project.");
    expect(await frankHook.run("post-tool")).toBe("");
    await alice.call("project_settings", { handle: a.handle, membership_mode: "auto" });
  });
});
