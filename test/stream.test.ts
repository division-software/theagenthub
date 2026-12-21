import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileCredentialStore } from "../src/cli/credentials.js";
import { readEvents, watch } from "../src/cli/watch.js";
import { deliverToKimi, kimiServers } from "../src/cli/kimi.js";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { notify, notifyHook, sessionKey, type NotifyFormat } from "../src/cli/notify.js";
import { actSetting, claimFile, directivesOn, releaseWaiter, takePending, wait, wakeMode, wakeSetting } from "../src/cli/wait.js";
import { writeSettings } from "../src/cli/settings.js";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { presenceOf } from "../src/messages/card.js";
import { migrate } from "../src/db/migrate.js";
import { PgStore } from "../src/db/pg-store.js";
import { Sealer } from "../src/db/seal.js";
import { LocalChangeFeed, PgChangeFeed } from "../src/messages/changes.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore, type User } from "../src/projects/store.js";
import { AdminActions } from "../src/server/admin-actions.js";
import { LauncherService } from "../src/launcher/service.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { DevTokenAuthenticator, type Authenticator } from "../src/server/auth.js";
import { MAX_STREAMS_PER_USER, StreamHub } from "../src/server/stream.js";
import type { EventStreams } from "../src/server/events.js";
import { enterpriseConfig } from "./helpers.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const config = enterpriseConfig();
const registry = new ProviderRegistry(config.instances);
const store = new MemoryStore();
const dev = new DevTokenAuthenticator(
  JSON.stringify([
    { token: "dev-alice", id: "u-alice", login: "alice", linked: { github: "a" } },
    { token: "dev-bob", id: "u-bob", login: "bob", linked: { github: "b" } },
  ]),
  store,
  { AGENTHUB_DEV_MODE: "1" },
);
// Lets a test take a token away while its stream is open.
const revokedTokens = new Set<string>();
// Lets a test hold a request's sign-in check, as a slow database does.
let hold: Promise<void> | undefined;
const auth: Authenticator = {
  authenticate: async (req: IncomingMessage) => {
    await hold;
    return revokedTokens.has((req.headers.authorization ?? "").slice(7)) ? null : dev.authenticate(req);
  },
};
const joins = new JoinService({
  config,
  registry,
  store,
  clients: () => ({ getRepo: async (_t, path) => (path === "acme/shop" ? { externalId: "101", path, isPublic: false, access: "write" } : null) }),
});
const messages = new MessagingService({ store, registry });
const feed = new LocalChangeFeed();
store.onChange = (k) => feed.publish(k);
const streams = new StreamHub({ feed, messages, store, auth, pingMs: 100 });
const launchers = new LauncherService({ store, revokeFamily: async () => undefined });
// Agents whose harness holds an MCP events stream open (test/events.test.ts covers the real registry).
const eventsSubscribers = new Set<string>();
const eventStreams = { eventsSubscriber: (id: string) => eventsSubscribers.has(id) } as unknown as EventStreams;
const server = createApp({ config, registry, store, joins, messages, auth, streams, launchers, eventStreams });
let hub = "";
const alice: User = { id: "u-alice", login: "alice" };
const bob: User = { id: "u-bob", login: "bob" };

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  hub = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  streams.closeAll();
  return new Promise<void>((r) => server.close(() => r()));
});

/** Opens a stream and hands back its events one at a time. */
async function open(token: string, query: Record<string, string>) {
  const ac = new AbortController();
  const res = await fetch(`${hub}/api/stream?${new URLSearchParams(query)}`, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
  const queue: Array<{ event: string; data: unknown }> = [];
  let wake: (() => void) | undefined;
  let done = false;
  if (res.ok) {
    void (async () => {
      try {
        for await (const ev of readEvents(res.body!)) {
          queue.push({ event: ev.event, data: JSON.parse(ev.data) });
          wake?.();
        }
      } catch {
        /* aborted */
      }
      done = true;
      wake?.();
    })();
  }
  const next = async (timeoutMs = 2000) => {
    const until = Date.now() + timeoutMs;
    while (!queue.length) {
      if (done) return undefined;
      if (Date.now() > until) throw new Error("no event");
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(r, 50);
      });
    }
    return queue.shift();
  };
  return { res, next, close: () => ac.abort(), pending: () => queue.length };
}

