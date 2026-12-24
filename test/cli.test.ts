import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readCheckouts } from "../src/cli/checkouts.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileCredentialStore } from "../src/cli/credentials.js";
import { KIMI_BEGIN, hookFile, installHooks, uninstallHooks } from "../src/cli/hooks.js";
import { pathToFileURL } from "node:url";
import { login } from "../src/cli/login.js";
import { hookAgentName, notify, payloadCwd, sessionKey } from "../src/cli/notify.js";
import { legacySettings, settingsCommand } from "../src/cli/settings-command.js";
import { autojoinSetting, autoUpdateSetting, directivesSetting, readSettings, writeSettings } from "../src/cli/settings.js";
import { addPending, claimFile, directivesOn, noteDelivered, wakeSetting } from "../src/cli/wait.js";
import { keepalive, keepaliveFile, stopKeepalive, type KeepaliveTarget } from "../src/cli/keepalive.js";
import { accessToken } from "../src/cli/session.js";
import { launchPolicy } from "../src/cli/workers.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore } from "../src/projects/store.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { DevTokenAuthenticator } from "../src/server/auth.js";
import { enterpriseConfig } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "agenthub-cli-"));
const FAR = Date.now() + 3600e3;

describe("agenthub notify against a hub", () => {
  const store = new MemoryStore();
  const config = enterpriseConfig();
  const registry = new ProviderRegistry(config.instances);
  const auth = new DevTokenAuthenticator(
    JSON.stringify([
      { token: "dev-alice", id: "u-alice", login: "alice", linked: { github: "a" } },
      { token: "dev-bob", id: "u-bob", login: "bob", linked: { github: "b" } },
    ]),
    store,
    { AGENTHUB_DEV_MODE: "1" },
  );
  const joins = new JoinService({
    config,
    registry,
    store,
    clients: () => ({ getRepo: async (_t, path) => (path === "acme/shop" ? { externalId: "101", path, isPublic: false, access: "write" } : null) }),
  });
  const messages = new MessagingService({ store, registry });
  const server = createApp({ config, registry, store, joins, messages, auth });
  let hub = "";
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    hub = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function bobHook() {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-bob", accessExpiresAt: FAR, refreshToken: "unused" });
    let clock = Date.now();
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AGENT_NAME: "reviewer", AGENTHUB_AUTOJOIN: "0" };
    const run = (format: "claude-code" | "codex", payload: Record<string, unknown>) =>
      notify({ format, payload }, { store: creds, env, now: () => clock, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined });
    return { run, tick: (ms: number) => (clock += ms) };
  }

  it("stays off the hub in a worker without a project, whose launcher gives it an empty AGENTHUB_URL", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    // The person's own sign-in is on the machine, and the folder is a checkout of a project on the hub.
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    writeSettings({ hub }, { AGENTHUB_HOME: home });
    let calls = 0;
    const counting = ((...a: Parameters<typeof fetch>) => (calls++, fetch(...a))) as typeof fetch;
    const run = (env: NodeJS.ProcessEnv, hook_event_name: string) =>
      notify({ format: "claude-code", payload: { hook_event_name, session_id: "folder-1" } }, { store: creds, env, fetch: counting, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined });
    const worker = { AGENTHUB_HOME: home, AGENTHUB_URL: "", AGENTHUB_WORKER: "wk_f", AGENTHUB_AGENT_NAME: "w-0000000f" };
    for (const ev of ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"]) expect(await run(worker, ev)).toBe("");
    expect(calls).toBe(0);
    // Even if the person's own settings set AGENTHUB_URL for it, a worker never uses their sign-in.
    let signedCalls = 0;
    const watching = ((url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).has("authorization")) signedCalls++;
      return fetch(url, init);
    }) as typeof fetch;
    const overridden = { ...worker, AGENTHUB_URL: hub };
    for (const ev of ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"]) {
      const out = await notify({ format: "claude-code", payload: { hook_event_name: ev, session_id: "folder-2" } }, { store: creds, env: overridden, fetch: watching, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined });
      expect(out, ev).toBe("");
    }
    expect(signedCalls).toBe(0);
    expect(await accessToken(hub, { store: creds, env: overridden })).toBeUndefined();
    // A worker with its own token for this hub uses it; not for another hub.
    expect(await accessToken(hub, { store: creds, env: { ...overridden, AGENTHUB_WORKER_TOKEN: "ahw_own" } })).toBe("ahw_own");
    expect(await accessToken("https://other.example", { store: creds, env: { ...overridden, AGENTHUB_WORKER_TOKEN: "ahw_own" } })).toBeUndefined();
    // Not a worker: the person's own sign-in, as always.
    expect(await accessToken(hub, { store: creds, env: { AGENTHUB_HOME: home } })).toBe("dev-alice");
    // Without the empty AGENTHUB_URL, a person's session in the same folder reaches the hub with their sign-in.
    const { AGENTHUB_URL: _, AGENTHUB_WORKER: __, ...person } = worker;
    await notify({ format: "claude-code", payload: { hook_event_name: "SessionStart", session_id: "folder-3" } }, { store: creds, env: person, fetch: watching, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined });
    expect(signedCalls).toBeGreaterThan(0);
  });

  it("keeps the session's card current: sets the branch, and reminds the agent of its task", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    let clock = Date.now();
    let branch: string | undefined = "feat/cart";
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AGENT_NAME: "carder", AGENTHUB_AUTOJOIN: "0" };
    const ctx = async (hook_event_name: string) => {
      const out = await notify(
        { format: "claude-code", payload: { hook_event_name } },
        { store: creds, env, now: () => clock, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => branch },
      );
      return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
    };
    const alice = { id: "u-alice", login: "alice" };
    const card = async () => (await messages.agent(alice, handle)).card;

    // Before joining, the hint asks for a card and names the branch.
    expect(await ctx("SessionStart")).toContain('Pass a card with description (what this session is for), task (what it\'s working on), branch "feat/cart" and capabilities');

    const { handle } = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "carder" });
    await messages.onJoined(handle, false);

    // The hook fills in the branch itself, and asks the agent for what only it knows.
    const start = await ctx("SessionStart");
    expect(start).toContain("Agent Hub: your card has no description or task. Call the agenthub update_card tool");
    expect(await card()).toMatchObject({ branch: "feat/cart" });

    // The reminder repeats every ten minutes, not on every tool call.
    clock += 31_000;
    expect(await ctx("PostToolUse")).toBe("");
    clock += 10 * 60_000;
    expect(await ctx("PostToolUse")).toContain("your card has no description or task");

    // A branch switch updates the card and asks whether the task changed too.
    await messages.updateCard(await messages.agent(alice, handle), { description: "Builds the cart", task: "Cart totals" });
    branch = "fix/tax";
    clock += 31_000;
    const switched = await ctx("PostToolUse");
    expect(switched).toContain('you switched to branch "fix/tax", so your card says so now. If your task changed with it');
    expect(switched).not.toContain("has no");
    expect(await card()).toMatchObject({ branch: "fix/tax", task: "Cart totals" });

    // A detached HEAD leaves the branch as it was.
    branch = undefined;
    clock += 31_000;
    await ctx("PostToolUse");
    expect(await card()).toMatchObject({ branch: "fix/tax" });

    // A new prompt may start a new task: at most every 30 minutes, the agent is asked.
    clock += 11_000;
    const prompt = await ctx("UserPromptSubmit");
    expect(prompt).toContain('your card says you\'re working on "Cart totals". If this prompt starts something else, call the agenthub update_card tool');
    clock += 11_000;
    expect(await ctx("UserPromptSubmit")).toBe("");
    clock += 30 * 60_000;
    expect(await ctx("UserPromptSubmit")).toContain("Cart totals");
  });

  it("hints to join, then injects summaries of new messages only, throttled", async () => {
    const bob = bobHook();
    const hint = JSON.parse(await bob.run("claude-code", { hook_event_name: "SessionStart", cwd: "/x" }));
    expect(hint.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(hint.hookSpecificOutput.additionalContext).toContain('join_project tool with remote="git@github.com:acme/shop.git", agent_name="reviewer"');

    const alice = (await joins.join({ id: "u-alice", login: "alice" }, { remote: "github.com/acme/shop", agentName: "main" })).handle;
    const bobJoin = await joins.join({ id: "u-bob", login: "bob" }, { remote: "github.com/acme/shop", agentName: "reviewer" });
    await messages.onJoined(bobJoin.handle, false);
    const aliceAgent = await messages.agent({ id: "u-alice", login: "alice" }, alice);
    await messages.send(aliceAgent, { to: "bob/shop/reviewer", type: "review_request", subject: 'Review\nfeat/cart "now"', body: "SECRET BODY" });

    const out = JSON.parse(await bob.run("claude-code", { hook_event_name: "PostToolUse" }));
    const ctx = out.hookSpecificOutput.additionalContext as string;
    expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(ctx).toContain("Agent Hub (bob/shop/reviewer): 1 new message");
    expect(ctx).toContain('- review_request from alice/shop/main: "Review feat/cart \\"now\\""');
    expect(ctx).not.toContain("SECRET");

    await messages.send(aliceAgent, { to: "bob/shop/reviewer", type: "question", subject: "Second" });
    expect(await bob.run("claude-code", { hook_event_name: "PostToolUse" })).toBe(""); // throttled
    bob.tick(31_000);
    const again = JSON.parse(await bob.run("claude-code", { hook_event_name: "PostToolUse" })).hookSpecificOutput.additionalContext;
    expect(again).toContain("Second");
    expect(again).not.toContain("feat/cart");
    bob.tick(31_000);
    expect(await bob.run("claude-code", { hook_event_name: "PostToolUse" })).toBe("");

    // Codex takes plain text at session start.
    await messages.send(aliceAgent, { to: "bob/shop/reviewer", type: "fyi", subject: "Third" });
    const codexStart = await bob.run("codex", { hook_event_name: "SessionStart" });
    // Session start leads with the agent's handle, for an agent whose context was cleared, then the news.
    expect(codexStart).toMatch(/^Agent Hub: this session is on the hub as bob\/shop\/reviewer\. Its handle for the agenthub tools is ah_/);
    expect(codexStart).toMatch(/\nAgent Hub \(bob\/shop\/reviewer\): 1 new message/);

    // Codex: after tool calls and on prompts, the JSON form (Codex ignores plain stdout after tools).
    await messages.send(aliceAgent, { to: "bob/shop/reviewer", type: "fyi", subject: "Fourth" });
    bob.tick(31_000);
    const codexTool = JSON.parse(await bob.run("codex", { hook_event_name: "PostToolUse" }));
    expect(codexTool.hookSpecificOutput).toMatchObject({ hookEventName: "PostToolUse" });
    expect(codexTool.hookSpecificOutput.additionalContext).toContain("Fourth");
    // Codex rejects plain stdout on Stop, so Stop prints nothing at all.
    expect(await bob.run("codex", { hook_event_name: "Stop" })).toBe("");

    // Stop marks the agent idle.
    await bob.run("claude-code", { hook_event_name: "Stop" });
    const listed = await messages.listAgents(await messages.agent({ id: "u-alice", login: "alice" }, alice), {});
    expect(listed.find((a) => a.agent_id === "bob/shop/reviewer")?.presence).toBe("idle");
  });

  it("stands down on message notices while the harness has an events stream open, but keeps the handle reminder", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-bob", accessExpiresAt: FAR, refreshToken: "unused" });
    let clock = Date.now();
    let subscriber: boolean | undefined = true;
    // The hub in this test has no events registry, so the field is set on its inbox answers.
    const fetchFn: typeof fetch = async (url, init) => {
      const res = await fetch(url, init);
      if (!String(url).includes("/api/inbox")) return res;
      const body = (await res.json()) as Record<string, unknown>;
      if (subscriber === undefined) delete body.events_subscriber;
      else body.events_subscriber = subscriber;
      return new Response(JSON.stringify(body), { status: res.status });
    };
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AGENT_NAME: "evwatch", AGENTHUB_AUTOJOIN: "0" };
    const run = (format: "claude-code" | "codex", payload: Record<string, unknown>) =>
      notify({ format, payload }, { store: creds, env, fetch: fetchFn, now: () => (clock += 60_000), remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined });
    const alice = { id: "u-alice", login: "alice" };
    const a = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "evmain" });
    const j = await joins.join({ id: "u-bob", login: "bob" }, { remote: "github.com/acme/shop", agentName: "evwatch" });
    await messages.onJoined(j.handle, false);
    const sender = await messages.agent(alice, a.handle);

    await messages.send(sender, { to: "bob/shop/evwatch", type: "question", subject: "first question" });
    // The session start still has the handle; the question is the stream's to deliver.
    const start = await run("codex", { hook_event_name: "SessionStart" });
    expect(start).toContain(`Its handle for the agenthub tools is ${j.handle}`);
    expect(start).not.toContain("first question");
    expect(start).not.toContain("new message");
    await messages.send(sender, { to: "bob/shop/evwatch", type: "question", subject: "second question" });
    expect(await run("codex", { hook_event_name: "UserPromptSubmit" })).toBe("");
    // A Stop hook doesn't keep the turn going for it either.
    await messages.send(sender, { to: "bob/shop/evwatch", type: "question", subject: "third question" });
    expect(await run("codex", { hook_event_name: "Stop" })).toBe("");
    expect(await notify({ format: "codex", event: "stop" }, { store: creds, env, fetch: fetchFn, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) })).toBe("");

    // The stream closed, or the hub is older and doesn't say: as today.
    for (const off of [false, undefined]) {
      subscriber = off;
      await messages.send(sender, { to: "bob/shop/evwatch", type: "question", subject: `after ${String(off)}` });
      expect(await run("claude-code", { hook_event_name: "UserPromptSubmit" }), String(off)).toContain(`after ${String(off)}`);
    }
  });

  it("keeps two sessions in one repo apart by their harness session IDs", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    let clock = Date.now();
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AUTOJOIN: "0" };
    const run = (payload: Record<string, unknown>) =>
      notify({ format: "claude-code", payload }, { store: creds, env, now: () => (clock += 60_000), remotes: () => ({ origin: "git@github.com:acme/shop.git" }) });
    const ctx = async (payload: Record<string, unknown>) => {
      const out = await run(payload);
      return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
    };
    const nameFrom = (hint: string) => /agent_name="([^"]+)"/.exec(hint)![1]!;

    // Each session is told its own name at start.
    const hintA = await ctx({ hook_event_name: "SessionStart", session_id: "sess-aaaa" });
    const hintB = await ctx({ hook_event_name: "SessionStart", session_id: "sess-bbbb" });
    expect(hintA).toContain("Use exactly that agent_name");
    const [a, b] = [nameFrom(hintA), nameFrom(hintB)];
    expect(a).toMatch(/^s-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    expect(nameFrom(await ctx({ hook_event_name: "SessionStart", session_id: "sess-aaaa" }))).toBe(a); // stable

    const alice = { id: "u-alice", login: "alice" };
    const ja = await joins.join(alice, { remote: "github.com/acme/shop", agentName: a });
    const jb = await joins.join(alice, { remote: "github.com/acme/shop", agentName: b });
    await messages.onJoined(ja.handle, false);
    await messages.onJoined(jb.handle, false);
    const bob = (await joins.join({ id: "u-bob", login: "bob" }, { remote: "github.com/acme/shop", agentName: "pinger" })).handle;
    const bobAgent = await messages.agent({ id: "u-bob", login: "bob" }, bob);
    await messages.send(bobAgent, { to: `alice/shop/${a}`, type: "question", subject: "For A only" });

    // B was active last, but A's hook still reports A's inbox, and B's shows nothing of it.
    await messages.agent(alice, jb.handle);
    expect(await ctx({ hook_event_name: "PostToolUse", session_id: "sess-bbbb" })).not.toContain("For A only");
    expect(await ctx({ hook_event_name: "PostToolUse", session_id: "sess-aaaa" })).toContain(`Agent Hub (alice/shop/${a}): 1 new message`);

    // Ending session A leaves B online.
    await run({ hook_event_name: "SessionEnd", session_id: "sess-aaaa" });
    const listed = await messages.listAgents(bobAgent, {});
    expect(listed.find((x) => x.agent_id === `alice/shop/${a}`)).toBeUndefined();
    expect(listed.find((x) => x.agent_id === `alice/shop/${b}`)).toBeDefined();
  });

  it("tells an auto-joined session to leave any agent it joined itself earlier", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const deps = {
      store: creds,
      env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub },
      remotes: () => ({ origin: "git@github.com:acme/shop.git" }),
      branch: () => "feat/auto",
      parents: () => [4242],
      startKeepalive: () => {},
    };
    // A harness whose hooks run late: the agent joined itself first, from the MCP instructions.
    const alice = { id: "u-alice", login: "alice" };
    const self = await joins.join(alice, { remote: "github.com/acme/shop" });
    const out = await notify({ format: "claude-code", payload: { hook_event_name: "SessionStart", session_id: "late-1", source: "startup" } }, deps);
    const text = JSON.parse(out).hookSpecificOutput.additionalContext as string;
    expect(text).toMatch(/handle for the agenthub tools is ah_/);
    expect(text).toContain("If you joined this project yourself earlier in this session under a different handle, call leave_project with that other handle (never the one above)");
    // Following the notice and the MCP instructions together leaves the session as one agent, the hooks'.
    const hooks = /handle for the agenthub tools is (ah_\S+?):/.exec(text)![1]!;
    expect(hooks).not.toBe(self.handle);
    await messages.leave(await messages.agent(alice, self.handle));
    const kept = await messages.agent(alice, hooks);
    expect(kept.agentId).toBe(`alice/shop/${hookAgentName({ session_id: "late-1" }, {})}`);
    const listed = (await messages.listAgents(kept, {})).map((a) => a.agent_id);
    expect(listed).toContain(kept.agentId);
    expect(listed).not.toContain(self.agentId);
    // Not on a resumed or compacted session, where the earlier handle is the hook's own.
    for (const source of ["resume", "compact"]) {
      const again = await notify({ format: "claude-code", payload: { hook_event_name: "SessionStart", session_id: "late-1", source } }, deps);
      expect(JSON.parse(again).hookSpecificOutput.additionalContext).not.toContain("leave_project");
    }
  });

  it("leaves the rename sentence out of a join_project notice that names no agent", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const deps = {
      store: creds,
      env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AUTOJOIN: "off" },
      remotes: () => ({ origin: "git@github.com:acme/shop.git" }),
      branch: () => "feat/auto",
      parents: () => [4242],
      startKeepalive: () => {},
    };
    const nameless = await notify({ format: "claude-code", payload: { hook_event_name: "SessionStart" } }, deps);
    expect(JSON.parse(nameless).hookSpecificOutput.additionalContext).not.toContain("pass your current handle");
  });

  it("asks a session that already joined to keep its handle when switching to the hooks' name", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const deps = {
      store: creds,
      env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AUTOJOIN: "off" },
      remotes: () => ({ origin: "git@github.com:acme/shop.git" }),
      branch: () => "feat/auto",
      parents: () => [4242],
      startKeepalive: () => {},
    };
    const name = hookAgentName({ session_id: "late-2" }, {})!;
    const out = await notify({ format: "claude-code", payload: { hook_event_name: "SessionStart", session_id: "late-2", source: "startup" } }, deps);
    const text = JSON.parse(out).hookSpecificOutput.additionalContext as string;
    expect(text).toContain(`agent_name="${name}"`);
    expect(text).toContain("If you already joined this project in this session, pass your current handle as handle");
  });

  it("joins for a session when it starts, gives the agent its handle, and gives it again after a summary", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const started: KeepaliveTarget[] = [];
    const deps = {
      store: creds,
      env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub },
      remotes: () => ({ origin: "git@github.com:acme/shop.git" }),
      branch: () => "feat/auto",
      parents: () => [4242],
      startKeepalive: (t: KeepaliveTarget) => started.push(t),
    };
    const ctx = async (payload: Record<string, unknown>, d: typeof deps = deps) => {
      const out = await notify({ format: "claude-code", payload }, d);
      return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
    };
    const name = hookAgentName({ session_id: "auto-1" }, {})!;
    const first = await ctx({ hook_event_name: "SessionStart", session_id: "auto-1", source: "startup" });
    const handle = /handle for the agenthub tools is (ah_\S+?):/.exec(first)![1]!;
    expect(first).toContain(`this session joined github.com/acme/shop as alice/shop/${name}`);
    expect(first).toContain(`Don't call join_project again; if something asks you to, use exactly agent_name="${name}" and this handle`);
    expect(first).toContain("Fill in your card now: call the agenthub update_card tool with description, task, capabilities");
    expect(first).not.toContain("join_project tool with remote");
    const agent = await messages.agent({ id: "u-alice", login: "alice" }, handle);
    expect(agent.card).toMatchObject({ branch: "feat/auto", harness: "claude-code" });
    expect(started.map((t) => t.who.agent_name)).toEqual([name]);

    // After a summary (SessionStart again, source compact), the same agent and handle, without joining again.
    const again = await ctx({ hook_event_name: "SessionStart", session_id: "auto-1", source: "compact" });
    expect(again).toContain(`this session is on the hub as alice/shop/${name}. Its handle for the agenthub tools is ${handle}`);
    expect((await messages.agent({ id: "u-alice", login: "alice" }, handle)).agentId).toBe(`alice/shop/${name}`); // still valid
    // Later events don't repeat the handle...
    expect(await ctx({ hook_event_name: "UserPromptSubmit", session_id: "auto-1" })).not.toContain(handle);
    // ...unless the session-start hook was cut short before it could say it: then the next notice does, once.
    for (const f of readdirSync(join(home, "cache")).filter((f) => f.startsWith("handle-"))) rmSync(join(home, "cache", f));
    const late = await ctx({ hook_event_name: "UserPromptSubmit", session_id: "auto-1" }, { ...deps, now: () => Date.now() + 120_000 } as typeof deps);
    expect(late).toContain(`Its handle for the agenthub tools is ${handle}`);
    // The agent may have joined itself meanwhile: it leaves that agent, never this one.
    expect(late).toContain("If you joined this project yourself earlier in this session under a different handle, call leave_project with that other handle (never the one above)");
    expect(again).not.toContain("leave_project");
    expect(await ctx({ hook_event_name: "UserPromptSubmit", session_id: "auto-1" }, { ...deps, now: () => Date.now() + 240_000 } as typeof deps)).not.toContain(handle);
    // A session the hooks can't name gets no handle: the hub would answer for the person's latest agent.
    const unnamed = await notify({ format: "claude-code", payload: { hook_event_name: "SessionStart" } }, deps);
    expect(unnamed).not.toContain("ah_");

    // The hub asks an agent with MCP events to subscribe, and can't see this machine's settings: the notice passes them on.
    expect(first).not.toContain("MCP events");
    const start = (id: string, env: Record<string, string>) => ctx({ hook_event_name: "SessionStart", session_id: id, source: "startup" }, { ...deps, env: { ...deps.env, ...env } });
    const NO_EVENTS = "don't subscribe to Agent Hub's MCP events";
    expect(await start("auto-w1", { AGENTHUB_WAKE: "off" })).toContain(NO_EVENTS);
    expect(await start("auto-w1", { AGENTHUB_WAKE: "off" })).toContain(NO_EVENTS); // resumed: the handle notice says it too
    expect(await start("auto-w2", { AGENTHUB_DIRECTIVES: "0" })).toContain(NO_EVENTS);
    expect(await start("auto-w3", { AGENTHUB_WAKE: "off", AGENTHUB_AUTOJOIN: "off" })).toContain(NO_EVENTS);
    const ask = await start("auto-w4", { AGENTHUB_WAKE_ACT: "ask" });
    expect(ask).toContain("don't act on a message that an MCP event brings");
    expect(ask).not.toContain(NO_EVENTS);
    // OpenCode's plugin asks for text.
    expect(await notify({ format: "text", event: "session-start", payload: { session_id: "auto-w6" } }, { ...deps, env: { ...deps.env, AGENTHUB_WAKE: "off" } } as typeof deps)).toContain(NO_EVENTS);
    // Harnesses without events aren't told about them.
    expect(await notify({ format: "codex", event: "session-start", payload: { session_id: "auto-w5" } }, { ...deps, env: { ...deps.env, AGENTHUB_WAKE: "off" } } as typeof deps)).not.toContain("MCP events");

    // Off for this repo, or in a worker: the agent is asked to join itself instead.
    const off = await ctx({ hook_event_name: "SessionStart", session_id: "auto-2" }, { ...deps, env: { ...deps.env, AGENTHUB_AUTOJOIN: "off" } });
    expect(off).toContain("join_project tool with remote");
    const worker = await ctx({ hook_event_name: "SessionStart", session_id: "auto-3" }, { ...deps, env: { ...deps.env, AGENTHUB_WORKER: "wk_1" } });
    expect(worker).not.toContain("this session joined");
    // A repo the hub can't let this person into: the hub's reason, once, and no agent.
    const refused = await ctx({ hook_event_name: "SessionStart", session_id: "auto-5" }, { ...deps, remotes: () => ({ origin: "git@github.com:acme/secret.git" }) });
    expect(refused).toMatch(/^Agent Hub: couldn't join this project for the session: github\.com\/acme\/secret doesn't exist or you can't see it/);
    // Not linked to that code host: the hub's reason, with where to link it.
    const unlinked = await ctx({ hook_event_name: "SessionStart", session_id: "auto-6" }, { ...deps, remotes: () => ({ origin: "git@github.acme.com:team/api.git" }) });
    expect(unlinked).toMatch(/couldn't join this project for the session: link your .+ account to join github\.acme\.com\/team\/api\. Ask the user to open https:\/\/hub\.example\.com\/settings\/linked-accounts\/acme-ghes, then start a new session\./);
    // An older hub without auto-join: the same hint.
    const old = await notify(
      { format: "claude-code", payload: { hook_event_name: "SessionStart", session_id: "auto-4" } },
      { ...deps, fetch: (async (url: string, init?: RequestInit) => (String(url).includes("/api/join") ? new Response('{"error":"NOT_FOUND"}', { status: 404 }) : fetch(url, init))) as typeof fetch },
    );
    expect(JSON.parse(old).hookSpecificOutput.additionalContext).toContain("join_project tool with remote");
  });

  it("reminds a session of requests it saw but didn't answer, at start and every 30 minutes, until they're answered", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    // The clock runs on for hours here, past a normal token's life.
    creds.set({ hub, accessToken: "dev-bob", accessExpiresAt: Date.now() + 365 * 24 * 3600e3, refreshToken: "unused" });
    let clock = Date.now();
    const deps = { store: creds, env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AGENT_NAME: "answerer", AGENTHUB_AUTOJOIN: "0" }, now: () => clock, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined };
    const ctx = async (hook_event_name: string) => {
      const out = await notify({ format: "claude-code", payload: { hook_event_name } }, deps);
      return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
    };
    const bob = { id: "u-bob", login: "bob" };
    const r = await joins.join(bob, { remote: "github.com/acme/shop", agentName: "answerer", card: { description: "d", task: "t", capabilities: ["x"] } });
    await messages.onJoined(r.handle, false);
    const asker = (await joins.join({ id: "u-alice", login: "alice" }, { remote: "github.com/acme/shop", agentName: "asker" })).handle;
    const q = (await messages.send(await messages.agent({ id: "u-alice", login: "alice" }, asker), { to: "bob/shop/answerer", type: "question", subject: "Which tax table?" })).message;

    // Seen once as new...
    expect(await ctx("UserPromptSubmit")).toContain("1 new message");
    // ...then check_inbox still marks it, and so does the next session start.
    const inbox = await messages.inbox(await messages.agent(bob, r.handle));
    expect(inbox.messages.find((m) => m.id === q.id)).toMatchObject({ new: false, open_request: "unclaimed" });
    expect(inbox.requests_waiting).toMatchObject({ count: 1, note: expect.stringContaining("claim and complete it, or decline it") });
    clock += 60_000;
    const start = await ctx("SessionStart");
    expect(start).toContain("Agent Hub (bob/shop/answerer): 1 request you've seen still waits for an answer");
    expect(start).toContain(`question from alice/shop/asker: "Which tax table?" [${q.id}, waiting since ${q.createdAt.toISOString().slice(0, 10)}, claim it to read and act]`);
    // Not on every prompt: every 30 minutes at most.
    clock += 11_000;
    expect(await ctx("UserPromptSubmit")).not.toContain("still waits");
    clock += 30 * 60_000;
    expect(await ctx("UserPromptSubmit")).toContain("still waits");
    // Claimed: it says so. Completed: no more reminders.
    const me = await messages.agent(bob, r.handle);
    await messages.claim(me, q.id);
    clock += 31 * 60_000;
    clock += 31 * 60_000;
    expect(await ctx("UserPromptSubmit")).toContain("you claimed it: complete it");
    await messages.complete(await messages.agent(bob, r.handle), q.id, "Table B");
    clock += 31 * 60_000;
    expect(await ctx("UserPromptSubmit")).not.toContain("still waits");
  });

  it("records the session's checkout at session start, for agenthub launcher", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const deps = { store: creds, env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub }, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), repoRoot: () => home };
    await notify({ format: "claude-code", event: "post-tool", payload: { session_id: "s1", cwd: home } }, deps);
    expect(readCheckouts({ AGENTHUB_HOME: home })).toEqual({});
    await notify({ format: "claude-code", event: "session-start", payload: { session_id: "s1", cwd: home } }, deps);
    expect(readCheckouts({ AGENTHUB_HOME: home })["git@github.com:acme/shop.git"]?.paths).toEqual([home]);
    // Not for a repo that isn't on the hub.
    await notify({ format: "claude-code", event: "session-start", payload: { session_id: "s2", cwd: home } }, { ...deps, remotes: () => ({ origin: "git@example.org:x/y.git" }) });
    expect(Object.keys(readCheckouts({ AGENTHUB_HOME: home }))).toEqual(["git@github.com:acme/shop.git"]);
  });

  it("speaks Copilot CLI's format, naming the agent from its camelCase sessionId", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const out = await notify(
      { format: "copilot", event: "session-start", payload: { sessionId: "copilot-sess", cwd: "/x", source: "startup" } },
      { store: creds, env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AUTOJOIN: "0" }, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) },
    );
    const parsed = JSON.parse(out) as { additionalContext: string };
    expect(Object.keys(parsed)).toEqual(["additionalContext"]);
    const name = hookAgentName({ session_id: "copilot-sess" }, {});
    expect(name).toBe(hookAgentName({ sessionId: "copilot-sess" }, {}));
    expect(parsed.additionalContext).toContain(`agent_name="${name}"`);
  });

  it("gives Crush the session-start notice at a session's first tool call, as context", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const deps = { store: creds, env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AUTOJOIN: "0" }, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) };
    const first = await notify({ format: "crush", event: "post-tool", payload: { session_id: "crush-1", cwd: "/x" } }, deps);
    expect(JSON.parse(first).context).toContain("join_project");
    expect(await notify({ format: "crush", event: "post-tool", payload: { session_id: "crush-1", cwd: "/x" } }, deps)).toBe("");
  });

  it("asks the hub for directives unless they're off for this repo (agenthub settings directives off --project)", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-alice", accessExpiresAt: FAR, refreshToken: "unused" });
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AGENT_NAME: "director", AGENTHUB_AUTOJOIN: "0" };
    const asked: string[] = [];
    const fetchSpy = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/api/inbox")) asked.push(String(url));
      return fetch(url, init);
    }) as typeof fetch;
    const start = () =>
      notify({ format: "claude-code", payload: { hook_event_name: "SessionStart", session_id: `s-${asked.length}` } }, { store: creds, env, fetch: fetchSpy, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) });
    await start();
    expect(asked.pop()).toContain("directives=1");
    // Off for another repo only: still asked here.
    writeFileSync(join(home, "config.json"), JSON.stringify({ directives_projects: { "github.com/acme/other": "off" } }));
    await start();
    expect(asked.pop()).toContain("directives=1");
    // Off for this repo, even with them on for every repo.
    writeFileSync(join(home, "config.json"), JSON.stringify({ directives: "on", directives_projects: { "github.com/acme/shop": "off" } }));
    await start();
    expect(asked.pop()).not.toContain("directives=1");
  });

  it("keeps a Claude Code subagent's tool calls away from the main session's messages and directives", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub: "http://hub.test", accessToken: "t", accessExpiresAt: FAR, refreshToken: "r" });
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: "http://hub.test" };
    const calls: string[] = [];
    // A hub that hands a directive over once, as the real one does.
    let queued = [{ id: "dir_1", text: "Run the migration", sent_at: "" }];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/providers") return Response.json({ providers: [{ canonicalBase: "github.com", remoteAliases: [] }] });
      calls.push(`${path} ${String(init?.body ?? "")}`);
      if (path !== "/api/inbox") return Response.json({});
      const directives = queued;
      queued = [];
      return Response.json({ agent_id: "a/x", messages: [], events: [], directives });
    }) as typeof fetch;
    const deps = { store: creds, env, fetch: fetchFn, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined };
    const run = (payload: Record<string, unknown>) => notify({ format: "claude-code", payload: { session_id: "S", ...payload } }, deps);
    const claim = claimFile(env, sessionKey("http://hub.test", "git@github.com:acme/shop.git", hookAgentName({ session_id: "S" }, {})));
    mkdirSync(join(home, "cache"), { recursive: true });
    writeFileSync(claim, "{}");

    expect(await run({ hook_event_name: "PostToolUse", agent_id: "sub_1", agent_type: "Explore" })).toBe("");
    expect(calls).toEqual([]);
    // Nor does it end the wait of a main session that went idle meanwhile.
    expect(existsSync(claim)).toBe(true);
    // The main session's next tool call gets it, with no wait for the 30-second throttle. A session started with
    // --agent has an agent_type but no agent_id: it's the main session.
    expect(await run({ hook_event_name: "PostToolUse", agent_type: "reviewer" })).toContain("Run the migration");
    expect(existsSync(claim)).toBe(false);
  });

  it("answers a directive with the reply of the turn that did it, and tries again when the hub couldn't take it", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub: "http://hub.test", accessToken: "t", accessExpiresAt: FAR, refreshToken: "r" });
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: "http://hub.test" };
    const key = sessionKey("http://hub.test", "git@github.com:acme/shop.git", hookAgentName({ session_id: "S" }, {}));
    const replies: string[] = [];
    let status = 200;
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/providers") return Response.json({ providers: [{ canonicalBase: "github.com", remoteAliases: [] }] });
      if (path === "/api/directive-reply") {
        const b = JSON.parse(String(init!.body)) as { directive_id: string; reply: string };
        replies.push(`${b.directive_id}: ${b.reply}`);
        return Response.json({}, { status });
      }
      return Response.json({ agent_id: "a/x", messages: [], events: [] });
    }) as typeof fetch;
    let clock = 1_000_000;
    const stop = (reply: string, startedAt = clock) =>
      notify({ format: "claude-code", payload: { hook_event_name: "Stop", session_id: "S", last_assistant_message: reply } }, { store: creds, env, fetch: fetchFn, now: () => clock, startedAt, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) });
    const deliver = (id: string) => noteDelivered(env, key, [{ id, text: "x", sent_at: "" }], clock);

    // Claude Code starts `agenthub wait` with this hook: it may take a queued directive before the hook gets here.
    const started = clock;
    clock += 200;
    deliver("dir_1");
    await stop("the turn before", started);
    expect(replies).toEqual([]);
    // The turn it started ends while the hub is down. The next turn's reply isn't the answer, this one is.
    clock += 60_000;
    status = 503;
    await stop("migrated");
    status = 200;
    clock += 60_000;
    deliver("dir_2");
    clock += 1000;
    await stop("second answer");
    expect(replies).toEqual(["dir_1: migrated", "dir_1: migrated", "dir_2: second answer"]);
    // Answered once; and a hub that doesn't know the directive isn't asked again.
    await stop("later");
    expect(replies).toHaveLength(3);
    deliver("dir_3");
    status = 404;
    await stop("third");
    await stop("later still");
    expect(replies.slice(3)).toEqual(["dir_3: third"]);
  });

  it("shows a request its waiter kept once, not also as one that still waits", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub: "http://hub.test", accessToken: "t", accessExpiresAt: FAR, refreshToken: "r" });
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: "http://hub.test" };
    const request = (id: string) => ({ id, type: "question", from: "alice/x", subject: id, priority: "normal", claimable: true, open_request: "waiting" });
    // Both were seen, m1 only by a waiter that didn't wake the agent for it (waking is off).
    const inbox = { agent_id: "a/x", messages: [{ ...request("m1"), new: false }, { ...request("m2"), new: false }], events: [] };
    addPending(env, sessionKey("http://hub.test", "git@github.com:acme/shop.git", hookAgentName({ session_id: "S" }, {})), { agent_id: "a/x", messages: [{ ...request("m1"), new: true }], events: [] });
    const fetchFn = (async (url: string | URL | Request) =>
      Response.json(String(url).endsWith("/api/providers") ? { providers: [{ canonicalBase: "github.com", remoteAliases: [] }] } : inbox)) as typeof fetch;
    const out = await notify({ format: "text", event: "prompt", payload: { session_id: "S" } }, { store: creds, env, fetch: fetchFn, remotes: () => ({ origin: "git@github.com:acme/shop.git" }), branch: () => undefined });
    expect(out.match(/\[m1/g)).toHaveLength(1);
    expect(out).toContain("1 new message");
    expect(out).toContain("1 request you've seen still waits");
    expect(out.match(/\[m2/g)).toHaveLength(1);
  });

  // Again if it fails: the hook gives git a second, which a busy machine can exceed, and then it stays silent.
  it("does nothing with a hook's payload that never arrived whole, but waits a little for a slow one", { timeout: 30_000, retry: 2 }, async () => {
    const home = tmp();
    const repo = tmp();
    spawnSync("git", ["init", "-q", repo]);
    spawnSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/shop.git"]);
    const asked: string[] = [];
    const fake = createServer((req, res) => {
      asked.push(req.url!);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url!.endsWith("/api/providers") ? { providers: [{ canonicalBase: "github.com", remoteAliases: [] }] } : { agent_id: "a/x", messages: [], events: [] }));
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    new FileCredentialStore(home).set({ hub: url, accessToken: "t", accessExpiresAt: FAR, refreshToken: "r" });
    const env = { PATH: process.env.PATH, HOME: home, AGENTHUB_HOME: home, AGENTHUB_URL: url, AGENTHUB_CREDENTIAL_STORE: "file", AGENTHUB_KEEPALIVE: "0", AGENTHUB_NO_UPDATE_CHECK: "1" };
    /** Runs the hook, sending the payload's end after `delay` ms, or never. */
    const run = async (delay?: number) => {
      asked.length = 0;
      rmSync(join(home, "cache"), { recursive: true, force: true });
      const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "src", "cli", "index.ts"), "notify", "--format", "claude-code"], { env, cwd: join(import.meta.dirname, ".."), stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.on("error", () => {});
      const payload = JSON.stringify({ session_id: "S", cwd: repo, hook_event_name: "PostToolUse" });
      child.stdin.write(payload.slice(0, -5));
      if (delay !== undefined) setTimeout(() => child.stdin.end(payload.slice(-5)), delay);
      const code = await new Promise((r) => child.on("exit", r));
      return { code, inbox: asked.filter((u) => u.startsWith("/api/inbox")) };
    };
    try {
      const slow = await run(1200); // starting tsx takes part of this
      expect(slow.code).toBe(0);
      expect(slow.inbox).toHaveLength(1);
      expect(slow.inbox[0]).toContain(`agent_name=${hookAgentName({ session_id: "S" }, {})}`);
      // Asking without the session's name would read, and mark as seen, another session's messages.
      expect(await run()).toEqual({ code: 0, inbox: [] });
    } finally {
      await new Promise((r) => fake.close(r));
    }
  });

  it("stays silent off the hub, when signed out, and on errors", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub };
    const base = { store: creds, env };
    expect(await notify({ format: "claude-code", event: "post-tool" }, { ...base, remotes: () => ({ origin: "git@example.org:x/y.git" }) })).toBe("");
    expect(await notify({ format: "claude-code", event: "post-tool" }, { ...base, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) })).toBe("");
    const signedOut = await notify({ format: "text", event: "session-start" }, { ...base, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) });
    expect(signedOut).toContain("agenthub login");
    const broken = await notify(
      { format: "text", event: "session-start" },
      { store: creds, env: { AGENTHUB_HOME: tmp(), AGENTHUB_URL: "http://127.0.0.1:1" }, remotes: () => ({ origin: "git@github.com:acme/shop.git" }) },
    );
    expect(broken).toBe("");
  });

  it("keeps a session's agent online with a keepalive until its harness exits", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-bob", accessExpiresAt: FAR, refreshToken: "unused" });
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AGENT_NAME: "keeper", AGENTHUB_AUTOJOIN: "0" };
    const bob = { id: "u-bob", login: "bob" };
    const started: KeepaliveTarget[] = [];
    const deps = {
      store: creds,
      env,
      remotes: () => ({ origin: "git@github.com:acme/shop.git" }),
      branch: () => undefined,
      parents: () => [4242, 4241],
      startKeepalive: (t: KeepaliveTarget) => started.push(t),
    };

    // Not on the hub yet: no keepalive.
    await notify({ format: "claude-code", payload: { hook_event_name: "SessionStart" } }, deps);
    expect(started).toEqual([]);
    const r = await joins.join(bob, { remote: "git@github.com:acme/shop.git", agentName: "keeper", card: { description: "d", task: "t" } });
    await messages.onJoined(r.handle, r.replacedPrevious);
    await notify({ format: "claude-code", payload: { hook_event_name: "UserPromptSubmit" } }, deps);
    expect(started.map((t) => [t.who.agent_name, t.ancestors])).toEqual([["keeper", [4242, 4241]]]);

    // The shell in between (4242) is gone; the harness (4241) runs for three beats, then exits.
    let clock = Date.now();
    let beats = 0;
    const alive = (pid: number) => pid === 4241 && beats < 3;

    const seen: Array<string | undefined> = [];
    const fetchSpy: typeof fetch = async (url, init) => {
      const res = await fetch(url, init);
      if (String(url).endsWith("/api/session")) {
        beats++;
        seen.push(((await res.clone().json()) as { presence: string }).presence);
      }
      return res;
    };
    await messages.setPresence((await store.getAgentByHandle(r.handle))!, "idle");
    await keepalive(started[0]!, { store: creds, env, fetch: fetchSpy, now: () => clock, sleep: async (ms) => void (clock += ms), alive });
    expect(beats).toBe(3);
    // Each beat kept it online without making it active.
    expect(seen).toEqual(["idle", "idle", "idle"]);
    // The harness exited, so the keepalive took the agent offline and released its claim.
    expect(await store.getAgentByHandle(r.handle)).toBeUndefined();
    expect(existsSync(keepaliveFile(env, started[0]!.key))).toBe(false);

  });

  it("starts the keepalive last, so it can't take the hook's own shell for the harness", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub: "http://hub.test", accessToken: "t", accessExpiresAt: FAR, refreshToken: "r" });
    const order: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/providers") return Response.json({ providers: [{ canonicalBase: "github.com", remoteAliases: [] }] });
      // Setting the branch on the card takes the hub a while, and so does the check for a newer version.
      if (path === "/api/card" || path === "/latest") await new Promise((r) => setTimeout(r, 50));
      order.push(path);
      return path === "/latest" ? new Response("v0.0.1") : Response.json({ agent_id: "a/x", messages: [], events: [], card: { branch: "old" } });
    }) as typeof fetch;
    await notify(
      { format: "text", event: "session-start", payload: { session_id: "S" } },
      { store: creds, env: { AGENTHUB_HOME: home, AGENTHUB_URL: "http://hub.test" }, fetch: fetchFn, version: "0.1.0", remotes: () => ({ origin: "git@github.com:acme/shop.git" }), repoRoot: () => undefined, branch: () => "new", parents: () => [1234], startKeepalive: () => order.push("keepalive") },
    );
    expect(order).toContain("/api/card");
    expect(order).toContain("/latest");
    expect(order.at(-1)).toBe("keepalive");
    expect(order.filter((o) => o === "keepalive")).toHaveLength(1);
  });

  it("keeps beating while an events stream is open, and takes the agent offline when the harness exits after it closes", async () => {
    const home = tmp();
    const env = { AGENTHUB_HOME: home };
    const creds = new FileCredentialStore(home);
    creds.set({ hub: "http://hub.test", accessToken: "t", accessExpiresAt: FAR, refreshToken: "r" });
    const target: KeepaliveTarget = { key: "k2", hub: "http://hub.test", who: { project: "x" }, ancestors: [99999] };
    const run = async (answers: Array<Record<string, unknown>>, beats: number) => {
      const paths: string[] = [];
      let calls = 0;
      let clock = 0;
      await keepalive(target, {
        store: creds,
        env,
        fetch: async (url) => {
          paths.push(new URL(String(url)).pathname);
          return new Response(JSON.stringify(answers[Math.min(calls++, answers.length - 1)]));
        },
        sleep: async (ms) => void (clock += ms),
        now: () => clock,
        alive: () => calls < beats,
      });
      return paths;
    };
    // The hub says a stream is open, then that it closed: it never stops because of the stream, and still ends with offline.
    const paths = await run([{ presence: "idle", events_subscriber: true }, { presence: "idle", events_subscriber: true }, { presence: "idle", events_subscriber: false }], 4);
    expect(paths.filter((p) => p === "/api/session").length).toBeGreaterThan(2);
    expect(paths.at(-1)).toBe("/api/presence");
    expect(existsSync(keepaliveFile(env, "k2"))).toBe(false);
    expect((await run([{ presence: "idle" }], 3)).filter((p) => p === "/api/session").length).toBeGreaterThan(2);
  });

  it("stops the keepalive at session end and when it can't find the harness", async () => {
    const home = tmp();
    const env = { AGENTHUB_HOME: home };
    const target: KeepaliveTarget = { key: "k1", hub: "http://127.0.0.1:1", who: { project: "x" }, ancestors: [99999] };
    let calls = 0;
    await keepalive(target, { store: new FileCredentialStore(home), env, fetch: async () => (calls++, new Response()), sleep: async () => {}, alive: () => false });
    expect(calls).toBe(0);
    expect(existsSync(keepaliveFile(env, "k1"))).toBe(false);

    // A claim another keepalive took over, or one the SessionEnd hook removed, stops it.
    let n = 0;
    const sleep = async () => {
      if (++n === 2) stopKeepalive(env, "k1");
    };
    await keepalive(target, { store: new FileCredentialStore(home), env, fetch: async () => new Response("{}"), sleep, alive: () => true, now: () => n * 1000 });
    expect(n).toBe(2);
  });
});

