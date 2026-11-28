import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HubTokenAuthenticator } from "../src/auth/authenticator.js";
import type { CodeHostAuth } from "../src/auth/codehost.js";
import { AuthServer, parseOperators } from "../src/auth/server.js";
import { signSession } from "../src/auth/crypto.js";
import { MemoryAuthStore } from "../src/auth/store.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore } from "../src/projects/store.js";
import { buildConfig } from "../src/providers/config.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { resolveHandle } from "../src/projects/handles.js";
import { ENTERPRISE_YAML, ENV } from "./helpers.js";

// Fake code host: code "alice-code" signs in as Alice (id-alice), "bob-code" as bob.
const codeHost: CodeHostAuth = {
  async exchange(_i, code) {
    return { accessToken: `${code}-token` };
  },
  async refresh() {
    throw new Error("not used here");
  },
  async identify(_i, token) {
    const who = token.split("-")[0]!;
    return { providerUserId: `id-${who}`, username: who === "alice" ? "Alice" : who };
  },
};

const store = new MemoryStore();
let daveId = "";
const authStore = new MemoryAuthStore();
const servers: ReturnType<typeof createApp>[] = [];

async function startHub(operators: string[]): Promise<string> {
  const server = createApp({} as never);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = buildConfig({ ...ENTERPRISE_YAML, hub: undefined }, { env: { ...ENV, AGENTHUB_BASE_URL: base } });
  const registry = new ProviderRegistry(config.instances);
  const authServer = new AuthServer({ config, registry, store, auth: authStore, codeHost, sessionSecret: "x".repeat(32), operators });
  await authServer.init();
  const auth = new HubTokenAuthenticator(authStore, authServer.resource);
  const joins = new JoinService({ config, registry, store, clients: () => ({ getRepo: async () => null }) });
  const real = createApp({ config, registry, store, joins, messages: new MessagingService({ store, registry }), auth, authServer, loginOf: async (id) => (await authStore.getUser(id))?.login });
  server.removeAllListeners("request");
  server.on("request", (req, res) => real.emit("request", req, res));
  return base;
}

let base = "";
const get = (path: string, cookie?: string) => fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
const operatorCookie = (res: Response) => cookiesOf(res).split("; ").find((c) => c.startsWith("ah_operator="))!;
const post = (path: string, form: Record<string, string>, cookie?: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}), ...headers }, body: new URLSearchParams(form).toString() });

/** /admin/login -> picker -> code host -> callback, as a browser would. */
async function signIn(instanceId: string, code: string) {
  const picker = await get("/admin/login");
  expect(picker.status).toBe(200);
  const html = await picker.text();
  expect(html).toContain("Only the hub&#39;s operators can open it");
  const href = new RegExp(`href="(/oauth/login/${instanceId}\\?txn=[^"]+)"`).exec(html)![1]!;
  const toHost = await get(href.replace(/&amp;/g, "&"));
  const state = new URL(toHost.headers.get("location")!).searchParams.get("state")!;
  return get(`/oauth/callback/${instanceId}?code=${code}&state=${state}`, cookiesOf(toHost));
}