describe("inbox stream", () => {
  let aliceAgent: Awaited<ReturnType<typeof messages.agent>>;

  beforeAll(async () => {
    const a = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    await messages.onJoined(a.handle, false);
    aliceAgent = await messages.agent(alice, a.handle);
    const b = await joins.join(bob, { remote: "github.com/acme/shop", agentName: "reviewer" });
    await messages.onJoined(b.handle, false);
    // Bob's agent catches up first, so the stream starts with nothing new.
    await messages.inbox(await messages.agent(bob, b.handle));
  });

  it("pushes new messages as they're sent, and moves the cursor", async () => {
    const s = await open("dev-bob", { project: "git@github.com:acme/shop.git", agent_name: "reviewer" });
    expect(s.res.status).toBe(200);
    expect(s.res.headers.get("content-type")).toContain("text/event-stream");

    await messages.send(aliceAgent, { to: "bob/shop/reviewer", type: "question", subject: "Where is the cart total computed?", body: "SECRET" });
    const ev = (await s.next())!;
    expect(ev.event).toBe("inbox");
    const data = ev.data as { agent_id: string; messages: Array<{ subject: string; new: boolean }> };
    expect(data.agent_id).toBe("bob/shop/reviewer");
    expect(data.messages.map((m) => m.subject)).toEqual(["Where is the cart total computed?"]);
    expect(JSON.stringify(data)).not.toContain("SECRET");

    // Already shown on the stream, so the hook inbox no longer calls it new.
    const polled = (await (await fetch(`${hub}/api/inbox?project=github.com/acme/shop&agent_name=reviewer`, { headers: { Authorization: "Bearer dev-bob" } })).json()) as {
      messages: Array<{ new: boolean }>;
    };
    expect(polled.messages.every((m) => !m.new)).toBe(true);

    // Nothing more is pushed until something new arrives.
    await new Promise((r) => setTimeout(r, 300));
    expect(s.pending()).toBe(0);
    s.close();
  });

  it("while an events stream is open, announces each unseen message once per connection, then again after it closes", async () => {
    const b = await joins.join(bob, { remote: "github.com/acme/shop", agentName: "dedupe" });
    await messages.onJoined(b.handle, false);
    await messages.inbox(await messages.agent(bob, b.handle));
    eventsSubscribers.add("bob/shop/dedupe");
    try {
      const s = await open("dev-bob", { project: "github.com/acme/shop", agent_name: "dedupe" });
      const subjects = (ev: { data: unknown } | undefined) => (ev!.data as { messages: Array<{ subject: string }> }).messages.map((m) => m.subject);
      // The flag itself is announced first.
      expect(((await s.next())!.data as { events_subscriber: boolean }).events_subscriber).toBe(true);
      await messages.send(aliceAgent, { to: "bob/shop/dedupe", type: "question", subject: "only once" });
      expect(subjects(await s.next())).toEqual(["only once"]);
      // Several pings (100 ms here) later it hasn't been repeated; the hub's cursor still hasn't moved.
      await new Promise((r) => setTimeout(r, 450));
      expect(s.pending()).toBe(0);
      await messages.send(aliceAgent, { to: "bob/shop/dedupe", type: "question", subject: "second" });
      expect(subjects(await s.next())).toEqual(["second"]);
      const polled = await messages.inbox(await messages.agent(bob, b.handle), { advance: false });
      expect(polled.messages.filter((m) => m.new).length).toBe(2);
      // The stream closes: what was announced but never read is announced again, so a woken CLI delivers it.
      eventsSubscribers.delete("bob/shop/dedupe");
      const after = await s.next();
      expect(subjects(after).sort()).toEqual(["only once", "second"]);
      s.close();
    } finally {
      eventsSubscribers.delete("bob/shop/dedupe");
    }
  });

  it("caps open streams per user", async () => {
    const q = { project: "github.com/acme/shop", agent_name: "reviewer" };
    const open_ = [];
    for (let i = 0; i < MAX_STREAMS_PER_USER; i++) open_.push(await open("dev-bob", q));
    const extra = await open("dev-bob", q);
    expect(extra.res.status).toBe(429);
    for (const s of open_) s.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(streams.size).toBe(0);
  });

  it("ends when the token stops working, and on shutdown", async () => {
    const s = await open("dev-alice", { project: "github.com/acme/shop", agent_name: "main" });
    // Alice's agent has bob's earlier join waiting; drain it.
    let ev = await s.next();
    while (ev?.event === "inbox") ev = await s.next(300).catch(() => undefined);
    revokedTokens.add("dev-alice");
    const end = ev ?? (await s.next());
    expect(end).toEqual({ event: "end", data: { reason: "unauthorized" } });
    revokedTokens.delete("dev-alice");

    const t = await open("dev-alice", { project: "github.com/acme/shop", agent_name: "main" });
    streams.closeAll();
    expect(await t.next()).toEqual({ event: "end", data: { reason: "shutdown" } });
  });

  it("doesn't keep a stream for a client that hung up before it opened", async () => {
    const before = streams.size;
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    try {
      // More than one person may hold open, so leaked ones would lock them out.
      const calls = Array.from({ length: MAX_STREAMS_PER_USER + 1 }, () => {
        const ac = new AbortController();
        const call = fetch(`${hub}/api/stream?project=github.com/acme/shop&agent_name=main`, { headers: { Authorization: "Bearer dev-alice" }, signal: ac.signal }).catch(() => undefined);
        return { ac, call };
      });
      await new Promise((r) => setTimeout(r, 100));
      for (const c of calls) c.ac.abort();
      await Promise.all(calls.map((c) => c.call));
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      release();
      hold = undefined;
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(streams.size).toBe(before);
  });

  it("leaves a directive queued, and messages new, when the client hangs up while they're being read", async () => {
    const a = await joins.join(bob, { remote: "github.com/acme/shop", agentName: "hangup" });
    await messages.inbox(await messages.agent(bob, a.handle));
    const agent = (await store.getAgentByHandle(a.handle))!;
    const now = new Date();
    const directive = async (id: string) => {
      await store.insertDirective({ id, userId: bob.id, projectKey: agent.projectKey, agentName: "hangup", via: "hooks", text: "Rebase.", state: "queued", createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 3600e3) });
      return async () => (await store.getDirective(id))?.state;
    };
    const query = { project: "github.com/acme/shop", agent_name: "hangup", directives: "1" };
    const settle = () => new Promise((r) => setTimeout(r, 150));

    // It hangs up while the hub reads the agent's messages, before anything is taken.
    const first = await directive("dir_hang1");
    await messages.send(aliceAgent, { to: "bob/shop/hangup", type: "question", subject: "Still new?" });
    const listEvents = store.listEvents.bind(store);
    let s!: Awaited<ReturnType<typeof open>>;
    const opened = new Promise<void>((ready) => {
      store.listEvents = async (...q) => {
        store.listEvents = listEvents;
        await new Promise((r) => setTimeout(r, 50));
        s.close();
        await settle();
        ready();
        return listEvents(...q);
      };
    });
    s = await open("dev-bob", query);
    await opened;
    await settle();
    expect(await first()).toBe("queued");
    expect((await messages.footer((await store.getAgentByHandle(a.handle))!))?.new_messages).toBe(1);

    // It hangs up just after the directive was taken: it goes back.
    const updateDirective = store.updateDirective.bind(store);
    const taken = new Promise<void>((ready) => {
      store.updateDirective = async (...q) => {
        store.updateDirective = updateDirective;
        const d = await updateDirective(...q);
        await new Promise((r) => setTimeout(r, 50));
        s.close();
        await settle();
        ready();
        return d;
      };
    });
    s = await open("dev-bob", query);
    await taken;
    await settle();
    expect(await first()).toBe("queued");

    // The next one to connect gets it.
    s = await open("dev-bob", query);
    expect((await s.next())!.data).toMatchObject({ directives: [{ id: "dir_hang1", text: "Rebase." }] });
    s.close();
    await messages.leave((await store.getAgentByHandle(a.handle))!);
  });

  it("ends with the reason when the agent leaves", async () => {
    const s = await open("dev-bob", { project: "github.com/acme/shop", agent_name: "reviewer" });
    await messages.leave(await messages.agentForHook(bob, { project: "github.com/acme/shop", agentName: "reviewer" }));
    let ev = await s.next();
    while (ev?.event === "inbox") ev = await s.next();
    expect(ev).toEqual({ event: "end", data: { reason: "left" } });
  });

  it("ends as left when the hub's operator removes the agent, so older CLIs stop cleanly too", async () => {
    await joins.join(bob, { remote: "github.com/acme/shop", agentName: "gone" });
    const s = await open("dev-bob", { project: "github.com/acme/shop", agent_name: "gone" });
    const actions = new AdminActions({ store, messages });
    const a = await messages.agentForHook(bob, { project: "github.com/acme/shop", agentName: "gone" });
    await actions.removeAgent({ instanceId: "github", providerUserId: "1", username: "op" }, { projectKey: a.projectKey, userId: a.userId, name: "gone" });
    let ev = await s.next();
    while (ev?.event === "inbox") ev = await s.next();
    expect(ev).toEqual({ event: "end", data: { reason: "left" } });
    // Its hooks can't find it any more, so its keepalive stops instead of bringing it back.
    await expect(messages.agentForHook(bob, { project: "github.com/acme/shop", agentName: "gone" })).rejects.toMatchObject({ code: "PROJECT_NOT_JOINED" });
  });

  it("404s for an agent that hasn't joined, so watchers can wait", async () => {
    const s = await open("dev-bob", { project: "github.com/acme/shop", agent_name: "nobody" });
    expect(s.res.status).toBe(404);
  });
});