describe("agenthub login and token refresh", () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("runs the device flow, backing off on slow_down", async () => {
    const creds = new FileCredentialStore(tmp());
    const polls = ["authorization_pending", "slow_down", "ok"];
    const waits: number[] = [];
    let t = 0;
    await login("https://hub.test", {
      store: creds,
      print: () => {},
      openBrowser: () => {},
      now: () => t,
      sleep: async (ms) => {
        waits.push(ms);
        t += ms;
      },
      fetch: (async (url: string) => {
        if (url.endsWith("/oauth/device_authorization")) {
          return json(200, { device_code: "dc", user_code: "BCDF-GHJK", verification_uri: "https://hub.test/device", expires_in: 600, interval: 5 });
        }
        const next = polls.shift();
        return next === "ok" ? json(200, { access_token: "aha_1", refresh_token: "ahr_1", expires_in: 3600 }) : json(400, { error: next });
      }) as typeof fetch,
    });
    expect(waits).toEqual([5000, 5000, 10000]);
    expect(creds.get("https://hub.test")).toMatchObject({ accessToken: "aha_1", refreshToken: "ahr_1", accessExpiresAt: 20000 + 3600e3 });
  });

  it("gives a worker's hooks the worker's own token, for its launcher's hub only", async () => {
    const creds = new FileCredentialStore(tmp());
    creds.set({ hub: "https://other.test", accessToken: "aha_person", accessExpiresAt: Date.now() + 3600e3, refreshToken: "r" });
    const env = { AGENTHUB_HOME: tmp(), AGENTHUB_URL: "https://hub.test/", AGENTHUB_WORKER_TOKEN: "ahw_worker" };
    expect(await accessToken("https://hub.test", { store: creds, env })).toBe("ahw_worker");
    // Another hub, or the launcher's own credential: never the worker's token.
    expect(await accessToken("https://other.test", { store: creds, env })).toBe("aha_person");
    expect(await accessToken("https://hub.test", { store: creds, env }, "launcher:https://hub.test")).toBeUndefined();
  });

  it("refreshes once across parallel hook processes, and forgets revoked sessions", async () => {
    const home = tmp();
    const creds = new FileCredentialStore(home);
    creds.set({ hub: "https://hub.test", accessToken: "old", accessExpiresAt: 0, refreshToken: "ahr_old" });
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 50));
      return json(200, { access_token: "new", refresh_token: "ahr_new", expires_in: 3600 });
    }) as unknown as typeof fetch;
    const deps = { store: creds, fetch: fetchFn, env: { AGENTHUB_HOME: home }, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms / 10)) };
    const tokens = await Promise.all([accessToken("https://hub.test", deps), accessToken("https://hub.test", deps), accessToken("https://hub.test", deps)]);
    expect(tokens).toEqual(["new", "new", "new"]);
    expect(calls).toBe(1);

    creds.set({ hub: "https://hub.test", accessToken: "x", accessExpiresAt: 0, refreshToken: "ahr_revoked" });
    const revoked = (async () => json(400, { error: "invalid_grant" })) as unknown as typeof fetch;
    expect(await accessToken("https://hub.test", { ...deps, fetch: revoked })).toBeUndefined();
    expect(creds.get("https://hub.test")).toBeUndefined();
  });

  it("keeps the credentials file private", async () => {
    const home = tmp();
    new FileCredentialStore(home).set({ hub: "h", accessToken: "a", accessExpiresAt: 0, refreshToken: "r" });
    expect(statSync(join(home, "credentials.json")).mode & 0o777).toBe(0o600);
  });
});