beforeAll(async () => {
  base = await startHub(parseOperators("github:alice, acme-gitlab:#id-carol"));
  const t = new Date();
  const old = new Date(t.getTime() - 60 * 60 * 1000);
  const shop = { key: "github:1", projectId: "github.com/acme/shop", instanceId: "github", externalId: "1", aliases: ["github.com/acme/shop"], isPublic: false, membershipMode: "approval" as const, minAccess: "write" as const, createdAt: old };
  await store.upsertProject(shop);
  await store.upsertProject({ ...shop, key: "github:2", projectId: "github.com/acme/<docs>", externalId: "2", aliases: [], isPublic: true, membershipMode: "auto" });
  const dave = await authStore.createUser("dave", t);
  daveId = dave.id;
  const erin = await authStore.createUser("erin", t);
  await store.putMembership({ userId: dave.id, projectKey: shop.key, role: "admin", source: "repo-access", status: "active", checkedAt: t });
  await store.putMembership({ userId: erin.id, projectKey: shop.key, role: "member", source: "repo-access", status: "pending", checkedAt: t });
  const agent = (name: string, lastSeen: Date) => ({ userId: dave.id, projectKey: shop.key, name, agentId: `dave/shop/${name}`, handle: `h-${name}`, leaseExpiresAt: t, card: { harness: "claude-code", branch: "feat/cart", kind: "human", capabilities: ["code-review"], accepts: ["question"], description: "<b>reviews</b> carts", model: "opus" }, lastSeen });
  await store.putAgent(agent("main", t));
  await store.putAgent(agent("reviewer", old));
  const msg = (id: string, from: string, to: string, toKind: "agent" | "all", type: "question" | "reply" | "fyi") =>
    store.insertMessage({ id, projectKey: shop.key, fromAgentId: from, fromUserId: dave.id, to, toKind, toValue: to, type, priority: "low", subject: "TOP-SECRET-SUBJECT", body: "TOP-SECRET-BODY", refs: {}, status: "done", declinedBy: [], threadId: id, createdAt: t, expiresAt: t });
  await msg("m1", "dave/shop/main", "dave/shop/reviewer", "agent", "question");
  await msg("m2", "dave/shop/reviewer", "dave/shop/main", "agent", "reply");
  await msg("m3", "dave/shop/main", "*", "all", "fyi");
  // Still open: waiting for main, and sent by it.
  await store.insertMessage({ id: "m4", projectKey: shop.key, fromAgentId: "dave/shop/reviewer", fromUserId: dave.id, to: "dave/shop/main", toKind: "agent", toValue: "dave/shop/main", type: "question", priority: "high", subject: "TOP-SECRET-SUBJECT", body: "TOP-SECRET-BODY", refs: {}, status: "pending", declinedBy: [], threadId: "m4", createdAt: t, expiresAt: new Date(t.getTime() + 3600e3) });
  // Shared project memory never shows on the operator's panel either (the TOP-SECRET checks below).
  await store.insertNote({ id: "note_1", projectKey: shop.key, authorUserId: dave.id, author: "dave/shop/main", text: "TOP-SECRET-NOTE", createdAt: t });
  await store.insertFeedback({ id: "fb_1", userId: dave.id, kind: "issue", message: "Waking <b>fails</b> in Cursor", details: { harness: "cursor", steps: "idle, then send" }, projectKey: shop.key, agentId: "dave/shop/main", via: "agent", createdAt: t });
  await store.insertFeedback({ id: "fb_2", userId: erin.id, kind: "feedback", message: "Love the wiki", details: {}, via: "cli", createdAt: old });
});
afterAll(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
});