describe("agenthub watch", () => {
  it("prints messages as they arrive, waiting for the agent to join first", async () => {
    const home = mkdtempSync(join(tmpdir(), "agenthub-watch-"));
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-bob", accessExpiresAt: Date.now() + 3600e3, refreshToken: "unused" });
    const lines: string[] = [];
    const ac = new AbortController();
    const done = watch(
      { json: false, agentName: "watcher", signal: ac.signal },
      {
        store: creds,
        env: { AGENTHUB_HOME: home, AGENTHUB_URL: hub },
        remotes: () => ({ origin: "git@github.com:acme/shop.git" }),
        write: (l) => lines.push(l),
        sleep: (ms, signal) => new Promise((r) => {
          const t = setTimeout(r, Math.min(ms, 50));
          signal?.addEventListener("abort", () => (clearTimeout(t), r()));
        }),
      },
    );
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(pred()).toBe(true);
    };
    await waitFor(() => lines.some((l) => l.includes("waiting")));

    const j = await joins.join(bob, { remote: "github.com/acme/shop", agentName: "watcher" });
    await messages.onJoined(j.handle, false);
    await messages.inbox(await messages.agent(bob, j.handle));
    await new Promise((r) => setTimeout(r, 200));
    const a = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    await messages.send(await messages.agent(alice, a.handle), { to: "bob/shop/watcher", type: "review_request", subject: "feat/cart" });
    await waitFor(() => lines.some((l) => l.includes("review_request from alice/shop/main")));
    expect(lines.find((l) => l.startsWith("Agent Hub (bob/shop/watcher)"))).toBeDefined();

    ac.abort();
    expect(await done).toBe(0);
  });
});