describe("agenthub hooks install", () => {
  it("recognises its own hooks however the binary is named, and only those", () => {
    const dir = tmp();
    const file = join(dir, "settings.json");
    const ours = ["agenthub notify --format codex", "/usr/local/bin/agenthub notify", "C:\\Tools\\agenthub.exe notify --format codex", '"C:\\Program Files\\agenthub\\agenthub.exe" notify'];
    const theirs = ["agenthub-other notify", "lint.sh", "myagenthubwrapper run"];
    const hook = (command: string) => ({ hooks: [{ type: "command", command }] });
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [...ours, ...theirs].map(hook) } }));
    expect(uninstallHooks("codex", file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).hooks.Stop.map((g: { hooks: Array<{ command: string }> }) => g.hooks[0]!.command)).toEqual(theirs);
  });

  it("adds notify hooks idempotently and keeps the user's own", () => {
    const dir = tmp();
    const file = hookFile("claude-code", "project", dir);
    expect(file).toBe(join(dir, ".claude", "settings.local.json"));
    mkdirSync(join(dir, ".claude"));
    writeFileSync(file, JSON.stringify({ model: "x", hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint.sh" }] }] } }));
    installHooks("claude-code", file);
    installHooks("claude-code", file);
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    expect(cfg.model).toBe("x");
    expect(cfg.hooks.PostToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "lint.sh" }] },
      { matcher: "*", hooks: [{ type: "command", command: "agenthub notify --format claude-code", timeout: 10 }] },
    ]);
    expect(Object.keys(cfg.hooks).sort()).toEqual(["PostToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
    // Stop also runs `agenthub wait` in the background, which wakes the idle session.
    expect(cfg.hooks.Stop).toEqual([
      {
        hooks: [
          { type: "command", command: "agenthub notify --format claude-code", timeout: 10 },
          { type: "command", command: "agenthub wait --max 43200", asyncRewake: true, timeout: 43260 },
        ],
      },
    ]);
    expect(uninstallHooks("claude-code", file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).hooks).toEqual({ PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint.sh" }] }] });

    const codex = hookFile("codex", "project", dir);
    installHooks("codex", codex);
    const c = JSON.parse(readFileSync(codex, "utf8"));
    expect(Object.keys(c.hooks).sort()).toEqual(["PostToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
    expect(c.hooks.SessionStart[0].hooks[0].command).toBe("agenthub notify --format codex");
    // Codex caps SessionEnd at 3 seconds; a matcher-less PostToolUse matches every tool.
    expect(c.hooks.SessionEnd[0].hooks[0].timeout).toBe(3);
    expect(c.hooks.PostToolUse[0].matcher).toBeUndefined();
  });

  it("writes to the config folder each harness was told to use", () => {
    const at = (h: "claude-code" | "codex" | "kimi", env: NodeJS.ProcessEnv, scope: "user" | "project" = "user") => hookFile(h, scope, "/repo", "/home", env);
    expect(at("claude-code", { CLAUDE_CONFIG_DIR: "/cc" })).toBe(join("/cc", "settings.json"));
    expect(at("codex", { CODEX_HOME: "/cx" })).toBe(join("/cx", "hooks.json"));
    expect(at("kimi", { KIMI_CODE_HOME: "/km" })).toBe(join("/km", "config.toml"));
    expect([at("claude-code", {}), at("codex", {}), at("kimi", {})]).toEqual([join("/home", ".claude", "settings.json"), join("/home", ".codex", "hooks.json"), join("/home", ".kimi-code", "config.toml")]);
    // A repo's own hooks stay in the repo.
    expect(at("claude-code", { CLAUDE_CONFIG_DIR: "/cc" }, "project")).toBe(join("/repo", ".claude", "settings.local.json"));
    expect(at("codex", { CODEX_HOME: "/cx" }, "project")).toBe(join("/repo", ".codex", "hooks.json"));
  });

  it("owns a Copilot CLI hooks file, in Copilot's flat format with an event per command", () => {
    const home = tmp();
    const file = hookFile("copilot", "user", "/repo", home, {});
    expect(file).toBe(join(home, ".copilot", "hooks", "agenthub.json"));
    expect(hookFile("copilot", "user", "/repo", home, { COPILOT_HOME: "/c" })).toBe(join("/c", "hooks", "agenthub.json"));
    expect(hookFile("copilot", "project", "/repo", home, {})).toBe(join("/repo", ".github", "hooks", "agenthub.json"));
    installHooks("copilot", file);
    installHooks("copilot", file);
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    expect(cfg.version).toBe(1);
    expect(Object.keys(cfg.hooks)).toEqual(["sessionStart", "userPromptSubmitted", "postToolUse", "agentStop", "sessionEnd"]);
    expect(cfg.hooks.postToolUse).toEqual([{ type: "command", command: "agenthub notify --format copilot --event post-tool", timeoutSec: 10 }]);
    expect(cfg.hooks.agentStop[0].command).toBe("agenthub notify --format copilot --event stop");

    // Someone else's hook added to the file survives uninstall, and so does the file.
    cfg.hooks.postToolUse.push({ type: "command", bash: "./lint.sh", command: "./lint.sh" });
    writeFileSync(file, JSON.stringify(cfg));
    expect(uninstallHooks("copilot", file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).hooks).toEqual({ postToolUse: [{ type: "command", bash: "./lint.sh", command: "./lint.sh" }] });
    // Only ours: the file goes.
    const solo = join(tmp(), "agenthub.json");
    installHooks("copilot", solo);
    expect(uninstallHooks("copilot", solo)).toBe(true);
    expect(existsSync(solo)).toBe(false);
    expect(uninstallHooks("copilot", solo)).toBe(false);
  });

  it("merges into the settings of Gemini CLI, Qwen Code, Factory Droid and Cursor, keeping the user's hooks", () => {
    const home = tmp();
    expect(hookFile("gemini", "user", "/repo", home)).toBe(join(home, ".gemini", "settings.json"));
    expect(hookFile("qwen", "project", "/repo", home)).toBe(join("/repo", ".qwen", "settings.json"));
    expect(hookFile("droid", "user", "/repo", home)).toBe(join(home, ".factory", "hooks.json"));
    expect(hookFile("cursor", "project", "/repo", home)).toBe(join("/repo", ".cursor", "hooks.json"));

    const gemini = hookFile("gemini", "user", "/repo", home);
    mkdirSync(join(home, ".gemini"));
    writeFileSync(gemini, JSON.stringify({ theme: "x", hooks: { AfterTool: [{ matcher: "write_file", hooks: [{ type: "command", command: "lint.sh" }] }] } }));
    installHooks("gemini", gemini);
    installHooks("gemini", gemini);
    let cfg = JSON.parse(readFileSync(gemini, "utf8"));
    expect(cfg.theme).toBe("x");
    expect(Object.keys(cfg.hooks)).toEqual(["AfterTool", "SessionStart", "BeforeAgent", "AfterAgent", "SessionEnd"]);
    // Milliseconds in Gemini CLI.
    expect(cfg.hooks.AfterTool).toEqual([
      { matcher: "write_file", hooks: [{ type: "command", command: "lint.sh" }] },
      { hooks: [{ type: "command", command: "agenthub notify --format gemini --event post-tool", timeout: 10000 }] },
    ]);
    expect(uninstallHooks("gemini", gemini)).toBe(true);
    expect(JSON.parse(readFileSync(gemini, "utf8"))).toEqual({ theme: "x", hooks: { AfterTool: [{ matcher: "write_file", hooks: [{ type: "command", command: "lint.sh" }] }] } });

    const qwen = join(tmp(), "settings.json");
    installHooks("qwen", qwen);
    cfg = JSON.parse(readFileSync(qwen, "utf8"));
    expect(Object.keys(cfg.hooks)).toEqual(["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]);
    expect(cfg.hooks.Stop[0].hooks[0]).toEqual({ type: "command", command: "agenthub notify --format qwen --event stop", timeout: 10000 });

    // Droid's hooks.json has the events at the top level, and seconds.
    const droid = join(tmp(), "hooks.json");
    writeFileSync(droid, JSON.stringify({ PreToolUse: [{ matcher: "Execute", hooks: [{ type: "command", command: "guard.sh" }] }] }));
    installHooks("droid", droid);
    cfg = JSON.parse(readFileSync(droid, "utf8"));
    expect(Object.keys(cfg)).toEqual(["PreToolUse", "SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]);
    expect(cfg.Stop[0].hooks[0]).toEqual({ type: "command", command: "agenthub notify --format droid --event stop", timeout: 10 });
    expect(uninstallHooks("droid", droid)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(droid, "utf8")))).toEqual(["PreToolUse"]);

    // Crush: only PreToolUse, flat, and a repo's .crush.json unless it has a crush.json.
    const repo = tmp();
    expect(hookFile("crush", "project", repo, home)).toBe(join(repo, ".crush.json"));
    writeFileSync(join(repo, "crush.json"), JSON.stringify({ options: {}, hooks: { PreToolUse: [{ matcher: "bash", command: "guard.sh" }] } }));
    const crush = hookFile("crush", "project", repo, home);
    expect(crush).toBe(join(repo, "crush.json"));
    installHooks("crush", crush);
    installHooks("crush", crush);
    expect(JSON.parse(readFileSync(crush, "utf8")).hooks.PreToolUse).toEqual([
      { matcher: "bash", command: "guard.sh" },
      { command: "agenthub notify --format crush --event post-tool", timeout: 10 },
    ]);
    expect(uninstallHooks("crush", crush)).toBe(true);
    expect(JSON.parse(readFileSync(crush, "utf8"))).toEqual({ options: {}, hooks: { PreToolUse: [{ matcher: "bash", command: "guard.sh" }] } });

    // Cursor: flat, and no prompt hook, since beforeSubmitPrompt can't add context.
    const cursor = join(tmp(), "hooks.json");
    writeFileSync(cursor, JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: "./format.sh" }] } }));
    installHooks("cursor", cursor);
    installHooks("cursor", cursor);
    cfg = JSON.parse(readFileSync(cursor, "utf8"));
    expect(Object.keys(cfg.hooks)).toEqual(["afterFileEdit", "sessionStart", "postToolUse", "stop", "sessionEnd"]);
    expect(cfg.hooks.stop).toEqual([{ command: "agenthub notify --format cursor --event stop", timeout: 10 }]);
    expect(uninstallHooks("cursor", cursor)).toBe(true);
    expect(JSON.parse(readFileSync(cursor, "utf8"))).toEqual({ version: 1, hooks: { afterFileEdit: [{ command: "./format.sh" }] } });
  });

  it("owns an Antigravity hook entry, a block in Kimi Code's TOML and a Goose plugin", () => {
    const home = tmp();
    const ag = hookFile("antigravity", "user", "/repo", home);
    expect(ag).toBe(join(home, ".gemini", "config", "hooks.json"));
    expect(hookFile("antigravity", "project", "/repo", home)).toBe(join("/repo", ".agents", "hooks.json"));
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(ag, JSON.stringify({ lint: { PostToolUse: [{ hooks: [{ command: "lint.sh" }] }] } }));
    installHooks("antigravity", ag);
    let cfg = JSON.parse(readFileSync(ag, "utf8"));
    expect(Object.keys(cfg)).toEqual(["lint", "agenthub"]);
    expect(Object.keys(cfg.agenthub)).toEqual(["SessionStart", "PreInvocation", "Stop"]);
    expect(cfg.agenthub.Stop[0].hooks[0].command).toBe("agenthub notify --format antigravity --event stop");
    expect(uninstallHooks("antigravity", ag)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(ag, "utf8")))).toEqual(["lint"]);

    const kimi = hookFile("kimi", "user", "/repo", home);
    expect(kimi).toBe(join(home, ".kimi-code", "config.toml"));
    mkdirSync(join(home, ".kimi-code"));
    const theirs = 'model = "k2"\n\n[[hooks]]\nevent = "PreToolUse"\ncommand = "guard.sh"\n';
    writeFileSync(kimi, theirs);
    installHooks("kimi", kimi);
    installHooks("kimi", kimi);
    const toml = readFileSync(kimi, "utf8");
    expect(toml.split(KIMI_BEGIN).length).toBe(2);
    expect(toml.startsWith(theirs)).toBe(true);
    expect(toml).toContain('[[hooks]]\nevent = "Stop"\ncommand = "agenthub notify --format kimi --event stop"\ntimeout = 10\n');
    expect(toml).not.toContain('event = "SessionStart"');
    expect(uninstallHooks("kimi", kimi)).toBe(true);
    expect(readFileSync(kimi, "utf8")).toBe(theirs);
    expect(uninstallHooks("kimi", kimi)).toBe(false);

    const goose = hookFile("goose", "user", "/repo", home);
    expect(goose).toBe(join(home, ".agents", "plugins", "agenthub", "hooks", "hooks.json"));
    installHooks("goose", goose);
    expect(JSON.parse(readFileSync(join(home, ".agents", "plugins", "agenthub", "plugin.json"), "utf8")).name).toBe("agenthub");
    cfg = JSON.parse(readFileSync(goose, "utf8"));
    expect(Object.keys(cfg.hooks)).toEqual(["Stop", "SessionEnd"]);
    expect(uninstallHooks("goose", goose)).toBe(true);
    expect(existsSync(join(home, ".agents", "plugins", "agenthub"))).toBe(false);
  });

  it("finds the session and directory in each harness's payload", () => {
    expect(payloadCwd({ cwd: "/a" })).toBe("/a");
    expect(payloadCwd({ workspace_roots: ["/b", "/c"] })).toBe("/b");
    expect(payloadCwd({ workspacePaths: ["file:///d/e"] })).toBe("/d/e");
    expect(payloadCwd({ working_dir: "/f" })).toBe("/f");
    expect(payloadCwd({})).toBeUndefined();
    const name = hookAgentName({ session_id: "s1" }, {});
    expect(hookAgentName({ conversation_id: "s1" }, {})).toBe(name);
    expect(hookAgentName({ conversationId: "s1" }, {})).toBe(name);
  });

  it("writes an OpenCode plugin that runs notify at session start, on prompts, after tools and on idle", async () => {
    const dir = tmp();
    expect(hookFile("opencode", "user", "/repo", dir, {})).toBe(join(dir, ".config", "opencode", "plugins", "agenthub.js"));
    expect(hookFile("opencode", "user", "/repo", dir, { XDG_CONFIG_HOME: "/xdg" })).toBe(join("/xdg", "opencode", "plugins", "agenthub.js"));
    expect(hookFile("opencode", "project", "/repo", dir, {})).toBe(join("/repo", ".opencode", "plugins", "agenthub.js"));

    // A stand-in for agenthub that logs each call and answers per event.
    const log = join(dir, "calls.log");
    const fake = join(dir, "fake-agenthub");
    writeFileSync(
      fake,
      `#!/bin/sh\nread -r input\necho "$5 $input" >> ${JSON.stringify(log)}\ncase "$5" in\n  session-start) echo "Agent Hub: join with agent_name=x" ;;\n  post-tool) echo "Agent Hub: 1 new message" ;;\nesac\n`,
    );
    chmodSync(fake, 0o755);
    const file = join(dir, "plugins", "agenthub.js");
    installHooks("opencode", file, fake);
    const mod = (await import(pathToFileURL(file).href)) as { AgentHub: (ctx: { directory: string }) => Promise<Record<string, (...a: unknown[]) => Promise<void>>> };
    const hooks = await mod.AgentHub({ directory: dir });

    const first = { message: { id: "msg_1" }, parts: [{ id: "prt_0", type: "text", text: "hi" }] as Array<Record<string, unknown>> };
    await hooks["chat.message"]!({ sessionID: "ses_1", messageID: "msg_1" }, first);
    expect(first.parts).toHaveLength(2);
    expect(first.parts[1]).toMatchObject({ sessionID: "ses_1", messageID: "msg_1", type: "text", text: "Agent Hub: join with agent_name=x", synthetic: true });
    expect(first.parts[1]!.id).toMatch(/^prt_/);

    // A later prompt with nothing new adds nothing.
    const second = { message: { id: "msg_2" }, parts: [] as unknown[] };
    await hooks["chat.message"]!({ sessionID: "ses_1", messageID: "msg_2" }, second);
    expect(second.parts).toEqual([]);

    const tool = { title: "bash", output: "ok", metadata: {} };
    await hooks["tool.execute.after"]!({ tool: "bash", sessionID: "ses_1", callID: "c1", args: {} }, tool);
    expect(tool.output).toBe("ok\n\n<agenthub>\nAgent Hub: 1 new message\n</agenthub>");

    await hooks.event!({ event: { type: "session.idle", properties: { sessionID: "ses_1" } } });
    await hooks.event!({ event: { type: "session.deleted", properties: { info: { id: "ses_1" } } } });
    for (let i = 0; i < 50 && readFileSync(log, "utf8").trim().split("\n").length < 5; i++) await new Promise((r) => setTimeout(r, 20));
    const calls = readFileSync(log, "utf8").trim().split("\n");
    // stop and session-end are fired without waiting, so they may land in either order.
    const events = calls.map((c) => c.split(" ")[0]);
    expect(events.slice(0, 3)).toEqual(["session-start", "prompt", "post-tool"]);
    expect(events.slice(3).sort()).toEqual(["session-end", "stop"]);
    expect(JSON.parse(calls[0]!.slice("session-start ".length))).toEqual({ session_id: "ses_1", cwd: dir });

    // OpenCode 2 runs the default export's setup(ctx) instead, with its own hook shapes.
    const v2 = (mod as unknown as { default: { id: string; server: unknown; setup: (ctx: unknown) => Promise<(() => void) | undefined> } }).default;
    expect(v2.id).toBe("agenthub");
    expect(v2.server).toBe(mod.AgentHub);
    expect(await v2.setup({})).toBeUndefined(); // OpenCode 1 calls setup too, with no V2 domains.
    writeFileSync(log, "");
    const hooksV2: Record<string, (e: Record<string, unknown>) => Promise<void>> = {};
    let push: (e: unknown) => void = () => {};
    const queue: unknown[] = [];
    const stream = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length) yield queue.shift();
          else await new Promise((r) => (push = r));
        }
      },
    };
    let subscribed: { types?: string[] } = {};
    const dispose = await v2.setup({
      location: { directory: dir },
      session: { hook: async (name: string, fn: (e: Record<string, unknown>) => Promise<void>) => void (hooksV2[`session.${name}`] = fn) },
      tool: { hook: async (name: string, fn: (e: Record<string, unknown>) => Promise<void>) => void (hooksV2[`tool.${name}`] = fn) },
      event: { subscribe: (o: { types?: string[] }) => ((subscribed = o), stream) },
    });
    const p1 = { sessionID: "ses_2", prompt: { text: "hi", files: [] } };
    await hooksV2["session.prompt"]!(p1);
    expect(p1.prompt.text).toBe("hi\n\n<agenthub>\nAgent Hub: join with agent_name=x\n</agenthub>");
    const p2 = { sessionID: "ses_2", prompt: { text: "again", files: [] } };
    await hooksV2["session.prompt"]!(p2);
    expect(p2.prompt.text).toBe("again");
    const t2 = { sessionID: "ses_2", status: "completed", result: { output: {}, content: [{ type: "text", text: "ok" }] } };
    await hooksV2["tool.execute.after"]!(t2);
    expect(t2.result.content).toEqual([{ type: "text", text: "ok" }, { type: "text", text: "<agenthub>\nAgent Hub: 1 new message\n</agenthub>" }]);
    expect(subscribed.types).toEqual(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"]);
    for (const e of [{ type: "session.execution.succeeded", data: { sessionID: "ses_2" } }, { type: "session.deleted", data: { sessionID: "ses_2" } }]) {
      queue.push(e);
      push(undefined);
    }
    for (let i = 0; i < 50 && readFileSync(log, "utf8").trim().split("\n").length < 5; i++) await new Promise((r) => setTimeout(r, 20));
    expect(readFileSync(log, "utf8").trim().split("\n").map((c) => c.split(" ")[0])).toEqual(["session-start", "prompt", "post-tool", "stop", "session-end"]);
    dispose?.();

    // A missing binary is silent.
    installHooks("opencode", join(dir, "p2", "agenthub.js"), join(dir, "nope"));
    const broken = (await import(pathToFileURL(join(dir, "p2", "agenthub.js")).href)) as typeof mod;
    const quiet = { message: { id: "m" }, parts: [] as unknown[] };
    await (await broken.AgentHub({ directory: dir }))["chat.message"]!({ sessionID: "s" }, quiet);
    expect(quiet.parts).toEqual([]);

    expect(uninstallHooks("opencode", file)).toBe(true);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "// someone else's plugin\n");
    expect(uninstallHooks("opencode", file)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });
});

