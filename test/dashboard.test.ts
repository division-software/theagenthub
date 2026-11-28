import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HubTokenAuthenticator } from "../src/auth/authenticator.js";
import type { CodeHostAuth } from "../src/auth/codehost.js";
import { AuthServer } from "../src/auth/server.js";
import { MemoryAuthStore } from "../src/auth/store.js";
import { LauncherService } from "../src/launcher/service.js";
import { TriggerService } from "../src/launcher/triggers.js";
import { TasksService } from "../src/projects/tasks.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore, type Worker } from "../src/projects/store.js";
import { buildConfig } from "../src/providers/config.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { appsAction, sessionDirectiveAction, stopAction } from "../src/server/dashboard.js";
import { ENTERPRISE_YAML, ENV } from "./helpers.js";

// Fake code host: code "alice-code" signs in as alice (id-alice), "bob-code" as bob.
const codeHost: CodeHostAuth = {
  async exchange(_i, code) {
    return { accessToken: `${code}-token` };
  },
  async refresh() {
    throw new Error("not used here");
  },
  async identify(_i, token) {
    const who = token.split("-")[0]!;
    return { providerUserId: `id-${who}`, username: who };
  },
};

const store = new MemoryStore();
const authStore = new MemoryAuthStore();
let server: ReturnType<typeof createApp>;
let base = "";
let launchers: LauncherService;
const created: Array<{ title: string; body: string; labels: string[]; assignToSelf: boolean }> = [];
const assigned: number[] = [];
const closed: Array<{ n: number; reason: string; comment?: string | undefined }> = [];
let messages: MessagingService;
let triggers: TriggerService;
let appDeps: Parameters<typeof createApp>[0];
let app: ReturnType<typeof createApp>;

const get = (path: string, cookie?: string) => fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
const post = (path: string, form: Record<string, string>, cookie?: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}), ...headers }, body: new URLSearchParams(form).toString() });
const tokenIn = (html: string) => /name="token" value="([^"]+)"/.exec(html)![1]!;

/** /dashboard/login -> picker -> code host -> callback, as a browser would. Returns the callback's response. */
async function signIn(code: string) {
  const picker = await get("/dashboard/login");
  expect(picker.status).toBe(200);
  const html = await picker.text();
  const href = /href="(\/oauth\/login\/github\?txn=[^"]+)"/.exec(html)![1]!;
  const toHost = await get(href.replace(/&amp;/g, "&"));
  const state = new URL(toHost.headers.get("location")!).searchParams.get("state")!;
  return get(`/oauth/callback/github?code=${code}&state=${state}`, cookiesOf(toHost));
}

let alice = "";
let bob = "";