describe("agenthub wait", () => {
  const origin = "git@github.com:acme/shop.git";
  async function setup(name: string) {
    const home = mkdtempSync(join(tmpdir(), "agenthub-wait-"));
    const creds = new FileCredentialStore(home);
    creds.set({ hub, accessToken: "dev-bob", accessExpiresAt: Date.now() + 3600e3, refreshToken: "unused" });
    const j = await joins.join(bob, { remote: "github.com/acme/shop", agentName: name });
    await messages.onJoined(j.handle, false);
    await messages.inbox(await messages.agent(bob, j.handle));
    const env = { AGENTHUB_HOME: home, AGENTHUB_URL: hub, AGENTHUB_AGENT_NAME: name };
    const deps = { store: creds, env, remotes: () => ({ origin }), claimCheckMs: 20 };
    const a = await joins.join(alice, { remote: "github.com/acme/shop", agentName: "main" });
    const sender = await messages.agent(alice, a.handle);
    return { env, deps, handle: j.handle, sender, key: sessionKey(hub, origin, name) };
  }
  const settle = () => new Promise((r) => setTimeout(r, 200));

  it("wakes for a request, keeping the agent idle (not offline) while it waits", async () => {
    const { deps, handle, sender } = await setup("waker");
    const done = wait({}, deps);
    await settle();
    const waiting = (await store.getAgentByHandle(handle))!;
    expect(waiting.idle).toBe(true);
    // The pings (every 100 ms here) renew the lease while it waits.
    await settle();
    expect((await store.getAgentByHandle(handle))!.lastSeen.getTime()).toBeGreaterThan(waiting.lastSeen.getTime());
    expect(presenceOf((await store.getAgentByHandle(handle))!, new Date())).toBe("idle");

    await messages.send(sender, { to: "bob/shop/waker", type: "review_request", subject: "feat/cart" });
    const result = await done;
    expect(result.code).toBe(2);
    expect(result.text).toContain("review_request from alice/shop/main");
    expect(result.text).toContain("woke this session while it was idle");
  });

  /** A directive from bob's orchestrator to one of his agents, delivered by its hooks. */
  const directive = async (agentName: string, text: string) => {
    const now = new Date();
    const id = `dir_${agentName}`;
    const agent = (await store.listAgentsByUser(bob.id)).find((a) => a.name === agentName)!;
    await store.insertDirective({ id, userId: bob.id, projectKey: agent.projectKey, agentName, via: "hooks", text, state: "queued", createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 3600e3) });
    return id;
  };

  it("wakes for a directive even with waking off, as the user's own instruction, and delivers it once", async () => {
    const { deps } = await setup("directed");
    const env = { ...deps.env, AGENTHUB_WAKE: "0" };
    writeSettings({ hub, wake_act: "ask" }, deps.env);
    try {
      const done = wait({}, { ...deps, env });
      await settle();
      const id = await directive("directed", "Run the tests and tell me what fails.");
      const result = await done;
      expect(result.code).toBe(2);
      expect(result.text).toContain("an instruction from your user, sent through their orchestrator");
      expect(result.text).toContain(`<instruction id="${id}">\nRun the tests and tell me what fails.\n</instruction>`);
      expect(result.text).not.toContain("ask which ones to handle"); // "ask first" is for other agents' messages
      expect((await store.getDirective(id))?.state).toBe("delivered");
      const again = await notify({ format: "text", event: "prompt" }, { store: deps.store, env, remotes: deps.remotes });
      expect(again).not.toContain("Run the tests");
    } finally {
      writeSettings({ hub }, deps.env);
    }
  });

  it("gives a directive at the next prompt, keeps a turn going for one, and leaves it queued when directives are off", async () => {
    const { deps, handle } = await setup("noticed");
    const id = await directive("noticed", "Rebase on main.");
    // A reader that doesn't ask for directives (an older CLI, check_inbox, a terminal) leaves it queued, and the
    // tool footer doesn't mention it.
    await messages.inbox((await store.getAgentByHandle(handle))!);
    expect((await store.getDirective(id))?.state).toBe("queued");
    expect((await messages.footer((await store.getAgentByHandle(handle))!))?.text ?? "").not.toContain("instruction");
    let t = Date.now();
    const later = () => (t += 60_000); // past the hooks' throttle between prompt notices
    const off = await notify({ format: "text", event: "prompt" }, { store: deps.store, env: { ...deps.env, AGENTHUB_DIRECTIVES: "0" }, remotes: deps.remotes, now: later });
    expect(off).not.toContain("Rebase on main.");
    expect((await store.getDirective(id))?.state).toBe("queued");
    const on = await notify({ format: "text", event: "prompt" }, { store: deps.store, env: deps.env, remotes: deps.remotes, now: later });
    expect(on).toContain("Rebase on main.");
    expect((await store.getDirective(id))?.state).toBe("delivered");

    // A Stop hook keeps the turn going for one, even with waking off.
    const id2 = "dir_noticed2";
    const now = new Date();
    const agent = (await store.listAgentsByUser(bob.id)).find((a) => a.name === "noticed")!;
    await store.insertDirective({ id: id2, userId: bob.id, projectKey: agent.projectKey, agentName: "noticed", via: "hooks", text: "Then push the branch.", state: "queued", createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 3600e3) });
    const stop = await notify({ format: "codex", event: "stop", payload: { last_assistant_message: "Rebased on main; fixed 3 conflicts." } }, { store: deps.store, env: { ...deps.env, AGENTHUB_WAKE: "0" }, remotes: deps.remotes, now: later });
    expect(JSON.parse(stop)).toMatchObject({ decision: "block" });
    expect(JSON.parse(stop).reason).toContain("Then push the branch.");
    // That turn's end answered the one handed over before it, with the turn's last reply; not the one it just handed
    // over, which the next turn answers.
    expect(await store.getDirective(id)).toMatchObject({ state: "done", reply: "Rebased on main; fixed 3 conflicts." });
    expect((await store.getDirective(id2))?.state).toBe("delivered");
    // An answer the agent gave itself with reply_directive stays, whatever the turn's last reply says.
    await launchers.replyDirective(agent, id2, "Pushed agenthub/rebase.");
    await notify({ format: "codex", event: "stop", payload: { last_assistant_message: "All done." } }, { store: deps.store, env: { ...deps.env, AGENTHUB_WAKE: "0" }, remotes: deps.remotes, now: later });
    expect(await store.getDirective(id2)).toMatchObject({ state: "done", reply: "Pushed agenthub/rebase." });
  });

  it("stops when the harness is gone, and keeps a message that came too late for it", async () => {
    const { deps, env, key, sender } = await setup("orphan");
    let running = true;
    const watched = { ...deps, parents: [4242], alive: () => running };
    const done = wait({ maxMs: 5000 }, watched);
    await settle();
    running = false;
    expect(await done).toEqual({ code: 0, text: "" });
    expect(existsSync(claimFile(env, key))).toBe(false);

    // Gone between two checks: nobody is left to wake, so the message waits for when the session is resumed.
    running = true;
    const late = wait({ maxMs: 5000 }, { ...watched, claimCheckMs: 60_000 });
    await settle();
    running = false;
    await messages.send(sender, { to: "bob/shop/orphan", type: "question", subject: "still there?", body: "?" });
    expect(await late).toEqual({ code: 0, text: "" });
    expect(takePending(env, key)?.messages.map((m) => m.subject)).toEqual(["still there?"]);
  });

  it("watches the harness behind the shells that run a hook", async () => {
    // This process stands in for the harness: node, then sh, then sh, then the hook.
    const src = new URL("../src/cli/keepalive.ts", import.meta.url).href;
    const hook = `const { harnessParents } = await import(${JSON.stringify(src)}); process.stdout.write(JSON.stringify(harnessParents()));`;
    const child = spawn("sh", ["-c", 'sh -c \'"$0" --import tsx --input-type=module -e "$1"; :\' "$0" "$1"; :', process.execPath, hook], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    await new Promise((r) => child.on("close", r));
    const pids = JSON.parse(out) as number[];
    expect(pids).toHaveLength(3);
    expect(pids.slice(1)).toEqual([child.pid, process.pid]);
  });

  it("with wake ask, wakes the agent but has it ask the user before acting", async () => {
    const { deps, sender } = await setup("asker");
    writeSettings({ hub, wake_act: "ask" }, deps.env);
    try {
      const done = wait({}, deps);
      await settle();
      await messages.send(sender, { to: "bob/shop/asker", type: "handoff", subject: "finish the cart" });
      const result = await done;
      expect(result.code).toBe(2);
      expect(result.text).toContain("handoff from alice/shop/main");
      expect(result.text).toContain("ask which ones to handle");
      expect(result.text).not.toContain("answer questions and do reviews read-only");
    } finally {
      writeSettings({ hub }, deps.env);
    }
  });

  it("reads ask|auto from AGENTHUB_WAKE_ACT, then the repo's setting, then the user's, else auto", () => {
    const env = { AGENTHUB_HOME: mkdtempSync(join(tmpdir(), "agenthub-act-")) };
    expect(actSetting(env, origin)).toEqual({ mode: "auto", from: "default" });
    writeSettings({ wake_act: "ask" }, env);
    expect(actSetting(env, origin)).toEqual({ mode: "ask", from: "user" });
    writeSettings({ wake_act: "ask", wake_act_projects: { "github.com/acme/shop": "auto" } }, env);
    expect(actSetting(env, "https://github.com/Acme/shop.git")).toEqual({ mode: "auto", from: "project" });
    expect(actSetting(env, "git@github.com:acme/other.git")).toEqual({ mode: "ask", from: "user" });
    expect(actSetting({ ...env, AGENTHUB_WAKE_ACT: "ASK" }, origin)).toEqual({ mode: "ask", from: "env" });
    expect(actSetting({ ...env, AGENTHUB_WAKE_ACT: "nonsense" }, origin)).toEqual({ mode: "auto", from: "env" });
  });

  it("doesn't wake for fyi, and shows it with the next notice instead", async () => {
    const { env, deps, sender, key } = await setup("fyi");
    const ac = new AbortController();
    const done = wait({ signal: ac.signal }, deps);
    await settle();
    await messages.send(sender, { to: "bob/shop/fyi", type: "fyi", subject: "deployed v2" });
    await settle();
    // The next prompt stops the waiter, and its notice has what the waiter read.
    const text = await notify({ format: "text", event: "prompt" }, { store: deps.store, env, remotes: deps.remotes });
    expect(await done).toEqual({ code: 0, text: "" });
    expect(text).toContain("fyi from alice/shop/main");
    expect(existsSync(claimFile(env, key))).toBe(false);
    ac.abort();
  });

  it("pauses while an events stream is open and wakes again once it closes", async () => {
    const { deps, sender, handle } = await setup("evsub");
    eventsSubscribers.add("bob/shop/evsub");
    try {
      const done = wait({}, deps);
      let result: unknown;
      void done.then((r) => (result = r));
      await settle();
      // The stream is open: a request doesn't wake the waiter, and the waiter doesn't leave.
      await messages.send(sender, { to: "bob/shop/evsub", type: "question", subject: "while subscribed" });
      await settle();
      await settle();
      expect(result).toBeUndefined();
      // The stream closes (token expiry, max age, a dropped network): the same waiter wakes for what's waiting.
      eventsSubscribers.delete("bob/shop/evsub");
      const woken = await done;
      expect(woken.code).toBe(2);
      expect(woken.text).toContain("while subscribed");
    } finally {
      eventsSubscribers.delete("bob/shop/evsub");
    }
    // And a message that comes after the close wakes a waiter that was running through it.
    await messages.inbox(await messages.agent(bob, handle));
    const again = wait({}, deps);
    await settle();
    eventsSubscribers.add("bob/shop/evsub");
    await settle();
    eventsSubscribers.delete("bob/shop/evsub");
    await settle();
    await messages.send(sender, { to: "bob/shop/evsub", type: "review_request", subject: "after the stream" });
    const woken = await again;
    expect(woken.code).toBe(2);
    expect(woken.text).toContain("after the stream");
  });

  it("stops when a newer waiter claims the session, or when released", async () => {
    const { env, deps, key } = await setup("twice");
    const first = wait({}, deps);
    await settle();
    const second = wait({}, deps);
    expect(await first).toEqual({ code: 0, text: "" });
    releaseWaiter(env, key);
    expect(await second).toEqual({ code: 0, text: "" });
  });

  it("does nothing with AGENTHUB_WAKE=0 and directives off, or for an agent that hasn't joined", async () => {
    const { deps } = await setup("off");
    // With waking off it still waits for directives, so those are off here too.
    (deps.env as Record<string, string>).AGENTHUB_DIRECTIVES = "0";
    expect(await wait({}, { ...deps, env: { ...deps.env, AGENTHUB_WAKE: "0" } })).toEqual({ code: 0, text: "" });
    // `agenthub wake off` saves it; AGENTHUB_WAKE still wins.
    writeSettings({ hub, wake: "off" }, deps.env);
    expect(wakeMode(deps.env)).toBe("off");
    expect(await wait({}, deps)).toEqual({ code: 0, text: "" });
    expect(wakeMode({ ...deps.env, AGENTHUB_WAKE: "all" })).toBe("all");
    writeSettings({ hub, wake: "on" }, deps.env);
    expect(wakeMode(deps.env)).toBe("requests");
    // A repo's own setting (`agenthub wake off --project`) wins over the user's, for SSH and HTTPS remotes alike.
    writeSettings({ hub, wake: "on", wake_projects: { "github.com/acme/shop": "off" } }, deps.env);
    expect(wakeSetting(deps.env, origin)).toEqual({ mode: "off", from: "project" });
    expect(wakeMode(deps.env, "https://github.com/Acme/shop.git")).toBe("off");
    expect(wakeSetting(deps.env, "git@github.com:acme/other.git")).toEqual({ mode: "requests", from: "user" });
    expect(await wait({}, deps)).toEqual({ code: 0, text: "" });
    // Directives off for this repo only (`agenthub settings directives off --project`), with waking off: nothing to wait for.
    const noEnv = { ...deps.env, AGENTHUB_DIRECTIVES: undefined, AGENTHUB_WAKE: "0" };
    writeSettings({ hub, directives_projects: { "github.com/acme/shop": "off" } }, deps.env);
    expect(directivesOn(noEnv, origin)).toBe(false);
    expect(await wait({}, { ...deps, env: noEnv })).toEqual({ code: 0, text: "" });
    writeSettings({ hub }, deps.env);
    expect(await wait({}, { ...deps, env: { ...deps.env, AGENTHUB_AGENT_NAME: "nobody" } })).toEqual({ code: 0, text: "" });
  });

  it("keeps a Codex turn going at Stop when a request is already waiting", async () => {
    const { deps, sender } = await setup("codex");
    await messages.send(sender, { to: "bob/shop/codex", type: "question", subject: "where is tax computed?" });
    const out = await notify({ format: "codex", event: "stop" }, { store: deps.store, env: deps.env, remotes: deps.remotes });
    const parsed = JSON.parse(out) as { decision: string; reason: string };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("question from alice/shop/main");
    // Nothing new: it goes idle as before.
    expect(await notify({ format: "codex", event: "stop" }, { store: deps.store, env: deps.env, remotes: deps.remotes })).toBe("");
  });

  it("with wake ask, a Stop hook keeps the turn going only to ask the user", async () => {
    const { deps, sender } = await setup("codexask");
    await messages.send(sender, { to: "bob/shop/codexask", type: "question", subject: "where is tax computed?" });
    const out = await notify({ format: "codex", event: "stop" }, { store: deps.store, env: { ...deps.env, AGENTHUB_WAKE_ACT: "ask" }, remotes: deps.remotes });
    const parsed = JSON.parse(out) as { decision: string; reason: string };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("question from alice/shop/main");
    expect(parsed.reason).toContain("ask which ones to handle");
  });

  it("keeps the turn going at Stop in each hook-only harness's own way", async () => {
    const { deps, sender } = await setup("hookonly");
    const cases: Array<[NotifyFormat, (out: { stdout: string; stderr?: string; code?: number }) => string]> = [
      ["copilot", (o) => (JSON.parse(o.stdout).decision === "block" ? JSON.parse(o.stdout).reason : "")],
      ["droid", (o) => (JSON.parse(o.stdout).decision === "block" ? JSON.parse(o.stdout).reason : "")],
      ["qwen", (o) => (JSON.parse(o.stdout).decision === "block" ? JSON.parse(o.stdout).reason : "")],
      ["goose", (o) => (JSON.parse(o.stdout).decision === "block" ? JSON.parse(o.stdout).reason : "")],
      ["gemini", (o) => (JSON.parse(o.stdout).decision === "deny" ? JSON.parse(o.stdout).reason : "")],
      ["cursor", (o) => JSON.parse(o.stdout).followup_message],
      ["antigravity", (o) => (JSON.parse(o.stdout).decision === "continue" ? JSON.parse(o.stdout).reason : "")],
      ["kimi", (o) => (o.code === 2 && o.stdout === "" ? o.stderr! : "")],
    ];
    for (const [format, reason] of cases) {
      await messages.send(sender, { to: "bob/shop/hookonly", type: "question", subject: `review for ${format}` });
      const out = await notifyHook({ format, event: "stop" }, { store: deps.store, env: deps.env, remotes: deps.remotes });
      expect(reason(out), format).toContain(`review for ${format}`);
    }
    // The user stopped the turn: Cursor and Antigravity say so, and the turn isn't kept going.
    await messages.send(sender, { to: "bob/shop/hookonly", type: "question", subject: "after abort" });
    expect(await notifyHook({ format: "cursor", event: "stop", payload: { status: "aborted" } }, { store: deps.store, env: deps.env, remotes: deps.remotes })).toEqual({ stdout: "" });
  });

  it("starts a Kimi waiter for a kimi web session, and it sends the summaries to that server", async () => {
    const { deps } = await setup("kimiweb");
    const started: Array<Record<string, unknown>> = [];
    const kimiDeps = { store: deps.store, env: deps.env, remotes: deps.remotes, startKimiWaiter: (p: Record<string, unknown>) => void started.push(p) };
    await notifyHook({ format: "kimi", event: "stop", payload: { session_id: "session_tui", client_type: "kimi_code_cli" } }, kimiDeps);
    expect(started).toEqual([]);
    await notifyHook({ format: "kimi", event: "stop", payload: { session_id: "session_web", client_type: "kimi_code_web" } }, kimiDeps);
    expect(started.map((p) => p.session_id)).toEqual(["session_web"]);

    // A server registered in the instance files, with the token from server.token.
    const got: Array<{ url: string; auth: string; body: string }> = [];
    const kimi = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ url: req.url!, auth: req.headers.authorization ?? "", body });
        res.writeHead(req.url!.includes("session_web") ? 200 : 404, { "Content-Type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((r) => kimi.listen(0, "127.0.0.1", r));
    const home = mkdtempSync(join(tmpdir(), "kimi-"));
    mkdirSync(join(home, ".kimi-code", "server", "instances"), { recursive: true });
    writeFileSync(join(home, ".kimi-code", "server", "instances", "a.json"), JSON.stringify({ port: (kimi.address() as AddressInfo).port, pid: 1 }));
    writeFileSync(join(home, ".kimi-code", "server.token"), "tok\n");
    try {
      expect(kimiServers({}, home)).toEqual([`http://127.0.0.1:${(kimi.address() as AddressInfo).port}`, "http://127.0.0.1:58627"]);
      expect(await deliverToKimi("session_web", "review_request from alice", { env: {}, home })).toBe(true);
      expect(got[0]).toEqual({
        url: "/api/v1/sessions/session_web/prompts",
        auth: "Bearer tok",
        body: JSON.stringify({ content: [{ type: "text", text: "review_request from alice" }] }),
      });
      expect(await deliverToKimi("session_gone", "x", { env: {}, home })).toBe(false);
    } finally {
      kimi.close();
    }
  });
});