describe("admin panel", () => {
  it("parses the operator list", () => {
    expect(parseOperators(" GitHub:HyOrman,gitlab:#42  bad ")).toEqual(["github:hyorman", "gitlab:#42"]);
    expect(parseOperators(undefined)).toEqual([]);
  });

  it("sends a browser without an operator sign-in to /admin/login", async () => {
    const res = await get("/admin");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/login");
  });

  it("turns away someone not on the list and stores nothing about them", async () => {
    const users = authStore.users.size;
    const res = await signIn("github", "bob-code");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("isn&#39;t on this hub&#39;s operator list");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("ah_operator=") && !c.startsWith("ah_operator=;"))).toBe(false);
    expect(authStore.users.size).toBe(users);
  });

  it("doesn't let the same username on another code host in", async () => {
    const res = await signIn("acme-ghes", "alice-code");
    expect(res.status).toBe(403);
  });

  it("shows the operator every project, its agents and who is waiting", async () => {
    const res = await signIn("github", "alice-code");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin");
    const cookie = cookiesOf(res);
    expect(cookie).toMatch(/^ah_txn=; ah_operator=/);
    const page = await get("/admin", cookie.split("; ").find((c) => c.startsWith("ah_operator="))!);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain("Signed in as Alice on GitHub");
    expect(html).toContain("github.com/acme/shop");
    expect(html).toContain("github.com/acme/&lt;docs&gt;"); // escaped
    expect(html).toContain("dave/shop/main");
    // One agents table across projects: online first, with tabs for offline and all.
    expect(html).toContain(`Online <span class="dim">1</span>`);
    expect(html).toContain(`Offline <span class="dim">1</span>`);
    expect(html).toContain(`href="/admin/agent?project=github%3A1&amp;user=${daveId}&amp;name=main"`);
    expect(html).not.toContain("dave/shop/reviewer</a>"); // offline: on the Offline tab
    const offline = await (await get("/admin?show=offline", cookie.split("; ").find((c) => c.startsWith("ah_operator="))!)).text();
    expect(offline).toContain("dave/shop/reviewer</a>");
    expect(html).toContain("Waiting for approval");
    expect(html).toContain("<td>erin</td>");
    expect(html).toContain("<b>2</b><span>projects</span>");
    expect(html).not.toContain("TOP-SECRET");
  });

  it("links each project to a graph of its agents and who messaged whom, without message content", async () => {
    const cookie = cookiesOf(await signIn("github", "alice-code")).split("; ").find((c) => c.startsWith("ah_operator="))!;
    const list = await (await get("/admin", cookie)).text();
    expect(list).toContain(`href="/admin/project?key=github%3A1"`);
    const res = await get("/admin/project?key=github%3A1", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`<svg class="graph"`);
    expect(html).toMatch(/dave\/shop\/main ⇄ dave\/shop\/reviewer: (2 question, 1 reply)/);
    expect(html).toContain("dave/shop/main sent 1 to everyone");
    expect(html).toContain("waiting for approval");
    expect(html).not.toContain("TOP-SECRET");
    // Agent cards, every field, escaped; graph nodes and table rows link to them.
    expect(html).toContain(`id="card-0"`);
    expect(html).toContain(`<a href="#card-0">`);
    expect(html).toContain("&lt;b&gt;reviews&lt;/b&gt; carts");
    expect(html).toContain(`<span class="pill">code-review</span>`);
    expect(html).toContain("<dt>model</dt><dd><code>opus</code></dd>");
    expect((await get("/admin/project?key=nope", cookie)).status).toBe(404);
    expect((await get("/admin/project?key=github%3A1")).status).toBe(302);
  });

  it("shows feedback and problem reports, newest first, with who sent them", async () => {
    const cookie = cookiesOf(await signIn("github", "alice-code")).split("; ").find((c) => c.startsWith("ah_operator="))!;
    const html = await (await get("/admin", cookie)).text();
    expect(html).toContain("Feedback and problem reports");
    expect(html).toContain("Waking &lt;b&gt;fails&lt;/b&gt; in Cursor");
    expect(html).not.toContain("<b>fails</b>");
    expect(html.indexOf("Waking &lt;b&gt;")).toBeLessThan(html.indexOf("Love the wiki"));
    expect(html).toMatch(/dave<div class="dim">agent · github\.com\/acme\/shop · dave\/shop\/main<\/div>/);
    expect(html).toContain("erin<div class=\"dim\">CLI</div>");
    expect(html).toContain("<b>1</b><span>problems reported this week</span>");
  });

  it("matches operators by numeric user ID", async () => {
    const res = await signIn("acme-gitlab", "carol-code");
    expect(res.status).toBe(302);
  });

  it("refuses a forged cookie, and a value signed like a hub session", async () => {
    expect((await get("/admin", "ah_operator=abc.123.def")).status).toBe(302);
    const body = Buffer.from(JSON.stringify(["github", "id-alice", "Alice"])).toString("base64url");
    const asSession = signSession(body, new Date(Date.now() + 3600e3), "x".repeat(32));
    expect((await get("/admin", `ah_operator=${asSession}`)).status).toBe(302);
  });

  it("drops an operator removed from the list, even with a valid cookie", async () => {
    const res = await signIn("github", "alice-code");
    const cookie = cookiesOf(res).split("; ").find((c) => c.startsWith("ah_operator="))!;
    const keep = base;
    base = await startHub(parseOperators("github:someone-else"));
    expect((await get("/admin", cookie)).status).toBe(302);
    base = keep;
  });

  it("is off when no operators are configured", async () => {
    const keep = base;
    base = await startHub([]);
    expect((await get("/admin")).status).toBe(404);
    expect((await get("/admin/login")).status).toBe(404);
    base = keep;
  });

  it("shows one agent: its whole card, presence and message queue, without message content", async () => {
    const cookie = operatorCookie(await signIn("github", "alice-code"));
    const res = await get(`/admin/agent?project=github%3A1&user=${daveId}&name=main`, cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("dave/shop/main");
    expect(html).toContain("&lt;b&gt;reviews&lt;/b&gt; carts");
    expect(html).toContain("<dt>model</dt><dd><code>opus</code></dd>");
    expect(html).toContain("Waiting for it");
    expect(html).toMatch(/<td>dave\/shop\/reviewer<\/td><td class="dim">dave\/shop\/main<\/td><td>pending<\/td>/);
    expect(html).toContain(`<span class="pill warn">high</span>`);
    expect(html).not.toContain("TOP-SECRET");
    expect(html).toContain(`href="/admin/remove?what=agent&amp;project=github%3A1&amp;user=${daveId}&amp;name=main"`);
    expect((await get(`/admin/agent?project=github%3A1&user=${daveId}&name=nope`, cookie)).status).toBe(404);
    expect((await get(`/admin/agent?project=github%3A1&user=${daveId}&name=main`)).status).toBe(302);
  });

  it("removes an agent only through its confirm page, with a token for exactly that removal", async () => {
    const t = new Date();
    const project = { key: "github:3", projectId: "github.com/acme/tools", instanceId: "github", externalId: "3", aliases: ["github.com/acme/tools"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t };
    await store.upsertProject(project);
    const a = { userId: daveId, projectKey: "github:3", name: "one", agentId: "dave/tools/one", handle: "h-tools-one", leaseExpiresAt: new Date(t.getTime() + 3600e3), card: {}, lastSeen: t };
    await store.putAgent(a);
    await store.putAgent({ ...a, name: "two", agentId: "dave/tools/two", handle: "h-tools-two" });
    const cookie = operatorCookie(await signIn("github", "alice-code"));
    const confirm = await get(`/admin/remove?what=agent&project=github%3A3&user=${daveId}&name=one`, cookie);
    expect(confirm.status).toBe(200);
    const html = await confirm.text();
    expect(html).toContain("This can't be undone");
    expect(html).not.toContain("http-equiv=\"refresh\"");
    const token = /name="token" value="([^"]+)"/.exec(html)![1]!;
    const form = { what: "agent", project: "github:3", user: daveId, name: "one", token };

    // No token, a token for another removal, another site, or no sign-in: refused, and nothing changes.
    expect((await post("/admin/remove", { ...form, token: "" }, cookie)).status).toBe(403);
    expect((await post("/admin/remove", { ...form, name: "two" }, cookie)).status).toBe(403);
    expect((await post("/admin/remove", form, cookie, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/admin/remove", form, cookie, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post("/admin/remove", form, cookie, { origin: "null", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post("/admin/remove", form)).status).toBe(403);
    const other = operatorCookie(await signIn("acme-gitlab", "carol-code"));
    expect((await post("/admin/remove", form, other)).status).toBe(403); // another operator's session
    expect(await store.getAgent(daveId, "github:3", "one")).toBeDefined();

    // What a browser sends for the panel's own form: its pages send no referrer, so Origin is "null".
    const done = await post("/admin/remove", form, cookie, { origin: "null", "sec-fetch-site": "same-origin" });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("/admin/project?key=github%3A3&done=agent-removed");
    expect(await store.getAgent(daveId, "github:3", "one")).toBeUndefined();
    expect(await store.getAgent(daveId, "github:3", "two")).toBeDefined();
    // Its handle now says why, so its session knows to join again.
    await expect(resolveHandle(store, { id: daveId, login: "dave" }, "h-tools-one", new Date())).rejects.toMatchObject({ code: "AGENT_REMOVED" });
    expect(store.events.at(-1)).toMatchObject({ kind: "agent_left", agentId: "dave/tools/one", summary: "dave/tools/one was removed by the hub's operator" });
    expect(store.auditLog.at(-1)).toMatchObject({ actorUserId: "operator:github:Alice", action: "admin.agent.remove", target: "dave/tools/one", projectKey: "github:3" });
    expect(await (await get("/admin/project?key=github%3A3&done=agent-removed", cookie)).text()).toContain("Agent removed.");
    // Again: it's gone already.
    expect((await post("/admin/remove", form, cookie)).headers.get("location")).toBe("/admin?done=already-gone");
    expect((await get(`/admin/remove?what=agent&project=github%3A3&user=${daveId}&name=one`, cookie)).status).toBe(404);
  });

  it("removes a project's offline agents and keeps the online ones", async () => {
    const t = new Date();
    const old = new Date(t.getTime() - 2 * 3600e3);
    const a = { userId: daveId, projectKey: "github:3", name: "ghost", agentId: "dave/tools/ghost", handle: "h-tools-ghost", leaseExpiresAt: old, card: {}, lastSeen: old };
    await store.putAgent(a);
    await store.putAgent({ ...a, name: "ghost2", agentId: "dave/tools/ghost2", handle: "h-tools-ghost2" });
    const cookie = operatorCookie(await signIn("github", "alice-code"));
    const page = await (await get("/admin/project?key=github%3A3", cookie)).text();
    expect(page).toContain("Remove 2 offline agents");
    const token = /name="token" value="([^"]+)"/.exec(await (await get("/admin/remove?what=offline&project=github%3A3", cookie)).text())![1]!;
    const res = await post("/admin/remove", { what: "offline", project: "github:3", token }, cookie, { origin: base, "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(303);
    expect((await store.listAgents("github:3")).map((x) => x.name)).toEqual(["two"]);
  });

  it("removes a project only when its name is typed, with everything on it", async () => {
    const cookie = operatorCookie(await signIn("github", "alice-code"));
    const html = await (await get("/admin/remove?what=project&project=github%3A3", cookie)).text();
    expect(html).toContain("Type <code>github.com/acme/tools</code> to confirm");
    expect(html).toContain("comes back, empty, as soon as any member&#39;s agent joins it again, with the default settings");
    const token = /name="token" value="([^"]+)"/.exec(html)![1]!;
    const wrong = await post("/admin/remove", { what: "project", project: "github:3", token, confirm: "github.com/acme/tool" }, cookie);
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("didn&#39;t match");
    expect(await store.getProjectByKey("github:3")).toBeDefined();
    const res = await post("/admin/remove", { what: "project", project: "github:3", token, confirm: " github.com/acme/tools " }, cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/admin?done=project-removed");
    expect(await store.getProjectByKey("github:3")).toBeUndefined();
    expect(await store.listAgents("github:3")).toEqual([]);
    await expect(resolveHandle(store, { id: daveId, login: "dave" }, "h-tools-two", new Date())).rejects.toMatchObject({ code: "AGENT_REMOVED" });
    expect(store.auditLog.at(-1)).toMatchObject({ actorUserId: "operator:github:Alice", action: "admin.project.remove", target: "github.com/acme/tools" });
    const list = await (await get("/admin?done=project-removed", cookie)).text();
    expect(list).toContain("Project removed.");
    expect(list).not.toContain("github.com/acme/tools");
    // The other projects are untouched.
    expect(await store.getProjectByKey("github:1")).toBeDefined();
  });

  it("only takes POST on the remove page", async () => {
    const cookie = operatorCookie(await signIn("github", "alice-code"));
    expect((await fetch(`${base}/admin/agent`, { method: "POST", headers: { cookie }, redirect: "manual" })).status).toBe(405);
    expect((await get("/admin/remove?what=everything&project=github%3A1", cookie)).status).toBe(400);
  });

  it("signs out", async () => {
    const res = await fetch(`${base}/admin/logout`, { method: "POST", redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()[0]).toMatch(/^ah_operator=; Path=\/admin;.*Max-Age=0/);
  });
});
