import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension, type EventSubscription } from "@modelcontextprotocol/client/ext/events";
import { migrate } from "../src/db/migrate.js";
import { PgStore } from "../src/db/pg-store.js";
import { Sealer } from "../src/db/seal.js";
import { LocalChangeFeed, PgChangeFeed, type ChangeFeed } from "../src/messages/changes.js";
import { presenceOf } from "../src/messages/card.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore, type Store } from "../src/projects/store.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { DevTokenAuthenticator } from "../src/server/auth.js";
import { EventStreams } from "../src/server/events.js";
import { MAX_STREAMS_PER_USER, StreamHub } from "../src/server/stream.js";
import { readEvents } from "../src/cli/watch.js";
import { enterpriseConfig } from "./helpers.js";

const config = enterpriseConfig();
const registry = new ProviderRegistry(config.instances);
const EXT = "io.modelcontextprotocol/events";
const SKILLS_EXT = "io.modelcontextprotocol/skills";
const SKILL_FILE = new URL("../plugins/agenthub/skills/agenthub/SKILL.md", import.meta.url);
const REMOTE = "git@github.com:acme/shop.git";

const PROTOCOL = "2026-07-28";
const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";
/** The error codes of the events spec (SEP-3415). */
const INVALID = -32602;
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const EXHAUSTED = -32025;
const UNSUPPORTED = -32026;