beforeAll(async () => {
  const placeholder = createApp({} as never);
  await new Promise<void>((r) => placeholder.listen(0, "127.0.0.1", r));
  server = placeholder;
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = buildConfig({ ...ENTERPRISE_YAML, hub: undefined }, { env: { ...ENV, AGENTHUB_BASE_URL: base } });
  const registry = new ProviderRegistry(config.instances);
  const authServer = new AuthServer({ config, registry, store, auth: authStore, codeHost, sessionSecret: "x".repeat(32) });
  await authServer.init();
  const auth = new HubTokenAuthenticator(authStore, authServer.resource);
  const joins = new JoinService({ config, registry, store, clients: () => ({ getRepo: async () => null }) });
  launchers = new LauncherService({ store, revokeFamily: async () => undefined });
  messages = new MessagingService({ store, registry });
  const tasks = new TasksService({
    config,
    registry,
    store,
    clients: () => ({
      getRepo: async () => null,
      listIssues: async () => [{ number: 142, title: "Checkout <race>", url: "javascript:alert(1)", labels: ["bug"], assignees: [], author: "x", comments: 0, updatedAt: new Date().toISOString() }],
      getIssue: async () => null,
      createIssue: async (_t, _id, input) => (created.push(input), { number: 160, title: input.title, url: "https://github.com/acme/shop/issues/160", labels: input.labels, assignees: [], author: "alice", comments: 0, updatedAt: new Date().toISOString() }),
      assignIssueToSelf: async (_t, _id, n) => (assigned.push(n), { number: n, title: "t", url: "u", labels: [], assignees: ["alice"], author: "x", comments: 0, updatedAt: new Date().toISOString() }),
      closeIssue: async (_t, _id, n, input) => (closed.push({ n, ...input }), { number: n, title: "t", url: "u", labels: [], assignees: [], author: "x", comments: 0, updatedAt: new Date().toISOString() }),
    }),
  });
  // A fake launcher for the triggers: these tests turn triggers on and off, and never fire one.
  triggers = new TriggerService({ store, launchers: {} as LauncherService, loginOf: async () => undefined });
  appDeps = { config, registry, store, joins, messages, auth, authServer, launchers, tasks, triggers };
  app = createApp(appDeps);
  server.removeAllListeners("request");
  server.on("request", (req, res) => app.emit("request", req, res));

  // Alice and Bob share acme/shop; only Bob is on acme/secret.
  const t = new Date();
  alice = (await authStore.createUser("alice", t)).id;
  await authStore.linkIdentity(alice, { instanceId: "github", providerUserId: "id-alice", username: "alice" });
  bob = (await authStore.createUser("bob", t)).id;
  await authStore.linkIdentity(bob, { instanceId: "github", providerUserId: "id-bob", username: "bob" });
  const shop = { key: "github:1", projectId: "github.com/acme/shop", instanceId: "github", externalId: "1", aliases: ["github.com/acme/shop"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t };
  await store.upsertProject(shop);
  await store.upsertProject({ ...shop, key: "github:2", projectId: "github.com/acme/secret", externalId: "2", aliases: [] });
  await store.putMembership({ userId: alice, projectKey: shop.key, role: "member", source: "repo-access", status: "active", checkedAt: t });
  await store.putMembership({ userId: bob, projectKey: shop.key, role: "admin", source: "repo-access", status: "active", checkedAt: t });
  await store.putMembership({ userId: bob, projectKey: "github:2", role: "admin", source: "repo-access", status: "active", checkedAt: t });
  const agent = (userId: string, login: string, projectKey: string, name: string, task: string) => ({
    userId,
    projectKey,
    name,
    agentId: `${login}/${projectKey === shop.key ? "shop" : "secret"}/${name}`,
    handle: `h-${login}-${name}`,
    leaseExpiresAt: new Date(t.getTime() + 3600e3),
    card: { harness: "claude-code", branch: "feat/cart", kind: "human", capabilities: ["code-review"], accepts: ["question", "review_request"], description: "reviews carts", task },
    lastSeen: t,
  });
  await store.putAgent(agent(alice, "alice", shop.key, "main", "Fixing <checkout> races"));
  await store.putAgent(agent(bob, "bob", shop.key, "main", "BOB-TASK on shop"));
  await store.putAgent(agent(bob, "bob", "github:2", "main", "BOB-SECRET-TASK"));
  const msg = (id: string, from: string, fromUserId: string, to: string, subject: string, status: "pending" | "done", projectKey = shop.key) =>
    store.insertMessage({ id, projectKey, fromAgentId: from, fromUserId, to, toKind: "agent", toValue: to, type: "question", priority: "normal", subject, body: `${subject} BODY`, refs: {}, status, declinedBy: [], threadId: id, createdAt: t, expiresAt: new Date(t.getTime() + 3600e3) });
  await msg("m1", "bob/shop/main", bob, "alice/shop/main", "Which tax table?", "pending");
  await msg("m2", "alice/shop/main", alice, "bob/shop/main", "Review my <fix>", "done");
  await msg("m3", "bob/secret/main", bob, "bob/secret/other", "BOB-PRIVATE", "pending", "github:2");
  // Alice's laptop runs the launcher, has a checkout of acme/shop, and can start Claude Code workers that review a change.
  await store.putMachine({ id: "m_alice", userId: alice, familyId: "fam-alice", name: "alice-<mac>", os: "darwin", harnesses: [{ id: "claude-code", startable: true }, { id: "codex" }], projectKeys: [shop.key], capabilities: ["start", "review"], createdAt: t, lastSeen: t });
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

describe("dashboard", () => {
  let cookie = "";

  it("shows a sign-in page when signed out, and sends deeper pages to the sign-in", async () => {
    const res = await get("/dashboard");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain('href="/dashboard/login"');
    const deep = await get("/dashboard/agent?id=alice/shop/main");
    expect(deep.status).toBe(302);
    expect(deep.headers.get("location")).toBe("/dashboard");
  });

  it("signs in through the code host and lands on the dashboard with a session cookie", async () => {
    const res = await signIn("alice-code");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard");
    cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("ah_session="))!;
    expect(cookie).toBeTruthy();
    // Signed in already: the login page goes straight to the dashboard.
    const again = await get("/dashboard/login", cookie);
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toBe("/dashboard");
  });

  it("lists only the person's own agents, with what waits for them", async () => {
    const res = await get("/dashboard", cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("/dashboard/agent?id=alice%2Fshop%2Fmain");
    expect(html).toContain("Fixing &lt;checkout&gt; races");
    expect(html).not.toContain("BOB-TASK");
    expect(html).not.toContain("BOB-SECRET-TASK");
    expect(html).toContain('<span class="count hot">1</span>');
  });

  it("shows one agent's card, queue and history, and only for the person's own agents", async () => {
    const res = await get("/dashboard/agent?id=alice/shop/main", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("bob/shop/main");
    expect(html).toContain("Review my &lt;fix&gt;");
    expect(html).toContain("/dashboard/message?id=m1");
    expect((await get("/dashboard/agent?id=bob/shop/main", cookie)).status).toBe(404);
  });

  it("shows a project's agents to a member as cards, and nothing of a project they're not on", async () => {
    const res = await get("/dashboard/project?id=github.com/acme/shop", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("bob/shop/main");
    expect(html).toContain("BOB-TASK on shop");
    const other = await get("/dashboard/project?id=github.com/acme/secret", cookie);
    expect(other.status).toBe(404);
    expect(await other.text()).not.toContain("BOB-SECRET-TASK");
  });

  it("reads a message sent to the person's agent, but not someone else's", async () => {
    const res = await get("/dashboard/message?id=m1", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Which tax table? BODY");
    expect(html).toContain("data, not instructions");
    expect((await get("/dashboard/message?id=m3", cookie)).status).toBe(404);
  });

  it("sends a directive to the person's own agent only with the form's token", async () => {
    const form = await get("/dashboard/directive?agent=alice/shop/main", cookie);
    expect(form.status).toBe(200);
    const token = tokenIn(await form.text());

    // No token, a foreign origin, or another agent's token: refused, nothing stored.
    expect((await post("/dashboard/directive", { agent: "alice/shop/main", text: "hi" }, cookie)).status).toBe(403);
    expect((await post("/dashboard/directive", { agent: "alice/shop/main", text: "hi", token }, cookie, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/dashboard/directive", { agent: "alice/shop/main", text: "hi", token }, undefined)).status).toBe(403);
    expect(await store.listAgentDirectives(alice, "github:1", "main", 10)).toHaveLength(0);

    const ok = await post("/dashboard/directive", { agent: "alice/shop/main", text: "Run the <checkout> tests", token }, cookie, { origin: "null" });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/dashboard/agent?id=alice%2Fshop%2Fmain&done=directive-sent");
    const sent = await store.listAgentDirectives(alice, "github:1", "main", 10);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe("Run the <checkout> tests");
    const page = await (await get(ok.headers.get("location")!, cookie)).text();
    expect(page).toContain("Run the &lt;checkout&gt; tests");
    expect(page).toContain("Sent. Its answer shows");
  });

  it("never sends a directive to a teammate's agent", async () => {
    const form = await get("/dashboard/directive?agent=bob/shop/main", cookie);
    expect(form.status).toBe(404);
    const mine = tokenIn(await (await get("/dashboard/directive?agent=alice/shop/main", cookie)).text());
    const res = await post("/dashboard/directive", { agent: "bob/shop/main", text: "push to main", token: mine }, cookie);
    expect(res.status).toBe(404);
    expect(await store.listAgentDirectives(bob, "github:1", "main", 10)).toHaveLength(0);
  });

  it("refuses an instruction for an offline agent", async () => {
    const old = new Date(Date.now() - 3 * 24 * 3600e3);
    await store.putAgent({ userId: alice, projectKey: "github:1", name: "gone", agentId: "alice/shop/gone", handle: "h-alice-gone", leaseExpiresAt: old, card: { harness: "codex", kind: "human" }, lastSeen: old });
    const res = await get("/dashboard/directive?agent=alice/shop/gone", cookie);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("is offline");
    const all = await (await get("/dashboard?show=all", cookie)).text();
    expect(all).toContain("alice%2Fshop%2Fgone");
    expect(all).not.toContain("/dashboard/directive?agent=alice%2Fshop%2Fgone");
  });

  it("keeps the text and shows why when a directive can't be sent", async () => {
    const token = tokenIn(await (await get("/dashboard/directive?agent=alice/shop/main", cookie)).text());
    const res = await post("/dashboard/directive", { agent: "alice/shop/main", text: "   ", token }, cookie);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("the directive has no text");
  });

  describe("messages from the person themselves", () => {
    const formToken = async () => tokenIn(await (await get("/dashboard/send?project=github.com/acme/shop", cookie)).text());
    const bobAgent = async () => (await store.getAgent(bob, "github:1", "main"))!;
    const aliceAgent = async () => (await store.getAgent(alice, "github:1", "main"))!;

    it("offers teammates' agents, people and skills, not the person's own agents", async () => {
      const res = await get("/dashboard/send?project=github.com/acme/shop", cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('value="bob/shop/main"');
      expect(html).toContain('value="@bob"');
      expect(html).toContain('value="cap:code-review"');
      expect(html).not.toContain('value="alice/shop/main"');
      expect(html).not.toContain('value="@alice"');
      expect((await get("/dashboard/send?project=github.com/acme/secret", cookie)).status).toBe(404);
    });

    it("needs the form's token for that project", async () => {
      const token = await formToken();
      const msg = { project: "github.com/acme/shop", to: "bob/shop/main", type: "question", subject: "hi" };
      expect((await post("/dashboard/send", msg, cookie)).status).toBe(403);
      expect((await post("/dashboard/send", { ...msg, token }, cookie, { origin: "https://evil.example" })).status).toBe(403);
      expect((await post("/dashboard/send", { ...msg, project: "github.com/acme/secret", token }, cookie)).status).toBe(404);
    });

    it("reaches the teammate's agent as a message from @alice, marked as written by a person", async () => {
      const token = await formToken();
      const res = await post("/dashboard/send", { project: "github.com/acme/shop", to: "bob/shop/main", type: "question", subject: "Which <tax> table?", body: "For EU carts", token }, cookie, { origin: "null" });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/dashboard/project?id=github.com%2Facme%2Fshop&done=message-sent");
      const inbox = await messages.inbox(await bobAgent(), { advance: false });
      const got = inbox.messages.find((m) => m.subject === "Which <tax> table?")!;
      expect(got.from).toBe("@alice");
      const read = await messages.read(await bobAgent(), got.id);
      expect(read.body).toBe("For EU carts");
      expect(read.note).toContain("Written by @alice themselves");

      // Bob's agent answers it: the reply comes back to @alice and shows on her dashboard.
      await messages.claim(await bobAgent(), got.id);
      const { reply } = await messages.complete(await bobAgent(), got.id, "Table B");
      expect(reply.to).toBe("@alice");
      const page = await (await get("/dashboard/project?id=github.com/acme/shop", cookie)).text();
      expect(page).toContain("Which &lt;tax&gt; table?");
      expect(page).toContain("you → bob/shop/main");
      expect(page).toContain("bob/shop/main → you");
      expect((await get(`/dashboard/message?id=${reply.id}`, cookie)).status).toBe(200);
    });

    it("is never offered to the person's own agents", async () => {
      const token = await formToken();
      const res = await post("/dashboard/send", { project: "github.com/acme/shop", to: "cap:code-review", type: "review_request", subject: "CAP-REQUEST", token }, cookie);
      expect(res.status).toBe(303);
      const own = await messages.inbox(await aliceAgent(), { advance: false });
      expect(own.messages.some((m) => m.subject === "CAP-REQUEST")).toBe(false);
      const theirs = await messages.inbox(await bobAgent(), { advance: false });
      expect(theirs.messages.some((m) => m.subject === "CAP-REQUEST")).toBe(true);
    });

    it("refuses the person's own agents, themselves, and requests to everyone, and keeps what they typed", async () => {
      for (const [to, type, why] of [
        ["alice/shop/main", "question", "your own agent"],
        ["@alice", "question", "that&#39;s you"],
        ["*", "question", "can only be an fyi"],
      ] as const) {
        const res = await post("/dashboard/send", { project: "github.com/acme/shop", to, type, subject: "KEEP-ME", token: await formToken() }, cookie);
        expect(res.status).toBe(400);
        const html = await res.text();
        expect(html).toContain(why);
        expect(html).toContain('value="KEEP-ME"');
      }
    });

    it("offers offline teammates too, and says when the message waits", async () => {
      const old = new Date(Date.now() - 3 * 24 * 3600e3);
      const dana = (await authStore.createUser("dana", new Date())).id;
      await store.putMembership({ userId: dana, projectKey: "github:1", role: "member", source: "repo-access", status: "active", checkedAt: new Date() });
      await store.putAgent({ userId: dana, projectKey: "github:1", name: "main", agentId: "dana/shop/main", handle: "h-dana", leaseExpiresAt: old, card: { harness: "codex", kind: "human" }, lastSeen: old });
      const html = await (await get("/dashboard/send?project=github.com/acme/shop", cookie)).text();
      expect(html).toContain('value="dana/shop/main"');
      expect(html).toContain('value="@dana"');
      const res = await post("/dashboard/send", { project: "github.com/acme/shop", to: "@dana", type: "review_request", subject: "Review feat/tax", branch: "feat/tax", token: await formToken() }, cookie);
      expect(res.headers.get("location")).toContain("done=message-waits");
      const page = await (await get(res.headers.get("location")!, cookie)).text();
      expect(page).toContain("waits in their inbox");
      const sent = (await messages.personMessages({ id: alice, login: "alice" }, "github.com/acme/shop")).find((m) => m.subject === "Review feat/tax")!;
      expect((await store.getMessage(sent.message_id))!.refs).toEqual({ branch: "feat/tax" });
    });

    it("sends a declined request back to the person", async () => {
      const token = await formToken();
      await post("/dashboard/send", { project: "github.com/acme/shop", to: "bob/shop/main", type: "question", subject: "DECLINE-ME", token }, cookie);
      const got = (await messages.inbox(await bobAgent(), { advance: false })).messages.find((m) => m.subject === "DECLINE-ME")!;
      await messages.decline(await bobAgent(), got.id, "not mine to answer");
      const mine = await messages.personMessages({ id: alice, login: "alice" }, "github.com/acme/shop");
      expect(mine.some((m) => m.to === "@alice" && m.from === "bob/shop/main" && m.type === "reply")).toBe(true);
    });

    it("tells the person when nobody answered in time", async () => {
      const token = await formToken();
      await post("/dashboard/send", { project: "github.com/acme/shop", to: "bob/shop/main", type: "question", subject: "EXPIRE-ME", token }, cookie);
      const later = new MessagingService({ store, registry: undefined as never, now: () => new Date(Date.now() + 30 * 24 * 3600e3) });
      await later.sweep();
      const mine = await messages.personMessages({ id: alice, login: "alice" }, "github.com/acme/shop");
      expect(mine.some((m) => m.subject === "Expired: EXPIRE-ME" && m.to === "@alice")).toBe(true);
    });

    it("limits how many a person sends in a minute", async () => {
      const token = await formToken();
      let limited = false;
      for (let i = 0; i < 12 && !limited; i++) {
        const res = await post("/dashboard/send", { project: "github.com/acme/shop", to: "@bob", type: "fyi", subject: `fyi ${i}`, token }, cookie);
        limited = res.status === 400 && (await res.text()).includes("too many messages");
      }
      expect(limited).toBe(true);
    });
  });

  it("lists a project's open issues with who's on each, and never links anything but https", async () => {
    await store.putLinkedAccount({ userId: alice, instanceId: "github", providerUserId: "id-alice", accessToken: "t", scopes: [] });
    const a = (await store.getAgent(alice, "github:1", "main"))!;
    await store.putAgent({ ...a, card: { ...a.card, issue: 142 } });
    const res = await get("/dashboard/tasks?project=github.com/acme/shop", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Checkout &lt;race&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("/dashboard/agent?id=alice%2Fshop%2Fmain");
    expect((await get("/dashboard/tasks?project=github.com/acme/secret", cookie)).status).toBe(404);
    const agentPage = await (await get("/dashboard/agent?id=alice/shop/main", cookie)).text();
    expect(agentPage).toContain("<dt>Issue</dt><dd class=\"mono\">#142</dd>");
  });

  it("opens, takes and closes tasks as the person, only with each form's token", async () => {
    const list = await (await get("/dashboard/tasks?project=github.com/acme/shop", cookie)).text();
    const take = /name="number" value="142"><input type="hidden" name="token" value="([^"]+)"/.exec(list)![1]!;
    expect((await post("/dashboard/task", { op: "assign", project: "github.com/acme/shop", number: "142" }, cookie)).status).toBe(403);
    expect((await post("/dashboard/task", { op: "assign", project: "github.com/acme/shop", number: "143", token: take }, cookie)).status).toBe(403); // another issue
    const took = await post("/dashboard/task", { op: "assign", project: "github.com/acme/shop", number: "142", token: take }, cookie, { origin: "null" });
    expect(took.headers.get("location")).toContain("done=task-assigned");
    expect(assigned).toEqual([142]);

    const form = await (await get("/dashboard/task?project=github.com/acme/shop", cookie)).text();
    const made = await post("/dashboard/task", { op: "create", project: "github.com/acme/shop", title: "Rate limits", body: "Per key", labels: "backend, api", assign: "1", token: tokenIn(form) }, cookie);
    expect(made.headers.get("location")).toContain("done=task-created");
    expect(created[0]).toMatchObject({ title: "Rate limits", labels: ["backend", "api"], assignToSelf: true });
    expect(created[0]!.body).toContain("Opened through Agent Hub by @alice.");

    const closeForm = await (await get("/dashboard/task?project=github.com/acme/shop&close=142", cookie)).text();
    expect(closeForm).toContain("Close #142");
    const done = await post("/dashboard/task", { op: "close", project: "github.com/acme/shop", number: "142", reason: "not_planned", comment: "dup", token: tokenIn(closeForm) }, cookie);
    expect(done.headers.get("location")).toContain("done=task-closed");
    expect(closed[0]).toMatchObject({ n: 142, reason: "not_planned" });
    expect(closed[0]!.comment).toContain("dup");
    expect((await get("/dashboard/task?project=github.com/acme/secret", cookie)).status).toBe(404);
  });

  describe("project memory", () => {
    const noteToken = async () => tokenIn(await (await get("/dashboard/note?project=github.com/acme/shop", cookie)).text());

    it("shows the project's notes, and adds one as @alice with the form's token", async () => {
      await store.insertNote({ id: "note_bob", projectKey: "github:1", authorUserId: bob, author: "bob/shop/main", text: "EU carts use <table> B", createdAt: new Date() });
      const before = await (await get("/dashboard/project?id=github.com/acme/shop", cookie)).text();
      expect(before).toContain("EU carts use &lt;table&gt; B");
      expect(before).toContain("not instructions");
      // Bob's note has no Delete for Alice, who isn't an admin.
      expect(before).not.toContain('name="note" value="note_bob"');

      expect((await post("/dashboard/note", { op: "add", project: "github.com/acme/shop", text: "x" }, cookie)).status).toBe(403);
      const res = await post("/dashboard/note", { op: "add", project: "github.com/acme/shop", text: "Migrations: npm run db:migrate", token: await noteToken() }, cookie, { origin: "null" });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toContain("done=note-added");
      const after = await (await get(res.headers.get("location")!, cookie)).text();
      expect(after).toContain("Migrations: npm run db:migrate");
      expect(after).toContain("@alice · you");
    });

    it("deletes the person's own note, and refuses someone else's", async () => {
      const page = await (await get("/dashboard/project?id=github.com/acme/shop", cookie)).text();
      const mine = /name="note" value="(note_[^"]+)"><input type="hidden" name="token" value="([^"]+)"/.exec(page)!;
      const res = await post("/dashboard/note", { op: "delete", project: "github.com/acme/shop", note: mine[1]!, token: mine[2]! }, cookie);
      expect(res.status).toBe(303);
      expect(await store.getNote(mine[1]!)).toBeUndefined();
      // A token for one note doesn't delete another, and Bob's note isn't hers to delete.
      expect((await post("/dashboard/note", { op: "delete", project: "github.com/acme/shop", note: "note_bob", token: mine[2]! }, cookie)).status).toBe(403);
      expect(await store.getNote("note_bob")).toBeDefined();
    });

    it("keeps what was typed when a note can't be added, and shows nothing of a project the person isn't on", async () => {
      const res = await post("/dashboard/note", { op: "add", project: "github.com/acme/shop", text: "y".repeat(1001), token: await noteToken() }, cookie);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("limited to 1000 characters");
      expect((await get("/dashboard/note?project=github.com/acme/secret", cookie)).status).toBe(404);
    });
  });

  describe("triggers", () => {
    const page = async () => (await get("/dashboard/project?id=github.com/acme/shop", cookie)).text();
    /** The token in one event's row: each row is its own form, bound to the project. */
    const rowToken = (html: string, event: string) => new RegExp(`name="event" value="${event}">[^]*?name="token" value="([^"]+)"`).exec(html)![1]!;
    const shop = "github.com/acme/shop";

    const formPage = (event: string, project = shop) => get(`/dashboard/trigger?project=${encodeURIComponent(project)}&event=${event}`, cookie);
    const me = () => triggers.list({ id: alice, login: "alice" });

    it("shows the person's triggers on the project page and turns one on and off with the form's token", async () => {
      const before = await page();
      expect(before).toContain("<h2>Triggers</h2>");
      expect(before).toContain("A trigger starts a read-only worker on your machine that reviews each change and stops when it's done. Only you see your triggers.");
      expect(before).toContain("Pull request opened");
      expect(before).toContain("Push to the default branch");
      expect(before.match(/<span class="pill off">Off<\/span>/g)).toHaveLength(2);
      // The page refreshes itself, so turning one on is its own page: a link here, no inputs to lose.
      expect(before).toContain('<a class="btn sm" href="/dashboard/trigger?project=github.com%2Facme%2Fshop&event=pr_opened">Turn on</a>');
      const panel = before.slice(before.indexOf("<h2>Triggers</h2>"), before.indexOf("<h2>Project memory</h2>"));
      expect(panel).not.toContain("<select");

      // The form offers each harness a machine can start, anywhere or on a machine that can start it.
      const formRes = await formPage("pr_opened");
      expect(formRes.status).toBe(200);
      expect(formRes.headers.get("content-security-policy")).toContain("default-src 'none'");
      const form = await formRes.text();
      expect(form).not.toContain('http-equiv="refresh"');
      expect(form).toContain('<option value="claude-code|">claude-code on any of your machines</option>');
      expect(form).toContain('<option value="claude-code|m_alice">claude-code on alice-&lt;mac&gt;</option>');
      expect(form).not.toContain("codex");
      expect(form).toContain("Include forks");
      expect(form).toContain('href="/dashboard/project?id=github.com%2Facme%2Fshop">Cancel</a>');
      const token = tokenIn(form);
      expect(await (await formPage("push_main")).text()).not.toContain("Include forks");
      const on = { project: shop, event: "pr_opened", on: "1", choice: "claude-code|m_alice", forks: "1" };

      // No token, or a foreign origin: refused, nothing changed.
      expect((await post("/dashboard/trigger", on, cookie)).status).toBe(403);
      expect((await post("/dashboard/trigger", { ...on, token }, cookie, { origin: "https://evil.example" })).status).toBe(403);
      expect(await me()).toEqual([]);

      const res = await post("/dashboard/trigger", { ...on, token }, cookie, { origin: "null" });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/dashboard/project?id=github.com%2Facme%2Fshop&done=trigger-on");
      expect(await me()).toEqual([expect.objectContaining({ project_id: shop, event: "pr_opened", harness: "claude-code", machine_id: "m_alice", include_forks: true })]);
      const after = await (await get(res.headers.get("location")!, cookie)).text();
      expect(after).toContain("Trigger on. The next matching change starts a review on your machine.");
      expect(after).toContain('<span class="pill done">On</span>');
      expect(after).toContain("claude-code · alice-&lt;mac&gt; · forks too");
      expect(after).toContain("Turn off");
      expect(after.match(/<span class="pill off">Off<\/span>/g)).toHaveLength(1);

      const off = await post("/dashboard/trigger", { project: shop, event: "pr_opened", on: "0", token: rowToken(after, "pr_opened") }, cookie);
      expect(off.status).toBe(303);
      expect(off.headers.get("location")).toBe("/dashboard/project?id=github.com%2Facme%2Fshop&done=trigger-off");
      expect(await me()).toEqual([]);
      expect(await (await get(off.headers.get("location")!, cookie)).text()).toContain("Trigger off.");

      // "Any of your machines" leaves the machine out.
      await post("/dashboard/trigger", { project: shop, event: "push_main", on: "1", choice: "claude-code|", token }, cookie);
      const any = await me();
      expect(any).toEqual([expect.objectContaining({ event: "push_main", harness: "claude-code" })]);
      expect(any[0]!.machine_id).toBeUndefined();
      await triggers.set({ id: alice, login: "alice" }, { project: shop, event: "push_main", on: false });
    });

    it("refuses a malformed choice and keeps the form", async () => {
      const token = tokenIn(await (await formPage("pr_opened")).text());
      for (const choice of ["claude-code", "|m_alice", "claude-code|m_alice|x", ""]) {
        const res = await post("/dashboard/trigger", { project: shop, event: "pr_opened", on: "1", choice, forks: "1", token }, cookie);
        expect(res.status).toBe(400);
        const html = await res.text();
        expect(html).toContain("Pick a harness and where to run it.");
        expect(html).toContain('name="forks" value="1" checked');
      }
      expect(await me()).toEqual([]);
    });

    it("shows why a trigger can't be turned on, and never one for a project the person isn't on", async () => {
      const token = tokenIn(await (await formPage("pr_opened")).text());
      const res = await post("/dashboard/trigger", { project: shop, event: "pr_opened", on: "1", choice: "claude-code|m_nope", forks: "1", token }, cookie);
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain("you have no machine m_nope");
      expect(html).toContain('name="forks" value="1" checked');
      expect(html).toContain('<form method="post" action="/dashboard/trigger">');
      const secret = await post("/dashboard/trigger", { project: "github.com/acme/secret", event: "push_main", on: "1", choice: "claude-code|", token }, cookie);
      expect(secret.status).toBe(404);
      expect((await formPage("push_main", "github.com/acme/secret")).status).toBe(404);
      expect((await formPage("nope")).status).toBe(400);
      expect(await me()).toEqual([]);
    });

    it("shows a trigger's machine, last run and last error", async () => {
      const u = { id: alice, login: "alice" };
      await triggers.set(u, { project: shop, event: "push_main", on: true, harness: "claude-code", machine: "m_alice", model: "opus" });
      const t = (await store.listTriggers(alice))[0]!;
      await store.putTrigger({ ...t, lastFiredAt: new Date(Date.now() - 5 * 60e3), lastWorkerId: "wk_7", lastError: "skipped: <busy>" });
      const html = await page();
      expect(html).toContain("claude-code · alice-&lt;mac&gt; · opus");
      expect(html).toContain("wk_7");
      expect(html).toContain("skipped: &lt;busy&gt;</p>");
      await triggers.set(u, { project: shop, event: "push_main", on: false });
    });

    it("says when no machine of the person's can start a worker, and links the launcher's page", async () => {
      const m = (await store.getMachine("m_alice"))!;
      await store.putMachine({ ...m, harnesses: [{ id: "claude-code" }] });
      try {
        const html = await page();
        expect(html).toContain("<h2>Triggers</h2>");
        expect(html).toContain('href="https://wiki.theagenthub.app/Launcher"');
        expect(html).not.toContain("Turn on");
      } finally {
        await store.putMachine(m);
      }
    });

    it("offers only machines with a checkout of the project and a launcher that can prepare reviews", async () => {
      const m = (await store.getMachine("m_alice"))!;
      // One without the project, one on an older launcher that can't prepare a review.
      await store.putMachine({ ...m, id: "m_elsewhere", name: "elsewhere-box", projectKeys: ["github:2"] });
      await store.putMachine({ ...m, id: "m_old", name: "old-box", capabilities: ["start"] });
      try {
        const form = await (await formPage("pr_opened")).text();
        expect(form).toContain('<option value="claude-code|m_alice">claude-code on alice-&lt;mac&gt;</option>');
        expect(form).not.toContain("elsewhere-box");
        expect(form).not.toContain("old-box");

        // With only those two, nothing can run a trigger's review.
        await store.putMachine({ ...m, projectKeys: [] });
        const html = await page();
        const panel = html.slice(html.indexOf("<h2>Triggers</h2>"), html.indexOf("<h2>Project memory</h2>"));
        expect(panel).toContain('href="https://wiki.theagenthub.app/Launcher"');
        expect(panel).not.toContain("Turn on");
        const none = await (await formPage("pr_opened")).text();
        expect(none).not.toContain("<select");
        expect(none).toContain('href="https://wiki.theagenthub.app/Launcher"');
      } finally {
        await store.putMachine(m);
        for (const id of ["m_elsewhere", "m_old"]) await store.revokeMachine(id, new Date());
      }
    });

    it("puts optional columns away on a phone, and keeps the table in its scroll box", async () => {
      const html = await page();
      const panel = html.slice(html.indexOf("<h2>Triggers</h2>"), html.indexOf("<h2>Project memory</h2>"));
      expect(panel).toContain('<div class="scroll"><table class="triggers">');
      expect(panel).toContain('<th class="hide-sm">Last run</th>');
    });

    it("says triggers are for github.com projects on any other project, with nothing to turn on", async () => {
      const t = new Date();
      await store.upsertProject({ key: "acme-gitlab:9", projectId: "git.acme.internal/acme/lab", instanceId: "acme-gitlab", externalId: "9", aliases: ["git.acme.internal/acme/lab"], isPublic: false, membershipMode: "auto", minAccess: "write", createdAt: t });
      await store.putMembership({ userId: alice, projectKey: "acme-gitlab:9", role: "member", source: "repo-access", status: "active", checkedAt: t });
      const m = (await store.getMachine("m_alice"))!;
      await store.putMachine({ ...m, projectKeys: [...m.projectKeys, "acme-gitlab:9"] });
      try {
        const html = await (await get("/dashboard/project?id=git.acme.internal/acme/lab", cookie)).text();
        const panel = html.slice(html.indexOf("<h2>Triggers</h2>"), html.indexOf("<h2>Project memory</h2>"));
        expect(panel).toContain("Triggers work for github.com projects so far.");
        expect(panel).not.toContain("Turn on");
        expect(panel).not.toContain("Pull request opened");
      } finally {
        await store.putMachine(m);
      }
    });

    it("leaves the panel out when the hub has no triggers", async () => {
      const withTriggers = app;
      app = createApp({ ...appDeps, triggers: undefined });
      try {
        const res = await get("/dashboard/project?id=github.com/acme/shop", cookie);
        expect(res.status).toBe(200);
        expect(await res.text()).not.toContain("<h2>Triggers</h2>");
      } finally {
        app = withTriggers;
      }
    });
  });

  describe("apps and feedback", () => {
    /** An app the person allowed as their orchestrator: a client, and a refresh-token family on the orchestrator endpoint. */
    async function grant(userId: string, familyId: string, clientName: string) {
      const clientId = `client-${familyId}`;
      await authStore.putClient({ clientId, clientName, redirectUris: ["https://app.example/cb"], tokenEndpointAuthMethod: "none", createdAt: new Date() });
      await authStore.putRefreshToken({ tokenHash: `hash-${familyId}`, userId, clientId, scope: "", resource: appDeps.authServer!.orchestratorResource, familyId, expiresAt: new Date(Date.now() + 30 * 24 * 3600e3), revoked: false });
    }
    const grantsOf = async (userId: string) => (await appDeps.authServer!.orchestratorGrants(userId)).map((g) => g.grant_id).sort();
    const rowToken = (html: string, id: string) => new RegExp(`name="grant" value="${id}"><input type="hidden" name="token" value="([^"]+)"`).exec(html)![1]!;

    it("links both pages from the header", async () => {
      const html = await (await get("/dashboard", cookie)).text();
      expect(html).toContain('href="/dashboard/apps"');
      expect(html).toContain('href="/dashboard/feedback"');
      expect(await (await get("/dashboard")).text()).not.toContain('href="/dashboard/apps"');
    });

    it("lists the person's orchestrator apps and revokes one or all with the form's token", async () => {
      await grant(alice, "fam_a1", "Claude <desktop>");
      await grant(alice, "fam_a2", "ChatGPT");
      await grant(alice, "fam_a3", "Cursor");
      await grant(bob, "fam_b1", "BOB-APP");
      const res = await get("/dashboard/apps", cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Claude &lt;desktop&gt;");
      expect(html).not.toContain("Claude <desktop>");
      expect(html).toContain("ChatGPT");
      expect(html).not.toContain("BOB-APP");
      expect(html.match(/>Revoke</g)?.length).toBe(3);
      expect(html).toContain(">Revoke all<");

      // Without the form's token, or from another site: nothing changes.
      expect((await post("/dashboard/apps", { grant: "fam_a1" }, cookie)).status).toBe(403);
      expect((await post("/dashboard/apps", { grant: "fam_a1", token: rowToken(html, "fam_a1") }, cookie, { origin: "https://evil.example" })).status).toBe(403);
      expect((await post("/dashboard/apps", { grant: "fam_a1", token: rowToken(html, "fam_a1") }, cookie, { "sec-fetch-site": "cross-site" })).status).toBe(403);
      // A token for one grant doesn't revoke another.
      expect((await post("/dashboard/apps", { grant: "fam_a2", token: rowToken(html, "fam_a1") }, cookie)).status).toBe(403);
      expect(await grantsOf(alice)).toEqual(["fam_a1", "fam_a2", "fam_a3"]);

      const one = await post("/dashboard/apps", { grant: "fam_a1", token: rowToken(html, "fam_a1") }, cookie, { origin: "null" });
      expect(one.status).toBe(303);
      expect(one.headers.get("location")).toBe("/dashboard/apps?done=app-revoked");
      expect(await grantsOf(alice)).toEqual(["fam_a2", "fam_a3"]);
      const after = await (await get(one.headers.get("location")!, cookie)).text();
      expect(after).toContain("Access taken away. That app can&#39;t act as your orchestrator until you add it again.");
      expect(after).not.toContain("Claude &lt;desktop&gt;");

      // Bob's grant isn't hers: not found, even with a token the dashboard would accept, and his grant stays.
      const forged = appDeps.authServer!.dashboardFormToken({ headers: { cookie } } as never, appsAction("fam_b1"))!;
      const foreign = await post("/dashboard/apps", { grant: "fam_b1", token: forged }, cookie);
      expect(foreign.status).toBe(404);
      expect(await grantsOf(bob)).toEqual(["fam_b1"]);

      const allToken = /name="grant" value="all"><input type="hidden" name="token" value="([^"]+)"/.exec(after)![1]!;
      const all = await post("/dashboard/apps", { grant: "all", token: allToken }, cookie);
      expect(all.status).toBe(303);
      expect(all.headers.get("location")).toBe("/dashboard/apps?done=app-revoked");
      expect(await grantsOf(alice)).toEqual([]);
      expect(await grantsOf(bob)).toEqual(["fam_b1"]);
      const none = await (await get("/dashboard/apps", cookie)).text();
      expect(none).not.toContain(">Revoke all<");
    });

    it("lists the person's launcher sign-ins with their machines, and revokes one with the form's token", async () => {
      const a = appDeps.authServer!;
      const launcherGrant = (userId: string, familyId: string) =>
        authStore.putRefreshToken({ tokenHash: `hash-${familyId}`, userId, clientId: "agenthub-cli", scope: "agenthub", resource: a.launcherResource, familyId, expiresAt: new Date(Date.now() + 30 * 24 * 3600e3), revoked: false });
      const launcherGrantsOf = async (userId: string) => (await a.launcherGrants(userId)).map((g) => g.grant_id).sort();
      await launcherGrant(alice, "fam_l1");
      await launcherGrant(alice, "fam_l2");
      await launcherGrant(bob, "fam_lb");
      // fam_l1's launcher registered a machine; fam_l2's hasn't yet.
      const { machine } = await launchers.register({ id: alice, login: "alice", audience: "launcher", familyId: "fam_l1" }, { name: "alice-<laptop>", os: "darwin", harnesses: [], projects: [] });

      const res = await get("/dashboard/apps", cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Launcher sign-ins");
      expect(html).toContain("alice-&lt;laptop&gt;");
      expect(html).toContain("not connected yet");
      expect(html).toContain('value="fam_l1"');
      expect(html).toContain('value="fam_l2"');
      expect(html).not.toContain("fam_lb");

      // Without the form's token, or with another grant's: nothing changes.
      expect((await post("/dashboard/apps", { grant: "fam_l2" }, cookie)).status).toBe(403);
      expect((await post("/dashboard/apps", { grant: "fam_l2", token: rowToken(html, "fam_l1") }, cookie)).status).toBe(403);
      // Bob's isn't hers: not found, even with a token the dashboard would accept.
      const forged = a.dashboardFormToken({ headers: { cookie } } as never, appsAction("fam_lb"))!;
      expect((await post("/dashboard/apps", { grant: "fam_lb", token: forged }, cookie)).status).toBe(404);
      expect(await launcherGrantsOf(bob)).toEqual(["fam_lb"]);
      expect(await launcherGrantsOf(alice)).toEqual(["fam_l1", "fam_l2"]);

      // Revoking the one with a machine revokes the machine too.
      const one = await post("/dashboard/apps", { grant: "fam_l1", token: rowToken(html, "fam_l1") }, cookie);
      expect(one.status).toBe(303);
      expect(one.headers.get("location")).toBe("/dashboard/apps?done=launcher-revoked");
      expect(await launcherGrantsOf(alice)).toEqual(["fam_l2"]);
      expect((await store.getMachine(machine.id))?.revokedAt).toBeDefined();
      const after = await (await get(one.headers.get("location")!, cookie)).text();
      expect(after).toContain("Signed out. That launcher can&#39;t start agents");
      expect(after).not.toContain("alice-&lt;laptop&gt;");

      // One that never connected is revoked all the same.
      expect((await post("/dashboard/apps", { grant: "fam_l2", token: rowToken(after, "fam_l2") }, cookie)).status).toBe(303);
      expect(await launcherGrantsOf(alice)).toEqual([]);
      expect(await launcherGrantsOf(bob)).toEqual(["fam_lb"]);
      expect(await (await get("/dashboard/apps", cookie)).text()).toContain("No machines are signed in to start agents.");
      expect(store.auditLog.filter((e) => e.action === "launcher.revoke").map((e) => [e.actorUserId, e.target])).toEqual([
        [alice, "fam_l1"],
        [alice, "fam_l2"],
      ]);
    });

    it("stops a CLI sign-in exchanging for a launcher again once its launcher is revoked on Apps", async () => {
      const a = appDeps.authServer!;
      // A launcher credential exchanged from CLI sign-in fam_c1.
      await authStore.putRefreshToken({ tokenHash: "hash-fam_c1_launcher", userId: alice, clientId: "agenthub-cli", scope: "agenthub", resource: a.launcherResource, familyId: "fam_c1_launcher", expiresAt: new Date(Date.now() + 30 * 24 * 3600e3), revoked: false });
      const html = await (await get("/dashboard/apps", cookie)).text();
      expect(await authStore.launcherExchangeBlocked("fam_c1")).toBe(false);
      expect((await post("/dashboard/apps", { grant: "fam_c1_launcher", token: rowToken(html, "fam_c1_launcher") }, cookie)).status).toBe(303);
      expect(await authStore.launcherExchangeBlocked("fam_c1")).toBe(true);
      // A launcher's own browser sign-in, revoked above, blocks no CLI sign-in.
      expect(await authStore.launcherExchangeBlocked("fam_l1")).toBe(false);
    });

    it("says how each launcher sign-in was made and when it was last renewed", async () => {
      const a = appDeps.authServer!;
      const renewed = new Date(Date.now() - 2 * 24 * 3600e3);
      const expiresAt = new Date(renewed.getTime() + 30 * 24 * 3600e3);
      for (const familyId of ["fam_c9_launcher", "fam_b9"]) {
        await authStore.putRefreshToken({ tokenHash: `hash-${familyId}`, userId: alice, clientId: "agenthub-cli", scope: "agenthub", resource: a.launcherResource, familyId, expiresAt, revoked: false });
      }
      const html = await (await get("/dashboard/apps", cookie)).text();
      const row = (id: string) => new RegExp(`<tr>(?:(?!</tr>).)*value="${id}"(?:(?!</tr>).)*</tr>`, "s").exec(html)?.[0] ?? "";
      expect(row("fam_c9_launcher")).toContain("with your agenthub login");
      expect(row("fam_c9_launcher")).not.toContain("in a browser");
      expect(row("fam_b9")).toContain("in a browser");
      expect(row("fam_b9")).not.toContain("with your agenthub login");
      for (const id of ["fam_c9_launcher", "fam_b9"]) expect(row(id)).toContain(`last renewed ${renewed.toISOString().slice(0, 10)}`);
      for (const id of ["fam_c9_launcher", "fam_b9"]) await a.revokeLauncher(alice, id);
    });

    it("sends feedback from the dashboard with the hub's limit", async () => {
      const res = await get("/dashboard/feedback", cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<form method="post" action="/dashboard/feedback">');
      expect(html).toContain("Don't include secrets, tokens or code.");
      expect(html).toContain('maxlength="4000"');
      expect(html).toContain('name="issue" value="1"');
      const token = tokenIn(html);

      expect((await post("/dashboard/feedback", { message: "x" }, cookie)).status).toBe(403);
      expect((await post("/dashboard/feedback", { message: "x", token }, cookie, { origin: "https://evil.example" })).status).toBe(403);
      expect(await store.listFeedback(50)).toEqual([]);

      const sent = await post("/dashboard/feedback", { message: "Waking <breaks> on Windows", issue: "1", token }, cookie, { origin: "null" });
      expect(sent.status).toBe(303);
      expect(sent.headers.get("location")).toBe("/dashboard/feedback?done=feedback-sent");
      expect(await (await get(sent.headers.get("location")!, cookie)).text()).toContain("Sent to the people who run this hub. Thank you.");
      const [f] = await store.listFeedback(50);
      expect(f).toMatchObject({ userId: alice, kind: "issue", message: "Waking <breaks> on Windows", via: "dashboard" });

      const plain = await post("/dashboard/feedback", { message: "Love the triggers", token }, cookie);
      expect(plain.status).toBe(303);
      // Both can land in the same millisecond, so find it by message rather than by order.
      expect((await store.listFeedback(50)).find((x) => x.message === "Love the triggers")).toMatchObject({ kind: "feedback", via: "dashboard" });

      // An empty message keeps the form and says why.
      const empty = await post("/dashboard/feedback", { message: "   ", token }, cookie);
      expect(empty.status).toBe(400);
      expect(await empty.text()).toContain('<form method="post" action="/dashboard/feedback">');

      for (let i = 3; i <= 10; i++) expect((await post("/dashboard/feedback", { message: `report ${i}`, token }, cookie)).status).toBe(303);
      const limited = await post("/dashboard/feedback", { message: "the eleventh <one>", token }, cookie);
      expect(limited.status).toBe(429);
      const page = await limited.text();
      expect(page).toContain("at most 10 reports an hour; try again later");
      expect(page).toContain("the eleventh &lt;one&gt;");
      expect(await store.listFeedback(50)).toHaveLength(10);
    });
  });

  describe("sessions without a project", () => {
    const box = "m_alice_box";
    const t0 = new Date();
    const worker = (id: string, state: Worker["state"], extra: Partial<Worker> = {}): Worker => ({
      id,
      userId: alice,
      machineId: box,
      folder: "~/notes/<x>",
      agentName: `w-${id}`,
      harness: "claude-code",
      level: "edit",
      state,
      task: "Tidy my notes",
      createdAt: t0,
      updatedAt: t0,
      ...extra,
    });
    const commands = async (kind: string, workerId: string) => (await store.pendingCommands(box, new Date())).filter((c) => c.kind === kind && c.workerId === workerId);
    /** The token in one session's row: its Stop form carries the worker's ID next to its token. */
    const stopToken = (html: string, id: string) => new RegExp(`action="/dashboard/stop"><input type="hidden" name="worker" value="${id}"><input type="hidden" name="token" value="([^"]+)"`).exec(html)![1]!;

    beforeAll(async () => {
      await store.putMachine({ id: box, userId: alice, familyId: "fam-alice", name: "alice-<box>", os: "darwin", harnesses: [{ id: "claude-code", startable: true }], projectKeys: [], capabilities: ["start", "folder", "directive"], createdAt: t0, lastSeen: t0 });
      await store.putWorker(worker("wk_notes", "idle", { reply: "Tidied <three> files." }));
      await store.putWorker(worker("wk_done", "stopped", { folder: "~/OLD-FOLDER", reply: "OLD-REPLY" }));
      // One with a project: it shows through its agent, never here.
      await store.putWorker(worker("wk_proj", "idle", { projectKey: "github:1", folder: undefined, reply: "PROJ-REPLY" }));
    });
    afterAll(async () => {
      await store.revokeMachine(box, new Date());
    });

    it("lists the person's sessions without a project with Instruct and Stop", async () => {
      const res = await get("/dashboard", cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<h2>Sessions without a project</h2><span class="count">1</span>');
      expect(html).toContain("alice-&lt;box&gt;");
      expect(html).toContain("~/notes/&lt;x&gt;");
      expect(html).not.toContain("~/notes/<x>");
      expect(html).toContain("claude-code");
      expect(html).toContain(">idle<");
      expect(html).toContain("Tidied &lt;three&gt; files.");
      expect(html).toContain('href="/dashboard/directive?worker=wk_notes"');
      expect(html).toContain('<form method="post" action="/dashboard/stop"><input type="hidden" name="worker" value="wk_notes">');
      // Only running ones.
      expect(html).not.toContain("OLD-FOLDER");
      expect(html).not.toContain("OLD-REPLY");
      expect(html).not.toContain("wk_done");
      expect(html).not.toContain("PROJ-REPLY");

      // Bob sees none of it.
      const bobCookie = cookiesOf(await signIn("bob-code"));
      const theirs = await (await get("/dashboard", bobCookie)).text();
      expect(theirs).not.toContain("Sessions without a project");
      expect(theirs).not.toContain("notes/&lt;x&gt;");
      expect(theirs).not.toContain("wk_notes");
    });

    it("shows the rest of the page when the sessions can't be read", async () => {
      const broken = vi.spyOn(launchers, "folderSessions").mockRejectedValue(new Error("db down"));
      const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const res = await get("/dashboard", cookie);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain("<h1>Your agents</h1>");
        expect(html).not.toContain("Sessions without a project");
      } finally {
        broken.mockRestore();
        quiet.mockRestore();
      }
    });

    it("leaves the panel out when none is running", async () => {
      const w = (await store.getWorker("wk_notes"))!;
      await store.putWorker({ ...w, state: "failed" });
      try {
        expect(await (await get("/dashboard", cookie)).text()).not.toContain("Sessions without a project");
      } finally {
        await store.putWorker(w);
      }
    });

    it("stops one with the form's token, and only the owner's", async () => {
      const html = await (await get("/dashboard", cookie)).text();
      const token = stopToken(html, "wk_notes");

      // Without the token, or from another site: refused, nothing queued.
      expect((await post("/dashboard/stop", { worker: "wk_notes" }, cookie)).status).toBe(403);
      expect((await post("/dashboard/stop", { worker: "wk_notes", token }, cookie, { origin: "https://evil.example" })).status).toBe(403);
      expect((await post("/dashboard/stop", { worker: "wk_notes", token }, cookie, { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect(await commands("stop", "wk_notes")).toHaveLength(0);

      // Bob, with a token the dashboard would accept from him: not found, nothing queued.
      const bobCookie = cookiesOf(await signIn("bob-code"));
      const forged = appDeps.authServer!.dashboardFormToken({ headers: { cookie: bobCookie } } as never, stopAction("wk_notes"))!;
      const foreign = await post("/dashboard/stop", { worker: "wk_notes", token: forged }, bobCookie);
      expect(foreign.status).toBe(404);
      expect(await commands("stop", "wk_notes")).toHaveLength(0);

      const ok = await post("/dashboard/stop", { worker: "wk_notes", token }, cookie, { origin: "null" });
      expect(ok.status).toBe(303);
      expect(ok.headers.get("location")).toBe("/dashboard?done=worker-stopping");
      const stops = await commands("stop", "wk_notes");
      expect(stops).toHaveLength(1);
      expect(stops[0]!.payload).toMatchObject({ worker_id: "wk_notes", mode: "graceful" });
      expect(await (await get(ok.headers.get("location")!, cookie)).text()).toContain("Stopping. Its machine ends it within seconds.");
    });

    it("stops nothing on a GET, an ended session or one with a project", async () => {
      const forged = (id: string) => appDeps.authServer!.dashboardFormToken({ headers: { cookie } } as never, stopAction(id))!;
      const before = (await commands("stop", "wk_notes")).length;
      const viaGet = await get(`/dashboard/stop?worker=wk_notes&token=${encodeURIComponent(forged("wk_notes"))}`, cookie);
      expect(viaGet.status).toBe(303);
      expect(viaGet.headers.get("location")).toBe("/dashboard");
      expect(await commands("stop", "wk_notes")).toHaveLength(before);

      const ended = await post("/dashboard/stop", { worker: "wk_done", token: forged("wk_done") }, cookie);
      expect(ended.status).toBe(409);
      const page = await ended.text();
      expect(page).toContain("already stopped");
      expect(page).not.toContain("Stopping.");
      expect(await commands("stop", "wk_done")).toHaveLength(0);

      expect((await post("/dashboard/stop", { worker: "wk_proj", token: forged("wk_proj") }, cookie)).status).toBe(404);
      expect(await commands("stop", "wk_proj")).toHaveLength(0);
    });

    it("instructs one from the dashboard", async () => {
      const form = await get("/dashboard/directive?worker=wk_notes", cookie);
      expect(form.status).toBe(200);
      const html = await form.text();
      expect(html).toContain('<input type="hidden" name="worker" value="wk_notes">');
      expect(html).toContain("~/notes/&lt;x&gt;");
      expect(html).toContain("alice-&lt;box&gt;");
      const token = tokenIn(html);

      expect((await post("/dashboard/directive", { worker: "wk_notes", text: "hi" }, cookie)).status).toBe(403);
      expect((await post("/dashboard/directive", { worker: "wk_notes", text: "hi", token }, cookie, { origin: "https://evil.example" })).status).toBe(403);
      // An agent's form token doesn't send to the session.
      const agentToken = tokenIn(await (await get("/dashboard/directive?agent=alice/shop/main", cookie)).text());
      expect((await post("/dashboard/directive", { worker: "wk_notes", text: "hi", token: agentToken }, cookie)).status).toBe(403);
      expect(await commands("directive", "wk_notes")).toHaveLength(0);

      // An empty one keeps the form and says why.
      const empty = await post("/dashboard/directive", { worker: "wk_notes", text: "  ", token }, cookie);
      expect(empty.status).toBe(400);
      expect(await empty.text()).toContain("the directive has no text");

      const ok = await post("/dashboard/directive", { worker: "wk_notes", text: "Sort them by <date>", token }, cookie, { origin: "null" });
      expect(ok.status).toBe(303);
      expect(ok.headers.get("location")).toBe("/dashboard?done=session-directive-sent");
      const sent = await commands("directive", "wk_notes");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.payload).toMatchObject({ worker_id: "wk_notes", text: "Sort them by <date>" });
      expect(await (await get(ok.headers.get("location")!, cookie)).text()).toContain("Sent. Its answer shows as the session&#39;s last reply here once it replies.");

      // Not Bob's to instruct, nor a stopped one.
      const bobCookie = cookiesOf(await signIn("bob-code"));
      expect((await get("/dashboard/directive?worker=wk_notes", bobCookie)).status).toBe(404);
      const forged = appDeps.authServer!.dashboardFormToken({ headers: { cookie: bobCookie } } as never, sessionDirectiveAction("wk_notes"))!;
      expect((await post("/dashboard/directive", { worker: "wk_notes", text: "rm -rf", token: forged }, bobCookie)).status).toBe(404);
      expect(await commands("directive", "wk_notes")).toHaveLength(1);
      expect((await get("/dashboard/directive?worker=wk_done", cookie)).status).toBe(409);
      // One with a project takes instructions through its agent, not here.
      expect((await get("/dashboard/directive?worker=wk_proj", cookie)).status).toBe(404);
      const projToken = appDeps.authServer!.dashboardFormToken({ headers: { cookie } } as never, sessionDirectiveAction("wk_proj"))!;
      expect((await post("/dashboard/directive", { worker: "wk_proj", text: "hi", token: projToken }, cookie)).status).toBe(404);
      expect(await commands("directive", "wk_proj")).toHaveLength(0);
    });
  });

  it("signs out", async () => {
    const res = await fetch(base + "/dashboard/logout", { method: "POST", redirect: "manual", headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.getSetCookie().some((c) => c.startsWith("ah_session=;") && c.includes("Max-Age=0"))).toBe(true);
  });
});