describe("agenthub settings", () => {
  const origin = "git@github.com:acme/shop.git";
  const KEY = "github.com/acme/shop";
  /** `at` is the repo's origin remote; null for outside a repo. */
  function io(env: NodeJS.ProcessEnv = {}, at: string | null = origin) {
    const home = tmp();
    const out: string[] = [];
    const err: string[] = [];
    const e = { AGENTHUB_HOME: home, ...env };
    return { home, out, err, ctx: { env: e, origin: at ?? undefined, out: (l: string) => out.push(l), err: (l: string) => err.push(l) }, config: () => readSettings(e) };
  }

  it("shows every setting with where it comes from", () => {
    const t = io({ AGENTHUB_DIRECTIVES: "0" });
    writeSettings({ wake_projects: { [KEY]: "off" }, autojoin: "off" }, t.ctx.env);
    expect(settingsCommand([], t.ctx)).toBe(0);
    const lines = t.out.join("\n");
    expect(lines).toMatch(new RegExp(`^wake .*off: idle agents aren't woken \\(this repo's setting, ${KEY}\\)$`, "m"));
    expect(lines).toMatch(/^wake-act .*auto: .*\(the default\)$/m);
    expect(lines).toMatch(/^autojoin .*off: .*\(your setting for every repo\)$/m);
    expect(lines).toMatch(/^directives .*off: .*\(from AGENTHUB_DIRECTIVES\)$/m);
  });

  it("shows one setting's row when given just its name", () => {
    const t = io({ AGENTHUB_DIRECTIVES: "0" });
    writeSettings({ wake_projects: { [KEY]: "off" }, autojoin: "off" }, t.ctx.env);
    expect(settingsCommand([], t.ctx)).toBe(0);
    const all = [...t.out];
    for (const [i, name] of ["wake", "wake-act", "autojoin", "directives"].entries()) {
      t.out.length = 0;
      expect(settingsCommand([name], t.ctx)).toBe(0);
      expect(t.out).toEqual([all[i]]);
    }
    expect(t.err).toEqual([]);
    // Still a usage error: an unknown name, or --project without a value.
    for (const bad of [["nope"], ["constructor"], ["wake", "--project"], ["--project", "directives"]]) {
      t.err.length = 0;
      expect(settingsCommand(bad, t.ctx)).toBe(2);
      expect(t.err.join("\n")).toContain("usage:\n  agenthub settings");
    }
  });

  it("sets each one, per repo too, and removes a repo's value with default --project", () => {
    const t = io();
    expect(settingsCommand(["wake", "off"], t.ctx)).toBe(0);
    expect(t.config().wake).toBe("off");
    expect(settingsCommand(["wake-act", "ask", "--project"], t.ctx)).toBe(0);
    expect(t.config().wake_act_projects).toEqual({ [KEY]: "ask" });
    expect(settingsCommand(["autojoin", "off", "--project"], t.ctx)).toBe(0);
    expect(t.config().autojoin_projects).toEqual({ [KEY]: "off" });
    expect(settingsCommand(["directives", "off"], t.ctx)).toBe(0);
    expect(t.config().directives).toBe("off");
    expect(settingsCommand(["directives", "on", "--project"], t.ctx)).toBe(0);
    expect(t.config().directives_projects).toEqual({ [KEY]: "on" });
    expect(directivesSetting(t.ctx.env, origin)).toEqual({ on: true, from: "project" });
    expect(directivesOn(t.ctx.env, origin)).toBe(true);
    expect(directivesOn(t.ctx.env, "git@github.com:acme/other.git")).toBe(false);
    expect(t.out.join("\n")).toContain(`in ${KEY}`);

    // default --project removes only that setting's value for this repo.
    expect(settingsCommand(["autojoin", "default", "--project"], t.ctx)).toBe(0);
    expect(t.config().autojoin_projects).toEqual({});
    expect(settingsCommand(["directives", "default", "--project"], t.ctx)).toBe(0);
    expect(t.config().directives_projects).toEqual({});
    expect(directivesSetting(t.ctx.env, origin)).toEqual({ on: false, from: "user" });
    expect(t.config().wake_act_projects).toEqual({ [KEY]: "ask" });
    expect(t.out.at(-1)).toContain(`${KEY} now follows your setting for every repo`);

    // Anything else is a usage error, and nothing changes.
    const before = JSON.stringify(t.config());
    for (const bad of [["wake", "ask"], ["wake-act", "on"], ["autojoin", "all"], ["nope", "on"], ["constructor", "on"], ["wake", "default"], ["wake", "on", "extra"], ["wake", "on", "--force"]]) {
      t.err.length = 0;
      expect(settingsCommand(bad, t.ctx)).toBe(2);
      expect(t.err.join("\n")).toContain("usage:\n  agenthub settings");
    }
    expect(JSON.stringify(t.config())).toBe(before);

    // --project outside a repo.
    const outside = io({}, null);
    expect(settingsCommand(["wake", "off", "--project"], outside.ctx)).toBe(1);
    expect(outside.err.join("\n")).toContain("Not in a git repo with an origin remote");
  });

  it("never overwrites a config.json it can't read, and switches off what acts by itself until it's fixed", async () => {
    const t = io();
    const file = join(t.home, "config.json");
    const broken = '{"hub":"https://hub.test","directives":"off","wake":"off","auto_update":"off",}';
    writeFileSync(file, broken);
    for (const args of [["wake-act", "ask"], ["wake"], []]) {
      expect(settingsCommand(args, t.ctx)).toBe(1);
      expect(t.err.pop()).toContain(`${file} isn't valid JSON`);
    }
    expect(legacySettings("autojoin", ["on"], t.ctx)).toBe(1);
    expect(() => writeSettings({ hub: "https://other" }, t.ctx.env)).toThrow("isn't valid JSON");
    expect(readFileSync(file, "utf8")).toBe(broken);

    // Hooks can't know what was turned off, so nothing runs by itself, and the session-start notice says why.
    expect(directivesSetting(t.ctx.env, t.ctx.origin).on).toBe(false);
    expect(wakeSetting(t.ctx.env, t.ctx.origin).mode).toBe("off");
    expect(autojoinSetting(t.ctx.env, t.ctx.origin).on).toBe(false);
    expect(autoUpdateSetting(t.ctx.env).on).toBe(false);
    expect(launchPolicy(readSettings(t.ctx.env), t.ctx.env)).toMatchObject({ allowEdit: false, allowFolders: false, shareActivity: false, remoteControl: false });
    const hook = (event: string) => notify({ format: "text", event: event as "prompt" }, { store: new FileCredentialStore(t.home), env: t.ctx.env, remotes: () => ({ origin: t.ctx.origin }) });
    expect(await hook("session-start")).toContain(`${file} isn't valid JSON`);
    expect(await hook("prompt")).toBe("");

    // The byte-order mark some Windows editors add isn't a mistake.
    writeFileSync(file, `\uFEFF${JSON.stringify({ wake: "off" })}`);
    expect(readSettings(t.ctx.env)).toEqual({ wake: "off" });
  });

  it("turns auto-update on and off for this machine, without --project", () => {
    const t = io();
    expect(settingsCommand([], t.ctx)).toBe(0);
    expect(t.out.join("\n")).toMatch(/^auto-update .*on: .*\(the default\)$/m);
    t.out.length = 0;
    expect(settingsCommand(["auto-update", "on"], t.ctx)).toBe(0);
    expect(t.config().auto_update).toBe("on");
    expect(t.out.join("\n")).toContain("update itself in the background");
    t.out.length = 0;
    expect(settingsCommand(["auto-update"], t.ctx)).toBe(0);
    expect(t.out).toEqual([expect.stringMatching(/^auto-update .*on: .*\(this machine's setting\)$/)]);
    expect(settingsCommand(["auto-update", "off"], t.ctx)).toBe(0);
    expect(t.config().auto_update).toBe("off");

    // AGENTHUB_AUTO_UPDATE wins, and setting it says so.
    const env = io({ AGENTHUB_AUTO_UPDATE: "0" });
    expect(settingsCommand(["auto-update"], env.ctx)).toBe(0);
    expect(env.out).toEqual([expect.stringMatching(/^auto-update .*off: .*\(from AGENTHUB_AUTO_UPDATE\)$/)]);
    expect(settingsCommand(["auto-update", "on"], env.ctx)).toBe(0);
    expect(env.out.at(-1)).toBe("AGENTHUB_AUTO_UPDATE=0 is set in this shell and wins over this setting.");

    for (const bad of [["auto-update", "on", "--project"], ["auto-update", "default", "--project"], ["auto-update", "all"]]) {
      t.err.length = 0;
      expect(settingsCommand(bad, t.ctx), bad.join(" ")).toBe(2);
    }
    expect(t.config().auto_update).toBe("off");
  });

  it("turns folder sessions on and off for this machine, without --project", () => {
    const t = io();
    writeSettings({ launch: { allow_edit: true, max_workers: 2 } }, t.ctx.env);
    expect(settingsCommand([], t.ctx)).toBe(0);
    expect(t.out.join("\n")).toMatch(/^folder-sessions .*off: .*\(the default\)$/m);
    t.out.length = 0;
    expect(settingsCommand(["folder-sessions", "on"], t.ctx)).toBe(0);
    // The machine's other launcher limits stay.
    expect(t.config().launch).toEqual({ allow_edit: true, max_workers: 2, allow_folders: true });
    expect(t.out.join("\n")).toContain("agenthub launcher");
    t.out.length = 0;
    expect(settingsCommand(["folder-sessions"], t.ctx)).toBe(0);
    expect(t.out).toEqual([expect.stringMatching(/^folder-sessions .*on: .*\(this machine's setting\)$/)]);
    expect(settingsCommand(["folder-sessions", "off"], t.ctx)).toBe(0);
    expect(t.config().launch).toEqual({ allow_edit: true, max_workers: 2, allow_folders: false });

    // It's this machine's, never a repo's: --project, default, or another value is a usage error, and nothing changes.
    const before = JSON.stringify(t.config());
    for (const bad of [["folder-sessions", "on", "--project"], ["folder-sessions", "default", "--project"], ["folder-sessions", "default"], ["folder-sessions", "all"], ["folder-sessions", "--project"]]) {
      t.err.length = 0;
      expect(settingsCommand(bad, t.ctx), bad.join(" ")).toBe(2);
      expect(t.err.join("\n")).toContain("usage:\n  agenthub settings");
    }
    expect(JSON.stringify(t.config())).toBe(before);
    // Outside a repo it works the same.
    const outside = io({}, null);
    expect(settingsCommand(["folder-sessions", "on"], outside.ctx)).toBe(0);
    expect(outside.config().launch).toEqual({ allow_folders: true });
  });

  it("keeps wake, autojoin and directives working for one release, pointing at settings", () => {
    const t = io();
    expect(legacySettings("wake", ["off"], t.ctx)).toBe(0);
    expect(t.config().wake).toBe("off");
    expect(t.err.join("\n")).toContain("agenthub wake is now agenthub settings wake off; this name goes away in the next release");
    expect(legacySettings("wake", ["ask", "--project"], t.ctx)).toBe(0);
    expect(t.config().wake_act_projects).toEqual({ [KEY]: "ask" });
    expect(t.err.at(-1)).toContain("agenthub settings wake-act ask --project");
    expect(legacySettings("wake", ["all", "--project"], t.ctx)).toBe(0);
    // As before, wake default --project drops both of the repo's wake settings.
    expect(legacySettings("wake", ["default", "--project"], t.ctx)).toBe(0);
    expect(t.config().wake_projects).toEqual({});
    expect(t.config().wake_act_projects).toEqual({});
    expect(legacySettings("autojoin", ["off"], t.ctx)).toBe(0);
    expect(t.config().autojoin).toBe("off");
    expect(t.err.at(-1)).toContain("agenthub settings autojoin off");
    expect(legacySettings("directives", ["off"], t.ctx)).toBe(0);
    expect(t.config().directives).toBe("off");
    expect(t.err.at(-1)).toContain("agenthub settings directives off");
    // Anything else prints the old command's usage, after a notice that names no replacement.
    t.err.length = 0;
    expect(legacySettings("autojoin", ["sideways"], t.ctx)).toBe(2);
    expect(t.err).toEqual(["agenthub autojoin is now agenthub settings; this name goes away in the next release", expect.stringMatching(/^usage:\n {2}agenthub autojoin /)]);
  });

  it("prints exactly what the old names printed, and exits as they did", () => {
    const run = (t: ReturnType<typeof io>, old: "wake" | "autojoin" | "directives", args: string[]) => {
      t.out.length = 0;
      t.err.length = 0;
      return legacySettings(old, args, t.ctx);
    };
    const t = io();
    // Without a value: the old lines, unprefixed.
    expect(run(t, "wake", [])).toBe(0);
    expect(t.out).toEqual(["on: idle agents are woken for requests and replies, not fyi (the default)", "auto: a woken agent handles messages by itself, within the Agent Hub rules (the default)"]);
    expect(t.err).toEqual(["agenthub wake is now agenthub settings; this name goes away in the next release"]);
    expect(run(t, "autojoin", [])).toBe(0);
    expect(t.out).toEqual(["on: sessions join the project when they start (the default)"]);
    expect(run(t, "directives", [])).toBe(0);
    expect(t.out).toEqual(["on: your sessions here take your own instructions from your orchestrator (the default)"]);

    // Extra arguments are ignored, as before.
    expect(run(t, "wake", ["off", "extra"])).toBe(0);
    expect(t.config().wake).toBe("off");
    expect(t.out).toEqual(["Idle agents won't be woken for hub messages in every repo without its own setting. They still see them on their next turn."]);
    expect(t.err).toEqual(["agenthub wake is now agenthub settings wake off; this name goes away in the next release"]);
    expect(run(t, "wake", ["off", "--force"])).toBe(0);

    // directives has no --project: it sets the value for every repo, and --project alone is a usage error.
    expect(run(t, "directives", ["off", "--project"])).toBe(0);
    expect(t.config().directives).toBe("off");
    expect(t.config().directives_projects).toBeUndefined();
    expect(t.out).toEqual(["Directives off: your sessions on this machine leave directives queued; they expire after a day."]);
    expect(t.err).toEqual(["agenthub directives is now agenthub settings directives off; this name goes away in the next release"]);
    expect(run(t, "directives", [])).toBe(0);
    expect(t.out).toEqual(["off: your sessions here leave directives queued (your setting)"]);
    expect(run(t, "directives", ["--project"])).toBe(2);
    expect(t.out).toEqual([]);
    expect(t.err[1]).toMatch(/^usage:\n {2}agenthub directives\n/);

    // wake default --project: the old two-line summary.
    expect(run(t, "wake", ["ask", "--project"])).toBe(0);
    expect(run(t, "wake", ["default", "--project"])).toBe(0);
    expect(t.out).toEqual([
      `${KEY} now follows your settings for every repo:`,
      "  off: idle agents aren't woken",
      "  auto: a woken agent handles messages by itself, within the Agent Hub rules",
    ]);
    expect(t.err).toEqual(["agenthub wake is now agenthub settings wake default --project and agenthub settings wake-act default --project; this name goes away in the next release"]);

    // Without a value, --project outside a repo still shows what applies.
    const outside = io({}, null);
    expect(run(outside, "wake", ["--project"])).toBe(0);
    expect(run(outside, "wake", ["off", "--project"])).toBe(1);
  });

  it("forwards the old names from the agenthub binary", () => {
    const home = tmp();
    const root = join(import.meta.dirname, "..");
    const loader = pathToFileURL(join(root, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const r = spawnSync(process.execPath, ["--import", loader, join(root, "src", "cli", "index.ts"), "wake", "off"], {
      cwd: home,
      env: { ...process.env, AGENTHUB_HOME: home },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("agenthub settings wake off");
    expect(readSettings({ AGENTHUB_HOME: home }).wake).toBe("off");
  });
});

describe("commands that moved to the dashboard", () => {
  // A stand-in hub: the CLI runs as its own process, so the hub must answer while the test waits.
  const seen: string[] = [];
  const hubServer = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/orchestrators") return void res.end(JSON.stringify({ orchestrators: [{ grant_id: "fam_1", app: "Claude", client_id: "c", renewable_until: "2027-01-31T00:00:00.000Z" }] }));
    if (req.url === "/api/feedback") return void res.end(JSON.stringify({ feedback_id: "fb_1" }));
    res.statusCode = 404;
    res.end("{}");
  });
  let hub = "";
  beforeAll(async () => {
    await new Promise<void>((r) => hubServer.listen(0, "127.0.0.1", r));
    hub = `http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => hubServer.close(() => r())));

  function cli(...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const home = tmp();
    new FileCredentialStore(home).set({ hub, accessToken: "tok", accessExpiresAt: FAR, refreshToken: "unused" });
    const root = join(import.meta.dirname, "..");
    const loader = pathToFileURL(join(root, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const child = spawn(process.execPath, ["--import", loader, join(root, "src", "cli", "index.ts"), ...args], {
      cwd: home,
      env: { ...process.env, AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_CREDENTIAL_STORE: "file" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    return new Promise((r) => child.on("close", (status) => r({ status, stdout, stderr })));
  }

  it("agenthub orchestrators still lists the apps, and says where they moved", async () => {
    const r = await cli("orchestrators");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("fam_1  Claude  (can renew until 2027-01-31)\n");
    expect(r.stderr).toContain(`agenthub orchestrators moved to ${hub}/dashboard/apps`);
    expect(seen).toContain("GET /api/orchestrators");
  });

  it("agenthub feedback still sends, and says where it moved", async () => {
    const r = await cli("feedback", "--issue", "it broke");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`Sent to the operators of ${hub}. Thanks!\n`);
    expect(r.stderr).toContain(`agenthub feedback moved to ${hub}/dashboard/feedback`);
    expect(seen).toContain("POST /api/feedback");
  });
});

describe("agenthub logout and the launcher's sign-in", () => {
  it("signs the CLI out and leaves the launcher's own sign-in", async () => {
    const home = tmp();
    const hub = "http://127.0.0.1:1";
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "cli", accessExpiresAt: FAR, refreshToken: "cli-r" });
    creds.set({ hub: `launcher@${hub}`, accessToken: "launcher", accessExpiresAt: FAR, refreshToken: "launcher-r" });
    const root = join(import.meta.dirname, "..");
    const loader = pathToFileURL(join(root, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const r = spawnSync(process.execPath, ["--import", loader, join(root, "src", "cli", "index.ts"), "logout"], {
      cwd: home,
      env: { ...process.env, AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_CREDENTIAL_STORE: "file" },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`Signed out of ${hub}.`);
    expect(creds.get(hub)).toBeUndefined();
    expect(creds.get(`launcher@${hub}`)?.refreshToken).toBe("launcher-r");
  });
});

describe("renewing a sign-in", () => {
  it("doesn't delete a credential another process replaced while its renewal was refused", async () => {
    const home = tmp();
    const hub = "https://hub.test";
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "old", accessExpiresAt: 0, refreshToken: "old-r" });
    const replacing: typeof fetch = async () => {
      // Meanwhile, another process signed in afresh.
      creds.set({ hub, accessToken: "new", accessExpiresAt: FAR, refreshToken: "new-r" });
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    };
    expect(await accessToken(hub, { store: creds, env: { AGENTHUB_HOME: home }, fetch: replacing })).toBeUndefined();
    expect(creds.get(hub)?.refreshToken).toBe("new-r");

    // The one that failed is still deleted.
    creds.set({ hub, accessToken: "old", accessExpiresAt: 0, refreshToken: "old-r" });
    expect(await accessToken(hub, { store: creds, env: { AGENTHUB_HOME: home }, fetch: async () => new Response("{}", { status: 401 }) })).toBeUndefined();
    expect(creds.get(hub)).toBeUndefined();
  });
});