/** The headers and `_meta` a 2026-07-28 client sends with every request. */
function modernRequest(token: string, method: string, params: Record<string, unknown> = {}, id: number | null = 1) {
  return {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      ...(id === null ? {} : { id }),
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL, "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  };
}

type Rpc = { result?: Record<string, any>; error?: { code: number; message: string; data?: Record<string, unknown> } };
interface Poll {
  events: Array<{ eventId: string; name: string; timestamp: string; data: Record<string, unknown> }>;
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

function suite(name: string, make: () => Promise<{ store: Store; feed: ChangeFeed; alice: string; bob: string; done: () => Promise<void> }>) {
  describe(`MCP events: ${name}`, () => {
    let store: Store;
    let alice = "";
    let bob = "";
    let done: () => Promise<void>;
    let feed: ChangeFeed;
    let streams: EventStreams;
    let server: ReturnType<typeof createApp>;
    let base = "";
    const revoked = new Set<string>();
    // Tokens that ran out (as opposed to being revoked): the sign-in is fine, the client just needs a fresh token.
    const lapsed = new Set<string>();
    const seams = () => (streams as unknown as { o: { maxStreamMs?: number; pingMs?: number; beforeRegister?: () => Promise<void> } }).o;

    beforeAll(async () => {
      ({ store, feed, alice, bob, done } = await make());
      const auth = new DevTokenAuthenticator(
        JSON.stringify([
          { token: "dev-alice", id: alice, login: "alice", linked: { github: "gh-token" } },
          { token: "dev-bob", id: bob, login: "bob", linked: { github: "gh-bob" } },
          { token: "dev-alice-orch", id: alice, login: "alice", audience: "orchestrator" },
          { token: "dev-bob-orch", id: bob, login: "bob", audience: "orchestrator" },
        ]),
        // The dev tokens' linked accounts live in a memory store; the app's own store is the one under test.
        store instanceof MemoryStore ? store : new MemoryStore(),
        { AGENTHUB_DEV_MODE: "1" },
      );
      const joins = new JoinService({
        config,
        registry,
        store,
        clients: () => ({ getRepo: async (_t, path) => (path === "acme/shop" ? { externalId: "101", path, isPublic: false, access: "write" } : null) }),
      });
      const messages = new MessagingService({ store, registry });
      // `revoked` tokens stop authenticating, as if the access behind them ended.
      const gate: typeof auth = Object.assign(Object.create(auth) as typeof auth, {
        authenticate: async (req: Parameters<typeof auth.authenticate>[0]) => {
          const token = (req.headers.authorization ?? "").replace("Bearer ", "");
          return revoked.has(token) || lapsed.has(token) ? null : auth.authenticate(req);
        },
        expired: async (req: Parameters<typeof auth.authenticate>[0]) => lapsed.has((req.headers.authorization ?? "").replace("Bearer ", "")),
      });
      streams = new EventStreams({ deps: { store, messages }, feed, auth: gate, pingMs: 150 });
      server = createApp({ config, registry, store, joins, messages, auth, eventStreams: streams, streams: new StreamHub({ feed, messages, store, auth: gate, pingMs: 150 }) });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
      streams.closeAll();
      await new Promise<void>((r) => server.close(() => r()));
      await feed.close();
      await done();
    });

    const raw = (path: string, token: string, method: string, params?: Record<string, unknown>, id: number | null = 1) => fetch(base + path, modernRequest(token, method, params, id));
    const rpc = async (path: string, token: string, method: string, params?: Record<string, unknown>) => (await (await raw(path, token, method, params)).json()) as Rpc;
    /** The same request as a client on the 2025 protocol sends it. */
    const oldRpc = async (path: string, token: string, method: string, params: Record<string, unknown> = {}) =>
      (await (
        await fetch(base + path, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        })
      ).json()) as Rpc;
    /** A 2026-07-28 client with the SDK's events extension, as a harness that supports events uses. */
    async function connectEvents(token: string, path = "/mcp") {
      const events = new EventsClientExtension();
      const client = new ModernClient({ name: "test", version: "0" }, { extensions: [events], versionNegotiation: { mode: "auto" } });
      await client.connect(new ModernTransport(new URL(`${base}${path}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      modernClients.push(client);
      return { client, events };
    }
    const modernClients: ModernClient[] = [];
    const poll = async (token: string, params: Record<string, unknown>, path = "/mcp") => {
      const r = await rpc(path, token, "events/poll", params);
      expect(r.error, JSON.stringify(r.error)).toBeUndefined();
      return r.result as unknown as Poll;
    };
    async function connect(token: string, path = "/mcp") {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${path}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return client;
    }
    let n = 0;
    async function join(token: string, agent: string) {
      const c = await connect(token);
      const r = (await c.callTool({ name: "join_project", arguments: { remote: REMOTE, agent_name: agent } })).structuredContent as { handle: string; agent_id: string };
      return { c, handle: r.handle, id: r.agent_id };
    }
    const send = async (from: { c: Client; handle: string }, to: string, subject: string, body = "secret body text") =>
      ((await from.c.callTool({ name: "send_message", arguments: { handle: from.handle, to, type: "question", subject, body } })).structuredContent as { message_id: string });

    it("advertises events to 2026-07-28 clients on both endpoints, and not to 2025 ones, which can't use them", async () => {
      for (const [path, token] of [["/mcp", "dev-alice"], ["/mcp/orchestrator", "dev-alice-orch"]] as const) {
        const discovered = await rpc(path, token, "server/discover");
        expect(discovered.result?.supportedVersions, path).toContain(PROTOCOL);
        expect(discovered.result?.capabilities.extensions?.[EXT], path).toEqual({});
        // The tools don't change while the hub runs, so no client needs to hold a stream open to hear that they did.
        expect(discovered.result?.capabilities.tools, path).toEqual({ listChanged: false });
        const client = await connect(token, path);
        expect((client.getServerCapabilities() as Record<string, any>).extensions?.[EXT], path).toBeUndefined();
        await client.close();
        expect((await oldRpc(path, token, "events/list")).error?.code).toBe(-32601);
      }
    });

    it("asks agents whose client has events to subscribe, and tells no one else to", async () => {
      const modern = (await rpc("/mcp", "dev-alice", "server/discover")).result?.instructions as string;
      // OpenCode has no tool that subscribes: an automation with an event trigger does it. Claude Code cuts instructions at 2 KB.
      expect(modern).toContain("automation.create");
      expect(modern.length).toBeLessThan(2000);
      expect(modern).toContain("subscribe to `message_received` and `directive`");
      // Being woken by an event allows no more than being woken by the hooks does.
      expect(modern).toContain("leave handoffs and anything that changes files, runs commands, pushes or merges for your user");
      const old = await connect("dev-alice");
      expect(old.getInstructions()).toContain("join_project");
      expect(old.getInstructions()).not.toContain("subscribe");
      await old.close();
      expect((await rpc("/mcp/orchestrator", "dev-alice-orch", "server/discover")).result?.instructions).toBeUndefined();
    });

    it("serves the agenthub skill to agents over MCP (skills extension), not on the orchestrator", async () => {
      const file = readFileSync(SKILL_FILE, "utf8");
      const uri = "skill://agenthub/SKILL.md";
      const client = await connect("dev-alice");
      const caps = client.getServerCapabilities() as Record<string, any>;
      expect(caps.extensions?.[SKILLS_EXT]).toBeDefined();
      expect(caps.resources).toBeDefined();

      const list = (await rpc("/mcp", "dev-alice", "skills/list", {})).result as Record<string, any>;
      expect(list.resultType).toBe("complete");
      expect(list.cacheScope).toBe("public");
      expect(list.ttlMs).toBeGreaterThan(0);
      expect(list.skills).toHaveLength(1);
      const skill = list.skills[0];
      expect(skill.uri).toBe(uri);
      expect(skill.frontmatter.name).toBe("agenthub");
      expect(skill.frontmatter.description).toMatch(/Agent Hub/);
      expect(skill.resources).toEqual([{ uri, digest: `sha256:${createHash("sha256").update(file).digest("hex")}`, size: Buffer.byteLength(file) }]);

      const got = (await rpc("/mcp", "dev-alice", "skills/get", { uri })).result as Record<string, any>;
      expect(got.skill).toEqual(skill);
      // Clients on the 2025 protocol get the same.
      expect((await oldRpc("/mcp", "dev-alice", "skills/list")).result?.skills).toEqual([skill]);
      expect((await oldRpc("/mcp", "dev-alice", "skills/get", { uri })).result?.skill).toEqual(skill);
      const missing = await rpc("/mcp", "dev-alice", "skills/get", { uri: "skill://nope/SKILL.md" });
      expect(missing.error?.code).toBe(-32602);

      const read = await client.readResource({ uri });
      expect(read.contents[0]).toMatchObject({ uri, mimeType: "text/markdown", text: file });
      await client.close();

      const orch = await connect("dev-alice-orch", "/mcp/orchestrator");
      expect((orch.getServerCapabilities() as Record<string, any>).extensions?.[SKILLS_EXT]).toBeUndefined();
      await orch.close();
      expect((await rpc("/mcp/orchestrator", "dev-alice-orch", "skills/list", {})).error).toBeDefined();
    });

    it("lists the event types of each endpoint", async () => {
      const agents = (await rpc("/mcp", "dev-alice", "events/list")).result!.events as Array<{ name: string; delivery: string[]; inputSchema: unknown; payloadSchema: unknown }>;
      expect(agents.map((e) => e.name).sort()).toEqual(["directive", "message_received"]);
      for (const e of agents) {
        expect(e.delivery).toEqual(["poll", "push"]);
        expect(e.inputSchema).toBeDefined();
        expect(e.payloadSchema).toBeDefined();
      }
      const orch = (await rpc("/mcp/orchestrator", "dev-alice-orch", "events/list")).result!.events as Array<{ name: string }>;
      expect(orch.map((e) => e.name).sort()).toEqual(["worker_approval_closed", "worker_failed", "worker_needs_approval", "worker_replied", "worker_stopped"]);
    });

    it("refuses webhook delivery as unsupported, and an unknown event as not found", async () => {
      const r = await rpc("/mcp", "dev-alice", "events/subscribe", { name: "directive", arguments: {}, delivery: { url: "https://example.com/hook", secret: "whsec_x" } });
      expect(r.error).toMatchObject({ code: UNSUPPORTED, data: { feature: "deliveryMode", value: "webhook" } });
      expect((await rpc("/mcp", "dev-alice", "events/subscribe", { name: "nope" })).error).toMatchObject({ code: NOT_FOUND, data: { kind: "event" } });
    });

    it("still serves ordinary MCP calls and ignores unknown events/ methods cleanly", async () => {
      expect((await rpc("/mcp", "dev-alice", "events/nope")).error?.code).toBe(-32601);
      expect((await rpc("/mcp", "dev-alice", "tools/list")).result?.tools.length).toBeGreaterThan(10);
      expect((await oldRpc("/mcp", "dev-alice", "ping")).result).toBeDefined();
    });

    it("polls messages after the cursor in order, with hasMore over maxEvents, and never moves the inbox cursor", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const b = await join("dev-bob", `bob${n}`);
      const start = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: null });
      expect(start.events).toEqual([]);
      expect(typeof start.cursor).toBe("string");
      expect(start.hasMore).toBe(false);
      expect(start.truncated).toBe(false);
      expect(start.nextPollMs).toBeGreaterThan(0);
      const m1 = await send(b, a.id, "first");
      const m2 = await send(b, a.id, "second");
      const m3 = await send(b, a.id, "third");
      const page1 = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: start.cursor, maxEvents: 2 });
      expect(page1.events.map((e) => e.data.message_id)).toEqual([m1.message_id, m2.message_id]);
      expect(page1.hasMore).toBe(true);
      expect(page1.events[0]!).toMatchObject({ name: "message_received", data: { message_id: m1.message_id, kind: "question", from: b.id, subject: "first" } });
      expect(page1.events[0]!.data.project_id).toEqual(expect.any(String));
      expect(Date.parse(page1.events[0]!.timestamp)).not.toBeNaN();
      const page2 = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: page1.cursor, maxEvents: 2 });
      expect(page2.events.map((e) => e.data.message_id)).toEqual([m3.message_id]);
      expect(page2.hasMore).toBe(false);
      const again = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: page2.cursor });
      expect(again.events).toEqual([]);
      // The agent's inbox still sees all three as new.
      const inbox = (await a.c.callTool({ name: "check_inbox", arguments: { handle: a.handle } })).structuredContent as { messages: Array<{ id: string; new: boolean }> };
      expect(inbox.messages.filter((m) => m.new).map((m) => m.id)).toEqual([m1.message_id, m2.message_id, m3.message_id]);
    });

    it("starts from now without a cursor, whatever maxAgeMs says, and skips what's older than maxAgeMs with one", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const b = await join("dev-bob", `bob${n}`);
      const args = { name: "message_received", arguments: { handle: a.handle } };
      const start = await poll("dev-alice", { ...args, cursor: null });
      const m = await send(b, a.id, "recent");
      expect((await poll("dev-alice", { ...args, cursor: null, maxAgeMs: 60_000 })).events).toEqual([]);
      const whole = await poll("dev-alice", { ...args, cursor: start.cursor, maxAgeMs: 60_000 });
      expect(whole.events.map((e) => e.data.message_id)).toEqual([m.message_id]);
      expect(whole.truncated).toBe(false);
      await new Promise((r) => setTimeout(r, 30));
      const skipped = await poll("dev-alice", { ...args, cursor: start.cursor, maxAgeMs: 1 });
      expect(skipped.events).toEqual([]);
      expect(skipped.truncated).toBe(true);
      expect((await poll("dev-alice", { ...args, cursor: skipped.cursor })).events).toEqual([]);
    });

    it("polls queued directives for the agent, with ids only", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const start = await poll("dev-alice", { name: "directive", arguments: { handle: a.handle }, cursor: null });
      expect(start.events).toEqual([]);
      const agent = (await store.getAgentByHandle(a.handle))!;
      const now = new Date();
      const d = { userId: alice, projectKey: agent.projectKey, agentName: agent.name, via: "hooks" as const, state: "queued" as const, text: "run the secret plan", createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 3600_000) };
      await store.insertDirective({ ...d, id: `dir_${n}a` });
      await store.insertDirective({ ...d, id: `dir_${n}b`, createdAt: new Date(now.getTime() + 5), via: "launcher" });
      const got = await poll("dev-alice", { name: "directive", arguments: { handle: a.handle }, cursor: start.cursor });
      expect(got.events.map((e) => e.data)).toEqual([{ directive_id: `dir_${n}a` }, { directive_id: `dir_${n}b` }]);
      expect(JSON.stringify(got)).not.toContain("secret plan");
      const next = await poll("dev-alice", { name: "directive", arguments: { handle: a.handle }, cursor: got.cursor });
      expect(next.events).toEqual([]);
    });

    it("refuses another person's handle, a retired handle, bad params and bad cursors", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const code = async (token: string, params: Record<string, unknown>, path = "/mcp") => (await rpc(path, token, "events/poll", params)).error?.code;
      const args = { name: "message_received", arguments: { handle: a.handle }, cursor: null };
      expect(await code("dev-bob", args)).toBe(FORBIDDEN);
      expect(await code("dev-alice", { ...args, arguments: { handle: "ah_unknown" } })).toBe(FORBIDDEN);
      expect(await code("dev-alice", { ...args, arguments: {} })).toBe(INVALID);
      expect(await code("dev-alice", { ...args, name: "nope" })).toBe(NOT_FOUND);
      expect(await code("dev-alice", { ...args, cursor: "not a cursor!" })).toBe(INVALID);
      // A cursor of another event kind is not one of this kind's.
      const dirCursor = (await poll("dev-alice", { name: "directive", arguments: { handle: a.handle }, cursor: null })).cursor;
      expect(await code("dev-alice", { ...args, cursor: dirCursor })).toBe(INVALID);
      expect(await code("dev-alice", { ...args, maxEvents: 0 })).toBe(INVALID);
      expect(await code("dev-alice", { name: "worker_replied", arguments: {}, cursor: null })).toBe(NOT_FOUND); // not an agent event
      await a.c.callTool({ name: "leave_project", arguments: { handle: a.handle } });
      expect(await code("dev-alice", args)).toBe(FORBIDDEN);
    });

    it("polls the orchestrator's worker events from the log, leaving out deleted workers and full replies", async () => {
      const t = new Date();
      await store.putMachine({ id: `m_ev${++n}`, userId: alice, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t, lastSeen: t });
      const w = { userId: alice, machineId: `m_ev${n}`, projectKey: "github:101", agentName: `w-${n}`, harness: "claude-code", level: "read" as const, state: "idle" as const, task: "t", reply: "a very private reply", createdAt: t, updatedAt: t };
      await store.putWorker({ ...w, id: `wk_ev${n}` });
      const start = await poll("dev-alice-orch", { name: "worker_replied", arguments: {}, cursor: null }, "/mcp/orchestrator");
      expect(start.events).toEqual([]);
      await store.addWorkerEvent({ userId: alice, workerId: `wk_ev${n}`, kind: "replied", createdAt: new Date() });
      await store.addWorkerEvent({ userId: alice, workerId: `wk_ev${n}`, kind: "needs_approval", approvalId: `ap_${n}`, createdAt: new Date() });
      await store.addWorkerEvent({ userId: alice, workerId: "wk_gone", kind: "replied", createdAt: new Date() });
      await store.addWorkerEvent({ userId: bob, workerId: `wk_ev${n}`, kind: "replied", createdAt: new Date() });
      const replied = await poll("dev-alice-orch", { name: "worker_replied", cursor: start.cursor }, "/mcp/orchestrator");
      expect(replied.events).toHaveLength(1);
      expect(replied.events[0]!).toMatchObject({ name: "worker_replied", data: { worker_id: `wk_ev${n}`, agent_name: `w-${n}`, state: "idle" } });
      expect(JSON.stringify(replied)).not.toContain("private reply");
      await store.insertApproval({ id: `ap_${n}`, userId: alice, workerId: `wk_ev${n}`, tool: "Bash", summary: "rm -rf secret", state: "pending", createdAt: t, deadline: new Date(t.getTime() + 60_000) });
      const approvals = await poll("dev-alice-orch", { name: "worker_needs_approval", arguments: {}, cursor: start.cursor }, "/mcp/orchestrator");
      expect(approvals.events.map((e) => e.data)).toEqual([{ worker_id: `wk_ev${n}`, approval_id: `ap_${n}`, tool: "Bash" }]);
      expect(JSON.stringify(approvals)).not.toContain("rm -rf");
      // Bob sees only his own log.
      const bobs = await poll("dev-bob-orch", { name: "worker_replied", cursor: start.cursor }, "/mcp/orchestrator");
      expect(bobs.events).toEqual([]);
    });

    it("polls and streams worker_stopped and worker_failed with the worker's final state and no text", async () => {
      const t = new Date();
      await store.putMachine({ id: `m_end${++n}`, userId: alice, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t, lastSeen: t });
      const w = (id: string, state: "stopped" | "failed") => store.putWorker({ id, userId: alice, machineId: `m_end${n}`, projectKey: "github:101", agentName: `w-${id}`, harness: "claude-code", level: "read", state, task: "t", reply: "a private final reply", error: "private failure detail", createdAt: t, updatedAt: t });
      await w(`wk_stop${n}`, "stopped");
      await w(`wk_fail${n}`, "failed");
      const startS = await poll("dev-alice-orch", { name: "worker_stopped", arguments: {}, cursor: null }, "/mcp/orchestrator");
      const startF = await poll("dev-alice-orch", { name: "worker_failed", arguments: {}, cursor: null }, "/mcp/orchestrator");
      const live = await openStream("dev-alice-orch", { name: "worker_failed", arguments: {}, cursor: startF.cursor }, "/mcp/orchestrator");
      await live.next("active");
      await store.addWorkerEvent({ userId: alice, workerId: `wk_stop${n}`, kind: "stopped", createdAt: new Date() });
      await store.addWorkerEvent({ userId: alice, workerId: `wk_fail${n}`, kind: "failed", createdAt: new Date() });
      await store.addWorkerEvent({ userId: alice, workerId: `wk_fail${n}`, kind: "replied", createdAt: new Date() });
      const stopped = await poll("dev-alice-orch", { name: "worker_stopped", arguments: {}, cursor: startS.cursor }, "/mcp/orchestrator");
      expect(stopped.events.map((e) => [e.name, e.data])).toEqual([["worker_stopped", { worker_id: `wk_stop${n}`, agent_name: `w-wk_stop${n}`, state: "stopped" }]]);
      const failed = await poll("dev-alice-orch", { name: "worker_failed", arguments: {}, cursor: startF.cursor }, "/mcp/orchestrator");
      expect(failed.events.map((e) => [e.name, e.data])).toEqual([["worker_failed", { worker_id: `wk_fail${n}`, agent_name: `w-wk_fail${n}`, state: "failed" }]]);
      expect(JSON.stringify([stopped, failed])).not.toMatch(/private/);
      expect((await rpc("/mcp/orchestrator", "dev-alice-orch", "events/poll", { name: "worker_stopped", arguments: { x: 1 }, cursor: null })).error?.code).toBe(-32602);
      // The stream delivers the same event, and only its own kind.
      const ev = await live.next("event");
      expect(ev.params.name).toBe("worker_failed");
      expect(ev.params.data).toEqual({ worker_id: `wk_fail${n}`, agent_name: `w-wk_fail${n}`, state: "failed" });
    });

    it("an empty worker log with a stale cursor answers once with a clean cursor, not truncated forever", async () => {
      const t = new Date();
      await store.putMachine({ id: `m_em${++n}`, userId: bob, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t, lastSeen: t });
      await store.putWorker({ id: `wk_em${n}`, userId: bob, machineId: `m_em${n}`, projectKey: "github:101", agentName: `w-${n}`, harness: "claude-code", level: "read", state: "idle", task: "t", reply: "", createdAt: t, updatedAt: t });
      const begin = await poll("dev-bob-orch", { name: "worker_replied", cursor: null }, "/mcp/orchestrator");
      await store.addWorkerEvent({ userId: bob, workerId: `wk_em${n}`, kind: "replied", createdAt: new Date() });
      const first = await poll("dev-bob-orch", { name: "worker_replied", cursor: begin.cursor }, "/mcp/orchestrator");
      expect(first.events).toHaveLength(1);
      await store.purgeOrchestration(new Date(Date.now() + 1000));
      const empty = await poll("dev-bob-orch", { name: "worker_replied", cursor: first.cursor }, "/mcp/orchestrator");
      expect(empty.truncated).toBe(false);
      expect(empty.events).toEqual([]);
      expect(JSON.parse(Buffer.from(empty.cursor, "base64url").toString())).toEqual({ k: "w", s: 0 });
      // A stream on that stale cursor reports no gap, now or on later pumps.
      const s = await openStream("dev-bob-orch", { name: "worker_replied", arguments: {}, cursor: first.cursor }, "/mcp/orchestrator");
      expect((await s.next("active")).params.truncated).toBe(false);
      await expect(s.next("active", 600)).rejects.toThrow();
    });

    it("polls without counting as a heartbeat: presence, lease and the agent record stay as they were", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const before = (await store.getAgentByHandle(a.handle))!;
      const old = new Date(Date.now() - 60_000);
      const lease = new Date(Date.now() + 30 * 60_000);
      await store.putAgent({ ...before, lastSeen: old, lastActive: old, leaseExpiresAt: lease, idle: true, offlineNotified: true });
      for (const name of ["message_received", "directive"]) await poll("dev-alice", { name, arguments: { handle: a.handle }, cursor: null });
      const after = (await store.getAgentByHandle(a.handle))!;
      expect(after.lastSeen).toEqual(old);
      expect(after.lastActive).toEqual(old);
      expect(after.leaseExpiresAt).toEqual(lease);
      expect(after.idle).toBe(true);
      expect(after.offlineNotified).toBe(true);
    });

    it("sends a request its claimer gave back as a new event, which a client doesn't drop as one it has seen", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const c = await join("dev-alice", `helper${n}`);
      const b = await join("dev-bob", `bob${n}`);
      const args = { name: "message_received", arguments: { handle: a.handle } };
      const start = await poll("dev-alice", { ...args, cursor: null });
      const sent = await send(b, "@alice", "for either of them");
      const first = await poll("dev-alice", { ...args, cursor: start.cursor });
      expect(first.events.map((e) => e.data.message_id)).toEqual([sent.message_id]);
      await c.c.callTool({ name: "claim", arguments: { handle: c.handle, message_id: sent.message_id } });
      await c.c.callTool({ name: "decline", arguments: { handle: c.handle, message_id: sent.message_id, reason: "busy" } });
      const again = await poll("dev-alice", { ...args, cursor: first.cursor });
      expect(again.events.map((e) => e.data.message_id)).toEqual([sent.message_id]);
      expect(again.events[0]!.eventId).not.toBe(first.events[0]!.eventId);
    });

    it("doesn't miss messages when more than 500 are open", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const b = await join("dev-bob", `bob${n}`);
      const agent = (await store.getAgentByHandle(a.handle))!;
      const t = new Date();
      const add = async (i: number) => {
        const id = `msg_bulk${n}_${i}`;
        await store.insertMessage({ id, projectKey: agent.projectKey, fromAgentId: b.id, fromUserId: bob, to: a.id, toKind: "agent", toValue: a.id, type: "question", priority: "low", subject: `bulk ${i}`, body: "", refs: {}, status: "pending", declinedBy: [], threadId: id, createdAt: t, expiresAt: new Date(t.getTime() + 3600_000) });
        return id;
      };
      for (let i = 0; i < 505; i++) await add(i);
      // Starting at "now" is past all 505, not past the first 500.
      const start = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: null });
      expect(start.events).toEqual([]);
      const one = await send(b, a.id, "after the pile");
      const got = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: start.cursor });
      expect(got.events.map((e) => e.data.message_id)).toEqual([one.message_id]);
      // A burst of 520 more is delivered whole, in order, across pages.
      const ids: string[] = [];
      for (let i = 1000; i < 1520; i++) ids.push(await add(i));
      let cursor = got.cursor;
      const seen: string[] = [];
      for (let page = 0; page < 20; page++) {
        const r = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor, maxEvents: 100 });
        seen.push(...r.events.map((e) => e.data.message_id as string));
        cursor = r.cursor;
        if (!r.hasMore) break;
      }
      expect(seen).toEqual(ids);
    });

    it("says truncated when the cursor points before the oldest worker event still kept", async () => {
      const t = new Date();
      await store.putMachine({ id: `m_tr${++n}`, userId: alice, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t, lastSeen: t });
      await store.putWorker({ id: `wk_tr${n}`, userId: alice, machineId: `m_tr${n}`, projectKey: "github:101", agentName: `w-${n}`, harness: "claude-code", level: "read", state: "idle", task: "t", reply: "", createdAt: t, updatedAt: t });
      const start = await poll("dev-alice-orch", { name: "worker_replied", cursor: null }, "/mcp/orchestrator");
      await store.addWorkerEvent({ userId: alice, workerId: `wk_tr${n}`, kind: "replied", createdAt: new Date() });
      const first = await poll("dev-alice-orch", { name: "worker_replied", cursor: start.cursor }, "/mcp/orchestrator");
      expect(first.events).toHaveLength(1);
      expect(first.truncated).toBe(false);
      const quiet = await poll("dev-alice-orch", { name: "worker_replied", cursor: first.cursor }, "/mcp/orchestrator");
      expect(quiet.truncated).toBe(false);
      // The housekeeping purge drops the log up to the cursor, and newer entries arrive.
      await store.purgeOrchestration(new Date(Date.now() + 1000));
      await store.addWorkerEvent({ userId: alice, workerId: `wk_tr${n}`, kind: "replied", createdAt: new Date(Date.now() + 2000) });
      const gap = await poll("dev-alice-orch", { name: "worker_replied", cursor: first.cursor }, "/mcp/orchestrator");
      expect(gap.truncated).toBe(true);
      // Polling on from the new cursor is whole again.
      const next = await poll("dev-alice-orch", { name: "worker_replied", cursor: gap.cursor }, "/mcp/orchestrator");
      expect(next.truncated).toBe(false);
    });

    it("answers a notification with 202 and no body", async () => {
      const note = await raw("/mcp", "dev-alice", "events/poll", { name: "directive", arguments: { handle: "x" }, cursor: null }, null);
      expect(note.status).toBe(202);
      expect(await note.text()).toBe("");
    });

    // ---------------------------------------------------------------- events/stream
    type Note = { method: string; params: Record<string, any> };
    const opened: Array<() => void> = [];
    afterEach(async () => {
      for (const close of opened.splice(0)) close();
      for (const c of modernClients.splice(0)) await c.close();
      await vi.waitFor(() => expect(streams.size).toBe(0));
    });
    /** Opens an events/stream request; `next` waits for the next notification (optionally of one method). */
    async function openStream(token: string, params: Record<string, unknown>, path = "/mcp") {
      const ac = new AbortController();
      const res = await fetch(base + path, { ...modernRequest(token, "events/stream", params, 7), signal: ac.signal });
      const close = () => ac.abort();
      opened.push(close);
      if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return { res, close, next: async () => undefined as unknown as Note, rest: async () => [] as unknown[], json: (await res.json()) as Rpc };
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const queue: Note[] = [];
      // Everything until the server ends the stream.
      const rest = async (ms = 4000): Promise<unknown[]> => {
        const deadline = Date.now() + ms;
        for (;;) {
          const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, deadline - Date.now())))]);
          if (chunk === null) throw new Error("the stream did not end");
          if (chunk.done) break;
          buf += dec.decode(chunk.value, { stream: true });
        }
        const out: unknown[] = queue.splice(0);
        for (const frame of buf.split("\n\n")) {
          const data = frame.split("\n").find((l) => l.startsWith("data:"));
          if (data) out.push(JSON.parse(data.slice(5)));
        }
        buf = "";
        return out;
      };
      const next = async (method?: string, ms = 4000): Promise<Note> => {
        const deadline = Date.now() + ms;
        for (;;) {
          const i = queue.findIndex((m) => !method || m.method === `notifications/events/${method}`);
          if (i >= 0) return queue.splice(i, 1)[0]!;
          const left = deadline - Date.now();
          if (left <= 0) throw new Error(`no ${method ?? "notification"} within ${ms}ms; queue: ${JSON.stringify(queue)}`);
          const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), left))]);
          if (chunk === null) continue;
          if (chunk.done) throw new Error(`stream ended; queue: ${JSON.stringify(queue)}`);
          buf += dec.decode(chunk.value, { stream: true });
          for (let sep = buf.indexOf("\n\n"); sep >= 0; sep = buf.indexOf("\n\n")) {
            const data = buf.slice(0, sep).split("\n").find((l) => l.startsWith("data:"));
            buf = buf.slice(sep + 2);
            if (data) queue.push(JSON.parse(data.slice(5)) as Note);
          }
        }
      };
      return { res, close, next, rest, json: undefined as unknown as Rpc };
    }

    it("streams active, then an event when a message arrives, then terminated when the handle is retired", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const b = await join("dev-bob", `bob${n}`);
      const s = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      expect(s.res.status).toBe(200);
      const active = await s.next();
      expect(active.method).toBe("notifications/events/active");
      expect(active.params).toEqual({ cursor: expect.any(String), truncated: false, heartbeatMs: 150, _meta: { [SUBSCRIPTION]: 7 } });
      const sent = await send(b, a.id, "hello there");
      const ev = await s.next("event");
      expect(ev.params).toMatchObject({ _meta: { [SUBSCRIPTION]: 7 }, name: "message_received", eventId: expect.stringContaining(sent.message_id), data: { message_id: sent.message_id, kind: "question", subject: "hello there" } });
      expect(JSON.stringify(ev)).not.toContain("secret body text");
      // The cursor resumes after the event: a poll from it sees nothing new.
      expect((await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: ev.params.cursor })).events).toEqual([]);
      await a.c.callTool({ name: "leave_project", arguments: { handle: a.handle } });
      const end = await s.next("terminated");
      expect(end.params).toMatchObject({ error: { code: FORBIDDEN, data: { reason: "retired" } }, _meta: { [SUBSCRIPTION]: 7 } });
    });

    it("replays from a given cursor, ahead of new events", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const b = await join("dev-bob", `bob${n}`);
      const start = await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: null });
      const m1 = await send(b, a.id, "one");
      const s = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: start.cursor });
      expect((await s.next()).params.cursor).toBe(start.cursor);
      expect((await s.next("event")).params.data.message_id).toBe(m1.message_id);
    });

    it("keeps the agent online and idle, renews its lease while open, and tracks the subscriber", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const before = (await store.getAgentByHandle(a.handle))!;
      const old = new Date(Date.now() - 60_000);
      const lease = new Date(Date.now() + 60_000);
      await store.putAgent({ ...before, lastSeen: old, lastActive: new Date(), leaseExpiresAt: lease, idle: false });
      expect(streams.eventsSubscriber(a.id)).toBe(false);
      const s = await openStream("dev-alice", { name: "directive", arguments: { handle: a.handle } });
      await s.next("active");
      // One kind alone isn't a subscriber: the hooks still deliver the other.
      expect(streams.eventsSubscriber(a.id)).toBe(false);
      const s2 = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      await s2.next("active");
      expect(streams.eventsSubscriber(a.id)).toBe(true);
      s2.close();
      await vi.waitFor(() => expect(streams.eventsSubscriber(a.id)).toBe(false));
      await vi.waitFor(async () => {
        const now = (await store.getAgentByHandle(a.handle))!;
        expect(now.idle).toBe(true);
        expect(now.lastSeen.getTime()).toBeGreaterThan(old.getTime());
        expect(now.leaseExpiresAt.getTime()).toBeGreaterThan(lease.getTime());
        expect(presenceOf(now, new Date())).toBe("idle");
      });
      // A renewal on each heartbeat.
      const mid = (await store.getAgentByHandle(a.handle))!;
      await s.next("heartbeat");
      await vi.waitFor(async () => expect((await store.getAgentByHandle(a.handle))!.lastSeen.getTime()).toBeGreaterThan(mid.lastSeen.getTime()));
      s.close();
      await vi.waitFor(() => expect(streams.eventsSubscriber(a.id)).toBe(false));
    });

    it("tells the CLI an events stream is open: /api/inbox, /api/session and /api/stream say events_subscriber", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const get = async (path: string) => (await (await fetch(`${base}${path}?handle=${encodeURIComponent(a.handle)}`, { headers: { authorization: "Bearer dev-alice" } })).json()) as Record<string, any>;
      const subscriber = async () => (await get("/api/inbox")).events_subscriber;
      expect(await subscriber()).toBe(false);
      // Polling alone is not a subscriber.
      await poll("dev-alice", { name: "message_received", arguments: { handle: a.handle }, cursor: null });
      expect(await subscriber()).toBe(false);
      // A stream for one kind leaves the other to the hooks: not a subscriber, either way round.
      const msgOnly = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      await msgOnly.next("active");
      expect(await subscriber()).toBe(false);
      const s = await openStream("dev-alice", { name: "directive", arguments: { handle: a.handle } });
      await s.next("active");
      expect(await subscriber()).toBe(true);
      msgOnly.close();
      await vi.waitFor(async () => expect(await subscriber()).toBe(false));
      const msgAgain = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      await msgAgain.next("active");
      await vi.waitFor(async () => expect(await subscriber()).toBe(true));
      const session = await (await fetch(`${base}/api/session`, { method: "POST", headers: { authorization: "Bearer dev-alice", "content-type": "application/json" }, body: JSON.stringify({ handle: a.handle }) })).json();
      expect((session as Record<string, unknown>).events_subscriber).toBe(true);
      // A directive isn't taken by a hook read while the stream is open: the stream's reader delivers it.
      const agent = (await store.getAgentByHandle(a.handle))!;
      const now = new Date();
      await store.insertDirective({ id: `dir_sub${n}`, userId: alice, projectKey: agent.projectKey, agentName: agent.name, via: "hooks", state: "queued", text: "x", createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 3600_000) });
      const withDirectives = (await (await fetch(`${base}/api/inbox?handle=${encodeURIComponent(a.handle)}&directives=1`, { headers: { authorization: "Bearer dev-alice" } })).json()) as Record<string, any>;
      expect(withDirectives.directives).toBeUndefined();
      expect((await store.queuedDirectives(alice, agent.projectKey, agent.name, "hooks", new Date())).map((d) => d.id)).toContain(`dir_sub${n}`);
      // /api/stream reports it on connect, and when it changes while connected.
      const ac = new AbortController();
      const res = await fetch(`${base}/api/stream?handle=${encodeURIComponent(a.handle)}&idle=1`, { headers: { authorization: "Bearer dev-alice" }, signal: ac.signal });
      const it1 = readEvents(res.body!)[Symbol.asyncIterator]();
      const first = await it1.next();
      expect(first.value.event).toBe("inbox");
      expect(JSON.parse(first.value.data).events_subscriber).toBe(true);
      s.close();
      await vi.waitFor(() => expect(streams.eventsSubscriber(a.id)).toBe(false));
      const second = await it1.next();
      expect(second.value.event).toBe("inbox");
      expect(JSON.parse(second.value.data).events_subscriber).toBe(false);
      ac.abort();
      expect(await subscriber()).toBe(false);
    });

    it("a partial stream leaves hook directives alone; a full one that closes loses no unannounced message", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const b = await join("dev-bob", `bob${n}`);
      const agent = (await store.getAgentByHandle(a.handle))!;
      const inboxOf = async (q = "") => (await (await fetch(`${base}/api/inbox?handle=${encodeURIComponent(a.handle)}${q}`, { headers: { authorization: "Bearer dev-alice" } })).json()) as Record<string, any>;
      const now = new Date();
      await store.insertDirective({ id: `dir_part${n}`, userId: alice, projectKey: agent.projectKey, agentName: agent.name, via: "hooks", state: "queued", text: "hello", createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 3600_000) });
      // A message-only stream: hooks still deliver the directive.
      const msgOnly = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      await msgOnly.next("active");
      const got = await inboxOf("&directives=1");
      expect(got.events_subscriber).toBe(false);
      expect(got.directives.map((d: { id: string }) => d.id)).toEqual([`dir_part${n}`]);
      // Both kinds open: a message arrives, the waiter-side stream sees it, then everything closes.
      const dirStream = await openStream("dev-alice", { name: "directive", arguments: { handle: a.handle } });
      await dirStream.next("active");
      const ac = new AbortController();
      const res = await fetch(`${base}/api/stream?handle=${encodeURIComponent(a.handle)}&idle=1`, { headers: { authorization: "Bearer dev-alice" }, signal: ac.signal });
      const it1 = readEvents(res.body!)[Symbol.asyncIterator]();
      expect(JSON.parse((await it1.next()).value.data).events_subscriber).toBe(true);
      const m = await send(b, a.id, "unseen by hooks");
      await msgOnly.next("event");
      await new Promise((r) => setTimeout(r, 300));
      ac.abort();
      msgOnly.close();
      dirStream.close();
      await vi.waitFor(() => expect(streams.eventsSubscriber(a.id)).toBe(false));
      expect((await inboxOf()).messages.filter((x: { new: boolean }) => x.new).map((x: { id: string }) => x.id)).toEqual([m.message_id]);
    });

    it("grants the heartbeat interval the client asks for, within its own bounds", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      seams().pingMs = 30_000;
      try {
        const params = { name: "message_received", arguments: { handle: a.handle } };
        const granted = async (heartbeatMs?: number) => (await (await openStream("dev-alice", { ...params, ...(heartbeatMs ? { heartbeatMs } : {}) })).next("active")).params.heartbeatMs;
        expect(await granted()).toBe(30_000);
        expect(await granted(12_000)).toBe(12_000);
        expect(await granted(10)).toBe(5_000);
        expect(await granted(600_000)).toBe(30_000);
      } finally {
        seams().pingMs = 150;
      }
    });

    it("sends heartbeats carrying the cursor", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const s = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      const active = await s.next("active");
      const hb = await s.next("heartbeat");
      expect(hb.params).toEqual({ cursor: active.params.cursor, _meta: { [SUBSCRIPTION]: 7 } });
    });

    it("refuses a stream with a bad name, bad handle or foreign handle as a JSON-RPC error, not a stream", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const bad = await openStream("dev-alice", { name: "nope", arguments: {} });
      expect(bad.json.error?.code).toBe(NOT_FOUND);
      const foreign = await openStream("dev-bob", { name: "message_received", arguments: { handle: a.handle } });
      expect(foreign.json.error?.code).toBe(FORBIDDEN);
      const orch = await openStream("dev-alice-orch", { name: "message_received", arguments: { handle: a.handle } }, "/mcp/orchestrator");
      expect(orch.json.error?.code).toBe(NOT_FOUND);
    });

    it("caps the open streams per person", async () => {
      for (let i = 0; i < MAX_STREAMS_PER_USER; i++) await (await openStream("dev-alice-orch", { name: "worker_replied", arguments: {} }, "/mcp/orchestrator")).next("active");
      const over = await openStream("dev-alice-orch", { name: "worker_replied", arguments: {} }, "/mcp/orchestrator");
      expect(over.json.error).toMatchObject({ code: EXHAUSTED, data: { limit: "subscriptions", max: MAX_STREAMS_PER_USER } });
      // Another person is unaffected.
      await (await openStream("dev-bob-orch", { name: "worker_replied", arguments: {} }, "/mcp/orchestrator")).next("active");
    });

    it("streams worker_replied to the orchestrator when a worker event is logged, for that person only", async () => {
      const t = new Date();
      await store.putMachine({ id: `m_st${++n}`, userId: alice, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t, lastSeen: t });
      await store.putWorker({ id: `wk_st${n}`, userId: alice, machineId: `m_st${n}`, projectKey: "github:101", agentName: `w-${n}`, harness: "claude-code", level: "read", state: "idle", task: "t", reply: "private reply", createdAt: t, updatedAt: t });
      // Start after whatever earlier tests logged (one is dated in the future, so "now" wouldn't skip it).
      const last = (await store.listWorkerEvents(alice, 0, 1000)).at(-1)?.seq ?? 0;
      const cursor = Buffer.from(JSON.stringify({ k: "w", s: last })).toString("base64url");
      const mine = await openStream("dev-alice-orch", { name: "worker_replied", arguments: {}, cursor }, "/mcp/orchestrator");
      const theirs = await openStream("dev-bob-orch", { name: "worker_replied", arguments: {} }, "/mcp/orchestrator");
      await mine.next("active");
      await theirs.next("active");
      await store.addWorkerEvent({ userId: alice, workerId: `wk_st${n}`, kind: "replied", createdAt: new Date() });
      const ev = await mine.next("event");
      expect(ev.params).toMatchObject({ name: "worker_replied", data: { worker_id: `wk_st${n}`, agent_name: `w-${n}`, state: "idle" } });
      expect(JSON.stringify(ev)).not.toContain("private reply");
      await expect(theirs.next("event", 400)).rejects.toThrow();
    });

    it("registers nothing when the client disconnects before the stream is set up", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const before = (await store.getAgentByHandle(a.handle))!;
      const old = new Date(Date.now() - 60_000);
      await store.putAgent({ ...before, lastSeen: old, leaseExpiresAt: new Date(Date.now() + 60_000), idle: false });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const at = new Promise<void>((r) => (reached = r));
      seams().beforeRegister = async () => {
        reached();
        await gate;
      };
      try {
        const ac = new AbortController();
        const req = fetch(base + "/mcp", { ...modernRequest("dev-alice", "events/stream", { name: "directive", arguments: { handle: a.handle } }, 7), signal: ac.signal }).catch(() => undefined);
        await at;
        ac.abort();
        await req;
        await new Promise((r) => setTimeout(r, 100)); // the server sees the socket close
        release();
        await new Promise((r) => setTimeout(r, 450)); // a leaked stream would have heartbeated (150 ms) by now
        expect(streams.size).toBe(0);
        expect(streams.eventsSubscriber(a.id)).toBe(false);
        expect((await store.getAgentByHandle(a.handle))!.lastSeen.getTime()).toBe(old.getTime());
      } finally {
        seams().beforeRegister = undefined;
        release();
      }
    });

    it("holds the per-person cap under a burst of simultaneous streams", async () => {
      seams().beforeRegister = () => new Promise((r) => setTimeout(r, 60));
      try {
        const params = { name: "worker_replied", arguments: {} };
        const burst = await Promise.all(Array.from({ length: MAX_STREAMS_PER_USER + 3 }, () => openStream("dev-alice-orch", params, "/mcp/orchestrator")));
        expect(burst.filter((s) => !s.json)).toHaveLength(MAX_STREAMS_PER_USER);
        expect(burst.filter((s) => s.json?.error?.code === EXHAUSTED)).toHaveLength(3);
        expect(streams.size).toBe(MAX_STREAMS_PER_USER);
      } finally {
        seams().beforeRegister = undefined;
      }
    });

    it("ends at its maximum age with only the final response, so the client reconnects", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      seams().maxStreamMs = 200;
      try {
        const s = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
        await s.next("active");
        // No `terminated`: a client takes that as the end of the subscription, and stops.
        const rest = (await s.rest()) as Array<{ method?: string }>;
        expect(rest.map((m) => m.method)).not.toContain("notifications/events/terminated");
        expect(rest.at(-1)).toMatchObject({ jsonrpc: "2.0", id: 7, result: { resultType: "complete", _meta: { [SUBSCRIPTION]: 7 } } });
      } finally {
        seams().maxStreamMs = undefined;
      }
    });

    it("terminates with access_lost when the token stops authenticating mid-stream", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const s = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      await s.next("active");
      revoked.add("dev-alice");
      try {
        expect((await s.next("terminated")).params.error).toMatchObject({ code: FORBIDDEN, data: { reason: "access_lost" } });
      } finally {
        revoked.delete("dev-alice");
      }
    });

    it("ends without terminated when the token merely runs out mid-stream, so the client reconnects with a fresh one", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const s = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      await s.next("active");
      lapsed.add("dev-alice");
      try {
        const rest = (await s.rest()) as Array<{ method?: string }>;
        expect(rest.map((m) => m.method)).not.toContain("notifications/events/terminated");
        expect(rest.at(-1)).toMatchObject({ id: 7, result: { resultType: "complete" } });
      } finally {
        lapsed.delete("dev-alice");
      }
    });

    it("reports a handle retired because access was revoked as access_lost", async () => {
      const a = await join("dev-alice", `desk${++n}`);
      const s = await openStream("dev-alice", { name: "message_received", arguments: { handle: a.handle } });
      await s.next("active");
      // Access to the repo was revoked on the code host: the hub retires the handle as revoked.
      await store.retireHandle(a.handle, "revoked");
      await store.deleteAgent(a.handle);
      expect((await s.next("terminated")).params.error).toMatchObject({ code: FORBIDDEN, data: { reason: "access_lost" } });
    });

    it("says truncated in active when the stream's cursor points before the oldest entry kept", async () => {
      const t = new Date();
      await store.putMachine({ id: `m_ts${++n}`, userId: alice, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t, lastSeen: t });
      await store.putWorker({ id: `wk_ts${n}`, userId: alice, machineId: `m_ts${n}`, projectKey: "github:101", agentName: `w-${n}`, harness: "claude-code", level: "read", state: "idle", task: "t", reply: "", createdAt: t, updatedAt: t });
      const start = await poll("dev-alice-orch", { name: "worker_replied", cursor: null }, "/mcp/orchestrator");
      await store.addWorkerEvent({ userId: alice, workerId: `wk_ts${n}`, kind: "replied", createdAt: new Date() });
      const first = await poll("dev-alice-orch", { name: "worker_replied", cursor: start.cursor }, "/mcp/orchestrator");
      await store.purgeOrchestration(new Date(Date.now() + 1000));
      await store.addWorkerEvent({ userId: alice, workerId: `wk_ts${n}`, kind: "replied", createdAt: new Date(Date.now() + 2000) });
      const s = await openStream("dev-alice-orch", { name: "worker_replied", arguments: {}, cursor: first.cursor }, "/mcp/orchestrator");
      expect((await s.next("active")).params.truncated).toBe(true);
      expect((await s.next("event")).params.name).toBe("worker_replied");
    });

    it("delivers events to an SDK client by push, resumes over a max-age end without a gap, and ends when the agent leaves", async () => {
      // Kept last: the agent leaves with unread messages, and the hub hands those to its person's next agent.
      const a = await join("dev-alice", `desk${++n}`);
      const b = await join("dev-bob", `bob${n}`);
      const { events } = await connectEvents("dev-alice");
      expect(events.supported).toBe(true);
      seams().maxStreamMs = 300;
      const seen: string[] = [];
      let gaps = 0;
      let failure: { kind?: string } | undefined;
      const sub: EventSubscription = await events.subscribe({ name: "message_received", arguments: { handle: a.handle }, onGap: () => gaps++ });
      expect(sub.deliveryMode).toBe("push");
      const loop = (async () => {
        for await (const e of sub) seen.push(e.data.message_id as string);
      })().catch((e) => (failure = e as { kind?: string }));
      try {
        const m1 = await send(b, a.id, "one");
        await vi.waitFor(() => expect(seen).toEqual([m1.message_id]));
        // The stream reaches its maximum age; the message sent while the client is away arrives once it's back.
        await vi.waitFor(() => expect(streams.size).toBe(0), { timeout: 4000 });
        const m2 = await send(b, a.id, "two");
        await vi.waitFor(() => expect(seen).toEqual([m1.message_id, m2.message_id]), { timeout: 8000 });
        expect(gaps).toBe(0);
      } finally {
        seams().maxStreamMs = undefined;
      }
      await vi.waitFor(() => expect(streams.size).toBe(1), { timeout: 8000 });
      await a.c.callTool({ name: "leave_project", arguments: { handle: a.handle } });
      await loop;
      expect(failure?.kind).toBe("forbidden");
    }, 20_000);

    it("keeps agent and orchestrator events apart", async () => {
      const r = await rpc("/mcp/orchestrator", "dev-alice-orch", "events/poll", { name: "message_received", arguments: { handle: "x" }, cursor: null });
      expect(r.error?.code).toBe(NOT_FOUND);
    });
  });
}

suite("memory", async () => {
  const store = new MemoryStore();
  const feed = new LocalChangeFeed();
  store.onChange = (k) => feed.publish(k);
  return { store, feed, alice: "u-alice", bob: "u-bob", done: async () => {} };
});

const dbUrl = process.env.AGENTHUB_TEST_DATABASE_URL;
if (dbUrl) {
  suite("postgres", async () => {
    const admin = new pg.Pool({ connectionString: dbUrl });
    await admin.query("DROP SCHEMA IF EXISTS events_e2e CASCADE; CREATE SCHEMA events_e2e;");
    await admin.end();
    const pool = new pg.Pool({ connectionString: dbUrl, options: "-c search_path=events_e2e" });
    await migrate(pool);
    const store = new PgStore(pool, new Sealer(Buffer.alloc(32, 1).toString("base64")));
    const alice = await store.createUser("alice", new Date());
    const bob = await store.createUser("bob", new Date());
    await store.putLinkedAccount({ userId: alice.id, instanceId: "github", providerUserId: "alice", accessToken: "gh-token" });
    await store.putLinkedAccount({ userId: bob.id, instanceId: "github", providerUserId: "bob", accessToken: "gh-bob" });
    const feed = new PgChangeFeed(pool);
    await feed.start();
    return { store, feed, alice: alice.id, bob: bob.id, done: () => pool.end() };
  });
}