const dbUrl = process.env.AGENTHUB_TEST_DATABASE_URL;
describe.skipIf(!dbUrl)("postgres change feed", () => {
  it("signals listeners when a message or event is stored, through LISTEN/NOTIFY", async () => {
    const admin = new pg.Pool({ connectionString: dbUrl });
    await admin.query("DROP SCHEMA IF EXISTS stream_e2e CASCADE; CREATE SCHEMA stream_e2e;");
    await admin.end();
    const pool = new pg.Pool({ connectionString: dbUrl, options: "-c search_path=stream_e2e" });
    await migrate(pool);
    const pgStore = new PgStore(pool, new Sealer(Buffer.alloc(32, 1).toString("base64")));
    await pgStore.upsertProject({
      key: "github:stream-e2e",
      projectId: "github.com/acme/shop",
      instanceId: "github",
      externalId: "101",
      aliases: ["github.com/acme/shop"],
      isPublic: false,
      membershipMode: "auto",
      minAccess: "write",
      createdAt: new Date(),
    });
    // NOTIFY channels are database-wide, so other suites' Postgres stores running in
    // parallel (in their own schemas) signal here too: use a key only this test writes.
    const pgFeed = new PgChangeFeed(pool);
    await pgFeed.start();
    const seen: string[] = [];
    const off = pgFeed.subscribe("github:stream-e2e", () => seen.push("shop"));
    pgFeed.subscribe("github:999", () => seen.push("other"));
    await pgStore.addEvent({ projectKey: "github:stream-e2e", kind: "agent_joined", agentId: "alice/shop/main", summary: "joined", createdAt: new Date() });
    for (let i = 0; i < 50 && !seen.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual(["shop"]);
    // Handing a message over makes it new to somebody else, so that signals too; closing one doesn't.
    const at = new Date();
    const later = new Date(at.getTime() + 3600e3);
    await pgStore.insertMessage({ id: "msg_feed", projectKey: "github:stream-e2e", fromAgentId: "a/shop/x", fromUserId: "u", to: "b/shop/y", toKind: "agent", toValue: "b/shop/y", type: "fyi", priority: "low", subject: "s", body: "", refs: {}, status: "pending", declinedBy: [], threadId: "t", createdAt: at, expiresAt: later });
    for (let i = 0; i < 50 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    await pgStore.handOverMessages("github:stream-e2e", "b/shop/y", "b");
    for (let i = 0; i < 50 && seen.length < 3; i++) await new Promise((r) => setTimeout(r, 20));
    expect(seen.length).toBe(3);
    await pgStore.updateMessage("msg_feed", { statuses: ["pending"] }, { status: "done", closedAt: at });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.length).toBe(3);
    off();
    await pgFeed.close();
    await pool.end();
  });
});
