import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryAuthStore, type AuthStore } from "../src/auth/store.js";
import { migrate } from "../src/db/migrate.js";
import { PgStore } from "../src/db/pg-store.js";
import { Sealer } from "../src/db/seal.js";
import { MemoryStore, type Store } from "../src/projects/store.js";

/**
 * The same contract runs against the in-memory stores and, when
 * AGENTHUB_TEST_DATABASE_URL is set, against Postgres.
 */

const KEY = Buffer.alloc(32, 7).toString("base64");
const t0 = new Date("2026-11-11T12:00:00Z");

type Both = Store & AuthStore;

/** `old` stores an invite the way hubs did before invites kept the exact username. */
function contract(name: string, make: () => Promise<Both>, old: (projectKey: string, login: string) => Promise<unknown>) {
  describe(`store contract: ${name}`, () => {
    let s: Both;
    beforeAll(async () => {
      s = await make();
    });

    it("creates users with unique, sanitised logins and finds them by identity", async () => {
      const a = await s.createUser("Alice Smith", t0);
      const b = await s.createUser("alice-smith", t0);
      expect(a.login).toBe("alice-smith");
      expect(b.login).toBe("alice-smith-2");
      await s.linkIdentity(a.id, { instanceId: "github", providerUserId: "1", username: "Alice" });
      expect((await s.findUserByIdentity("github", "1"))?.id).toBe(a.id);
      expect(await s.findUserByIdentity("gitlab", "1")).toBeUndefined();
    });

    it("stores machines, updates them in place, and lists a user's newest first", async () => {
      const u = await s.createUser("mira", t0);
      const m1 = { id: "m_1", userId: u.id, familyId: "fam_a", name: "box", os: "linux", harnesses: [{ id: "codex", version: "1.2" }], projectKeys: ["github:1"], createdAt: t0, lastSeen: t0 };
      await s.putMachine(m1);
      await s.putMachine({ ...m1, id: "m_2", name: "mac", os: "darwin", harnesses: [], projectKeys: [], createdAt: new Date(t0.getTime() + 1000) });
      const later = new Date(t0.getTime() + 60_000);
      await s.putMachine({ ...m1, familyId: "fam_b", lastSeen: later, revokedAt: later });
      expect(await s.getMachine("m_1")).toEqual({ ...m1, familyId: "fam_b", lastSeen: later, revokedAt: later, capabilities: [] });
      expect((await s.listMachines(u.id)).map((m) => m.id)).toEqual(["m_2", "m_1"]);
      expect(await s.getMachine("m_nope")).toBeUndefined();
      expect(await s.listMachines("someone-else")).toEqual([]);
    });

    it("never un-revokes a machine, and only renews last-seen for its own credential while not revoked", async () => {
      const u = await s.createUser("nils", t0);
      const m = { id: "m_3", userId: u.id, familyId: "fam_x", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t0, lastSeen: t0 };
      await s.putMachine(m);
      const t1 = new Date(t0.getTime() + 1000);
      expect((await s.touchMachine("m_3", "fam_x", t1))?.lastSeen).toEqual(t1);
      expect(await s.touchMachine("m_3", "fam_other", t1)).toBeUndefined();
      expect((await s.revokeMachine("m_3", t1))?.revokedAt).toEqual(t1);
      expect((await s.revokeMachine("m_3", new Date(t1.getTime() + 5)))?.revokedAt).toEqual(t1); // keeps the first time
      expect(await s.touchMachine("m_3", "fam_x", t1)).toBeUndefined();
      // A write from a copy read before the revoke can't clear it.
      await s.putMachine({ ...m, lastSeen: t1 });
      expect((await s.getMachine("m_3"))?.revokedAt).toEqual(t1);
      expect(await s.revokeMachine("m_none", t1)).toBeUndefined();
    });

    it("stores workers and hands out each machine's commands until they're acknowledged or expire", async () => {
      const u = await s.createUser("wren", t0);
      await s.putMachine({ id: "m_w", userId: u.id, familyId: "f", name: "box", os: "linux", harnesses: [{ id: "codex", startable: true }], projectKeys: [], capabilities: ["start"], createdAt: t0, lastSeen: t0 });
      expect((await s.getMachine("m_w"))?.capabilities).toEqual(["start"]);
      const w = { id: "wk_1", userId: u.id, machineId: "m_w", projectKey: "github:1", agentName: "w-00000001", harness: "codex", level: "read" as const, state: "starting" as const, task: "do it", createdAt: t0, updatedAt: t0 };
      await s.putWorker(w);
      await s.putWorker({ ...w, id: "wk_2", createdAt: new Date(t0.getTime() + 1000), model: "o4" });
      const later = new Date(t0.getTime() + 5000);
      await s.putWorker({ ...w, state: "idle", reply: "hi", updatedAt: later });
      expect(await s.getWorker("wk_1")).toEqual({ ...w, state: "idle", reply: "hi", updatedAt: later });
      expect((await s.listWorkers(u.id, 10)).map((x) => x.id)).toEqual(["wk_2", "wk_1"]);
      expect((await s.listWorkers(u.id, 1)).map((x) => x.id)).toEqual(["wk_2"]);
      expect((await s.listMachineWorkers("m_w")).length).toBe(2);
      // Activity is set on its own; a later write of the worker keeps it.
      const activity = [{ at: t0.toISOString(), kind: "tool" as const, text: "$ npm test" }];
      await s.setWorkerActivity("wk_1", activity);
      await s.putWorker({ ...w, state: "idle", reply: "hi", updatedAt: later });
      expect((await s.getWorker("wk_1"))?.activity).toEqual(activity);

      const cmd = { id: "cmd_1", machineId: "m_w", workerId: "wk_1", kind: "start" as const, payload: { task: "do it" }, createdAt: t0, expiresAt: new Date(t0.getTime() + 60_000) };
      await s.insertCommand(cmd);
      await s.insertCommand({ ...cmd, id: "cmd_2", workerId: "wk_2", createdAt: new Date(t0.getTime() + 1), expiresAt: new Date(t0.getTime() + 1000) });
      expect((await s.pendingCommands("m_w", t0)).map((c) => c.id)).toEqual(["cmd_1", "cmd_2"]);
      expect((await s.ackCommand("m_w", "cmd_1", t0))?.ackedAt).toEqual(t0);
      expect(await s.ackCommand("m_other", "cmd_2", t0)).toBeUndefined();
      expect((await s.pendingCommands("m_w", t0)).map((c) => c.id)).toEqual(["cmd_2"]);
      const expired = await s.takeExpiredCommands(new Date(t0.getTime() + 2000));
      expect(expired.map((c) => c.id)).toEqual(["cmd_2"]);
      expect(await s.takeExpiredCommands(new Date(t0.getTime() + 3000))).toEqual([]); // returned once
      expect(await s.pendingCommands("m_w", t0)).toEqual([]);
    });

    it("queues directives per agent and route, delivers each once, and expires them", async () => {
      const u = await s.createUser("dora", t0);
      const d = { id: "dir_1", userId: u.id, projectKey: "github:1", agentName: "s-1", via: "hooks" as const, text: "do it", state: "queued" as const, createdAt: t0, updatedAt: t0, expiresAt: new Date(t0.getTime() + 60_000) };
      await s.insertDirective(d);
      await s.insertDirective({ ...d, id: "dir_2", createdAt: new Date(t0.getTime() + 1) });
      await s.insertDirective({ ...d, id: "dir_3", agentName: "s-2" });
      expect((await s.queuedDirectives(u.id, "github:1", "s-1", "hooks", t0)).map((x) => x.id)).toEqual(["dir_1", "dir_2"]);
      expect(await s.queuedDirectives(u.id, "github:1", "s-1", "launcher", t0)).toEqual([]);
      const later = new Date(t0.getTime() + 1000);
      expect((await s.updateDirective("dir_1", ["queued"], { state: "delivered" }, later))?.state).toBe("delivered");
      expect(await s.updateDirective("dir_1", ["queued"], { state: "delivered" }, later)).toBeUndefined(); // once
      expect(await s.updateDirective("dir_1", ["delivered"], { state: "done", reply: "ok" }, later)).toMatchObject({ state: "done", reply: "ok", text: "do it", updatedAt: later });
      expect((await s.getDirective("dir_1"))?.reply).toBe("ok");
      await s.expireDirectives(new Date(t0.getTime() + 120_000));
      expect((await s.getDirective("dir_2"))?.state).toBe("expired");
      expect((await s.getDirective("dir_1"))?.state).toBe("done");
      expect(await s.getDirective("dir_none")).toBeUndefined();
      // Closed ones go a week later; queued ones stay.
      await s.insertDirective({ ...d, id: "dir_4" });
      await s.purgeOrchestration(new Date(t0.getTime() + 7 * 24 * 3600e3));
      expect(await s.getDirective("dir_1")).toBeUndefined();
      expect(await s.getDirective("dir_2")).toBeUndefined();
      expect((await s.getDirective("dir_4"))?.state).toBe("queued");
    });

    it("changes a worker only from the states given, so of two ends only the first counts", async () => {
      const u = await s.createUser("cond", t0);
      await s.putMachine({ id: "m_c", userId: u.id, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t0, lastSeen: t0 });
      const w = { id: "wk_c1", userId: u.id, machineId: "m_c", folder: "~/notes", agentName: "w-0000000c", harness: "claude-code", level: "read" as const, state: "working" as const, task: "t", reply: "so far", createdAt: t0, updatedAt: t0 };
      await s.putWorker(w);
      const later = new Date(t0.getTime() + 1000);
      const running = ["starting", "working", "waiting_approval", "idle"] as const;
      const ends = await Promise.all(["one", "two"].map((error) => s.updateWorker("wk_c1", running, { state: "stopped", error }, later)));
      expect(ends.filter(Boolean)).toHaveLength(1);
      const won = ends.find(Boolean)!;
      expect(won).toMatchObject({ id: "wk_c1", folder: "~/notes", state: "stopped", reply: "so far", updatedAt: later }); // the rest stays
      expect(await s.updateWorker("wk_c1", running, { state: "idle" }, later)).toBeUndefined();
      expect(await s.getWorker("wk_c1")).toEqual(won);
      expect(await s.updateWorker("wk_none", running, { state: "idle" }, later)).toBeUndefined();
    });

    it("keeps the trigger that started a worker", async () => {
      const u = await s.createUser("tom", t0);
      await s.putMachine({ id: "m_t", userId: u.id, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t0, lastSeen: t0 });
      const w = { id: "wk_t1", userId: u.id, machineId: "m_t", projectKey: "github:1", agentName: "w-0000000t", harness: "claude-code", level: "read" as const, state: "starting" as const, task: "t", createdAt: t0, updatedAt: t0 };
      await s.putWorker({ ...w, trigger: "pr_opened" });
      await s.putWorker({ ...w, id: "wk_t2", agentName: "w-0000000u" });
      expect((await s.getWorker("wk_t1"))?.trigger).toBe("pr_opened");
      expect((await s.getWorker("wk_t2"))?.trigger).toBeUndefined();
      const listed = await s.listWorkers(u.id, 10);
      expect(listed.find((x) => x.id === "wk_t1")?.trigger).toBe("pr_opened");
      expect(listed.find((x) => x.id === "wk_t2")?.trigger).toBeUndefined();
    });

    it("stores a worker without a project, with its folder, and a directive to it without a project", async () => {
      const u = await s.createUser("fern", t0);
      await s.putMachine({ id: "m_f", userId: u.id, familyId: "f", name: "box", os: "darwin", harnesses: [], projectKeys: [], createdAt: t0, lastSeen: t0 });
      const w = { id: "wk_f1", userId: u.id, machineId: "m_f", folder: "/Users/a/notes", agentName: "w-0000000f", harness: "claude-code", level: "edit" as const, state: "starting" as const, task: "tidy", createdAt: t0, updatedAt: t0 };
      await s.putWorker(w);
      const got = await s.getWorker("wk_f1");
      expect(got).toEqual(w);
      expect(got?.projectKey).toBeUndefined();
      expect(got?.folder).toBe("/Users/a/notes");
      const listed = (await s.listWorkers(u.id, 10)).find((x) => x.id === "wk_f1");
      expect(listed?.folder).toBe("/Users/a/notes");
      expect(listed?.projectKey).toBeUndefined();
      const onMachine = (await s.listMachineWorkers("m_f")).find((x) => x.id === "wk_f1");
      expect(onMachine?.folder).toBe("/Users/a/notes");
      expect(onMachine?.projectKey).toBeUndefined();
      // A later write keeps the folder.
      const later = new Date(t0.getTime() + 1000);
      await s.putWorker({ ...w, state: "idle", reply: "done", updatedAt: later });
      expect(await s.getWorker("wk_f1")).toEqual({ ...w, state: "idle", reply: "done", updatedAt: later });
      // ...and the project and folder it started with, whatever a later write says.
      await s.putWorker({ ...w, projectKey: "github:778", folder: "/elsewhere", state: "working", updatedAt: later });
      expect(await s.getWorker("wk_f1")).toMatchObject({ folder: "/Users/a/notes", state: "working" });
      expect((await s.getWorker("wk_f1"))?.projectKey).toBeUndefined();
      await s.putWorker({ ...w, folder: undefined, state: "idle", updatedAt: later });
      expect((await s.getWorker("wk_f1"))?.folder).toBe("/Users/a/notes");
      // A project's workers never include it.
      await s.putWorker({ ...w, id: "wk_f2", agentName: "w-0000000g", projectKey: "github:777", folder: undefined });
      expect((await s.listProjectWorkers("github:777")).map((x) => x.id)).toEqual(["wk_f2"]);
      expect((await s.getWorker("wk_f2"))?.folder).toBeUndefined();

      const d = { id: "dir_f1", userId: u.id, agentName: "w-0000000f", workerId: "wk_f1", via: "launcher" as const, text: "and the rest", state: "queued" as const, createdAt: t0, updatedAt: t0, expiresAt: new Date(t0.getTime() + 60_000) };
      await s.insertDirective(d);
      const dir = await s.getDirective("dir_f1");
      expect(dir).toEqual(d);
      expect(dir?.projectKey).toBeUndefined();
      expect((await s.updateDirective("dir_f1", ["queued"], { state: "delivered" }, later))?.workerId).toBe("wk_f1");
    });

    it("keeps approvals pending until answered once or past their deadline", async () => {
      const u = await s.createUser("abe", t0);
      await s.putMachine({ id: "m_a", userId: u.id, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t0, lastSeen: t0 });
      await s.putWorker({ id: "wk_a", userId: u.id, machineId: "m_a", projectKey: "github:1", agentName: "w-0000000a", harness: "claude-code", level: "edit", state: "waiting_approval", task: "t", createdAt: t0, updatedAt: t0 });
      const a = { id: "apr_1", userId: u.id, workerId: "wk_a", tool: "Bash", summary: "npm test", state: "pending" as const, createdAt: t0, deadline: new Date(t0.getTime() + 60_000) };
      await s.insertApproval(a);
      await s.insertApproval({ ...a, id: "apr_2", createdAt: new Date(t0.getTime() + 1) });
      expect((await s.pendingApprovals(u.id)).map((x) => x.id)).toEqual(["apr_1", "apr_2"]);
      const at = new Date(t0.getTime() + 1000);
      expect(await s.answerApproval("apr_1", "allowed", at)).toEqual({ ...a, state: "allowed", answeredAt: at });
      expect(await s.answerApproval("apr_1", "denied", at)).toBeUndefined(); // once
      expect((await s.expireApprovals(new Date(t0.getTime() + 120_000))).map((x) => x.id)).toEqual(["apr_2"]);
      expect(await s.pendingApprovals(u.id)).toEqual([]);
      expect((await s.getApproval("apr_2"))?.state).toBe("expired");
      await s.insertApproval({ ...a, id: "apr_3" });
      await s.closeWorkerApprovals("wk_a", at);
      expect((await s.getApproval("apr_3"))?.state).toBe("expired");
      // Closed without the person's answer: the worker no longer needs it.
      await s.insertApproval({ ...a, id: "apr_4" });
      expect((await s.answerApproval("apr_4", "withdrawn", at))?.state).toBe("withdrawn");
      expect(await s.answerApproval("apr_4", "allowed", at)).toBeUndefined();
      await s.purgeOrchestration(new Date(t0.getTime() + 8 * 24 * 3600e3));
      expect(await s.getApproval("apr_1")).toBeUndefined();
    });

    it("logs what happens to a person's workers in order, and lists them by cursor", async () => {
      const u = await s.createUser("evie", t0);
      const v = await s.createUser("vic", t0);
      const at = (ms: number) => new Date(t0.getTime() + ms);
      const a = await s.addWorkerEvent({ userId: u.id, workerId: "wk_e1", kind: "replied", createdAt: at(1) });
      const b = await s.addWorkerEvent({ userId: v.id, workerId: "wk_e9", kind: "stopped", createdAt: at(2) });
      const c = await s.addWorkerEvent({ userId: u.id, workerId: "wk_e1", kind: "needs_approval", approvalId: "apr_e1", createdAt: at(3) });
      const d = await s.addWorkerEvent({ userId: u.id, workerId: "wk_e2", kind: "failed", createdAt: at(4) });
      const closed = await s.addWorkerEvent({ userId: v.id, workerId: "wk_e9", kind: "approval_closed", approvalId: "apr_e9", createdAt: at(5) });
      expect(closed).toMatchObject({ kind: "approval_closed", approvalId: "apr_e9" });
      // One sequence for everyone, strictly increasing.
      expect(b.seq).toBeGreaterThan(a.seq);
      expect(c.seq).toBeGreaterThan(b.seq);
      expect(d.seq).toBeGreaterThan(c.seq);
      expect(c).toEqual({ seq: c.seq, userId: u.id, workerId: "wk_e1", kind: "needs_approval", approvalId: "apr_e1", createdAt: at(3) });

      // Only that person's, after the given seq, oldest first, at most `limit`.
      expect(await s.listWorkerEvents(u.id, a.seq - 1, 10)).toEqual([a, c, d]);
      expect(await s.listWorkerEvents(u.id, a.seq, 10)).toEqual([c, d]);
      expect(await s.listWorkerEvents(u.id, a.seq - 1, 2)).toEqual([a, c]);
      expect(await s.listWorkerEvents(u.id, d.seq, 10)).toEqual([]);
      expect(await s.listWorkerEvents(v.id, 0, 10)).toEqual([b, closed]);
      expect(a).not.toHaveProperty("approvalId");

      // Gone a week later, like the workers they're about.
      const old = await s.addWorkerEvent({ userId: u.id, workerId: "wk_e0", kind: "replied", createdAt: new Date(t0.getTime() - 9 * 24 * 3600e3) });
      expect((await s.listWorkerEvents(u.id, 0, 10)).map((e) => e.seq)).toContain(old.seq);
      await s.purgeOrchestration(new Date(t0.getTime() - 7 * 24 * 3600e3));
      expect((await s.listWorkerEvents(u.id, 0, 10)).map((e) => e.seq)).toEqual([a.seq, c.seq, d.seq]);
    });

    it("finds a person's last event seq from before a time, or 0", async () => {
      const u = await s.createUser("seqa", t0);
      const v = await s.createUser("seqb", t0);
      const at = (ms: number) => new Date(t0.getTime() + ms);
      expect(await s.workerEventSeqBefore(u.id, at(100))).toBe(0);
      const a = await s.addWorkerEvent({ userId: u.id, workerId: "wk_s1", kind: "replied", createdAt: at(1) });
      const b = await s.addWorkerEvent({ userId: u.id, workerId: "wk_s1", kind: "replied", createdAt: at(5) });
      await s.addWorkerEvent({ userId: v.id, workerId: "wk_s9", kind: "replied", createdAt: at(2) });
      const c = await s.addWorkerEvent({ userId: u.id, workerId: "wk_s2", kind: "stopped", createdAt: at(9) });
      expect(await s.workerEventSeqBefore(u.id, at(1))).toBe(0); // before, not at
      expect(await s.workerEventSeqBefore(u.id, at(2))).toBe(a.seq);
      expect(await s.workerEventSeqBefore(u.id, at(9))).toBe(b.seq);
      expect(await s.workerEventSeqBefore(u.id, at(10))).toBe(c.seq);
      expect(await s.workerEventSeqBefore(v.id, at(1))).toBe(0);
    });

    it("never lets a reader by cursor skip one of a person's events written at the same time", async () => {
      const u = await s.createUser("cora", t0);
      const seen: number[] = [];
      let cursor = 0;
      const poll = async () => {
        for (const e of await s.listWorkerEvents(u.id, cursor, 1000)) {
          seen.push(e.seq);
          cursor = e.seq;
        }
      };
      let writing = true;
      const reader = (async () => {
        while (writing) await poll();
      })();
      const written = await Promise.all(
        Array.from({ length: 40 }, (_, i) => s.addWorkerEvent({ userId: u.id, workerId: `wk_c${i % 4}`, kind: "replied", createdAt: t0 })),
      );
      writing = false;
      await reader;
      await poll();
      // Every one exactly once, in order.
      expect(seen).toEqual(written.map((e) => e.seq).sort((x, y) => x - y));
    });

    it("keeps feedback newest first, and deletes it once old", async () => {
      const u = await s.createUser("fay", t0);
      const f = { id: "fb_a", userId: u.id, kind: "issue" as const, message: "broken", details: { harness: "codex" }, via: "agent" as const, projectKey: "github:1", agentId: "fay/shop/main", createdAt: t0 };
      await s.insertFeedback(f);
      await s.insertFeedback({ id: "fb_b", userId: u.id, kind: "feedback", message: "nice", details: {}, via: "cli", createdAt: new Date(t0.getTime() + 1000) });
      const listed = await s.listFeedback(10);
      expect(listed.slice(0, 2).map((x) => x.id)).toEqual(["fb_b", "fb_a"]);
      expect(listed.find((x) => x.id === "fb_a")).toEqual(f);
      await s.purgeFeedback(new Date(t0.getTime() + 500));
      expect((await s.listFeedback(10)).some((x) => x.id === "fb_a")).toBe(false);
    });

    it("keeps feedback sent from the dashboard", async () => {
      const u = await s.createUser("fern", t0);
      const f = { id: "fb_dash", userId: u.id, kind: "feedback" as const, message: "from the form", details: {}, via: "dashboard" as const, createdAt: new Date(t0.getTime() + 2000) };
      await s.insertFeedback(f);
      expect((await s.listFeedback(10)).find((x) => x.id === "fb_dash")).toEqual(f);
    });

    it("keeps one auto-start setting per person and project", async () => {
      const u = await s.createUser("gus", t0);
      const a = { userId: u.id, projectKey: "github:1", harness: "claude-code", createdAt: t0 };
      await s.putAutoStart(a);
      expect(await s.getAutoStart(u.id, "github:1")).toEqual(a);
      const later = new Date(t0.getTime() + 1000);
      await s.putAutoStart({ ...a, harness: "codex", machineId: "m_1", model: "o4", lastStartedAt: later, lastError: "offline" });
      expect(await s.getAutoStart(u.id, "github:1")).toEqual({ ...a, harness: "codex", machineId: "m_1", model: "o4", lastStartedAt: later, lastError: "offline" });
      await s.putAutoStart({ ...a, projectKey: "github:2" });
      expect((await s.listAutoStarts(u.id)).map((x) => x.projectKey).sort()).toEqual(["github:1", "github:2"]);
      await s.deleteAutoStart(u.id, "github:1");
      expect(await s.getAutoStart(u.id, "github:1")).toBeUndefined();
    });

    it("stores linked accounts and lists them", async () => {
      const u = await s.createUser("carol", t0);
      await s.putLinkedAccount({ userId: u.id, instanceId: "github", providerUserId: "9", accessToken: "gho_secret", refreshToken: "ghr_x", expiresAt: t0 });
      await s.putLinkedAccount({ userId: u.id, instanceId: "github", providerUserId: "9", accessToken: "gho_new" });
      const got = await s.getLinkedAccount(u.id, "github");
      expect(got?.accessToken).toBe("gho_new");
      expect(got?.refreshToken).toBeUndefined();
      expect((await s.listLinkedAccounts(u.id)).length).toBe(1);
    });

    it("upserts projects and finds them by any alias", async () => {
      await s.upsertProject({
        key: "github:101",
        projectId: "github.com/acme/shop",
        instanceId: "github",
        externalId: "101",
        aliases: ["github.com/acme/shop"],
        isPublic: false,
        membershipMode: "auto",
        minAccess: "write",
        createdAt: t0,
      });
      const p = (await s.getProjectByKey("github:101"))!;
      await s.upsertProject({ ...p, projectId: "github.com/acme/store", aliases: [...p.aliases, "github.com/acme/store"] });
      expect((await s.getProjectByAlias("github.com/acme/shop"))?.projectId).toBe("github.com/acme/store");
      expect(await s.getProjectByAlias("github.com/acme/nope")).toBeUndefined();
      expect((await s.listProjects()).map((x) => x.projectId)).toContain("github.com/acme/store");
    });

    it("follows a repo's path and visibility without touching the project's settings, and settings without touching the repo", async () => {
      const p = { key: "github:120", projectId: "github.com/acme/one", instanceId: "github", externalId: "120", aliases: ["github.com/acme/one"], isPublic: true, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t0 };
      await s.upsertProject(p);
      expect(await s.updateProjectSettings(p.key, { membershipMode: "approval" })).toMatchObject({ membershipMode: "approval", minAccess: "write" });
      expect(await s.updateProjectRepo(p.key, "github.com/acme/uno", false)).toMatchObject({ projectId: "github.com/acme/uno", aliases: ["github.com/acme/one", "github.com/acme/uno"], isPublic: false, membershipMode: "approval" });
      expect(await s.updateProjectSettings(p.key, { minAccess: "read" })).toMatchObject({ projectId: "github.com/acme/uno", isPublic: false, membershipMode: "approval", minAccess: "read" });
      expect(await s.getProjectByKey(p.key)).toEqual({ ...p, projectId: "github.com/acme/uno", aliases: ["github.com/acme/one", "github.com/acme/uno"], isPublic: false, membershipMode: "approval", minAccess: "read" });
      expect(await s.updateProjectRepo("github:none", "github.com/acme/none", false)).toBeUndefined();
      expect(await s.updateProjectSettings("github:none", { minAccess: "read" })).toBeUndefined();
    });

    it("gives a path to the repo that has it now, not the one that had it before", async () => {
      const p = { key: "github:121", projectId: "github.com/acme/reused", instanceId: "github", externalId: "121", aliases: ["github.com/acme/reused"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t0 };
      await s.upsertProject(p);
      await s.updateProjectRepo(p.key, "github.com/acme/moved", false);
      // Two projects with one alias, as hubs stored it before paths were released: the one that's there now wins.
      await s.upsertProject({ ...p, key: "github:122", externalId: "122", createdAt: new Date(t0.getTime() + 1000) });
      expect((await s.getProjectByAlias("github.com/acme/reused"))?.key).toBe("github:122");
      await s.updateProjectRepo("github:122", "github.com/acme/reused", false);
      expect((await s.getProjectByKey(p.key))?.aliases).toEqual(["github.com/acme/moved"]);
      expect((await s.getProjectByAlias("github.com/acme/moved"))?.key).toBe(p.key);
    });

    it("stores memberships and invites", async () => {
      const u = await s.createUser("dave", t0);
      await s.putMembership({ userId: u.id, projectKey: "github:101", role: "member", source: "repo-access", status: "pending", checkedAt: t0 });
      await s.putMembership({ userId: u.id, projectKey: "github:101", role: "member", source: "repo-access", status: "active", checkedAt: t0 });
      expect((await s.getMembership(u.id, "github:101"))?.status).toBe("active");
      expect(await s.hasInvite("github:101", "dave")).toBe(false);
      await s.addInvite("github:101", "dave");
      await s.addInvite("github:101", "dave");
      await s.addInvite("github:101", "carol");
      expect(await s.hasInvite("github:101", "dave")).toBe(true);
      expect((await s.listInvites("github:101")).sort()).toEqual(["carol", "dave"]);
      await s.deleteInvite("github:101", "carol");
      expect(await s.listInvites("github:101")).toEqual(["dave"]);
      // Not one from before exact matching: those are told apart, and inviting the name again makes it exact.
      expect(await s.hasOldInvite("github:101", "dave")).toBe(false);
      await old("github:101", "jane-doe");
      expect(await s.hasInvite("github:101", "jane-doe")).toBe(true);
      expect(await s.hasOldInvite("github:101", "jane-doe")).toBe(true);
      expect((await s.listInvites("github:101")).sort()).toEqual(["dave", "jane-doe"]);
      await s.addInvite("github:101", "jane-doe");
      expect(await s.hasOldInvite("github:101", "jane-doe")).toBe(false);
      await old("github:101", "sam");
      await s.deleteInvite("github:101", "sam");
      expect(await s.hasInvite("github:101", "sam")).toBe(false);
      await s.deleteInvite("github:101", "jane-doe");
      const e = await s.createUser("pending-pat", t0);
      await s.putMembership({ userId: e.id, projectKey: "github:101", role: "member", source: "repo-access", status: "pending", checkedAt: t0 });
      const all = await s.listProjectMemberships("github:101");
      expect(all.find((m) => m.userId === u.id)?.status).toBe("active");
      expect(all.find((m) => m.userId === e.id)?.status).toBe("pending");
      expect(all.every((m) => m.projectKey === "github:101")).toBe(true);
    });

    it("stores agents by name, moves handles, and retires old ones", async () => {
      const u = await s.createUser("erin", t0);
      const agent = { userId: u.id, projectKey: "github:101", name: "main", agentId: "erin/shop/main", handle: "ah_1", leaseExpiresAt: t0, card: { caps: ["review"] }, lastSeen: t0 };
      await s.putAgent(agent);
      await s.putAgent({ ...agent, handle: "ah_2" });
      await s.retireHandle("ah_1", "replaced");
      expect(await s.getAgentByHandle("ah_1")).toBeUndefined();
      expect((await s.getAgentByHandle("ah_2"))?.card).toEqual({ caps: ["review"] });
      expect(await s.handleRetiredReason("ah_1")).toBe("replaced");
      await s.deleteAgent("ah_2");
      expect(await s.getAgent(u.id, "github:101", "main")).toBeUndefined();
    });

    it("updates only the fields it's given on a live agent, never moves a cursor back, and never re-creates one", async () => {
      const u = await s.createUser("uma", t0);
      const later = new Date(t0.getTime() + 60e3);
      await s.putAgent({ userId: u.id, projectKey: "github:101", name: "main", agentId: "uma/shop/main", handle: "ah_uma", leaseExpiresAt: t0, card: { task: "a", branch: "b" }, lastSeen: t0, messageCursor: 5 });
      expect(await s.updateAgent("ah_uma", { card: { task: "c" }, eventCursor: 7 })).toMatchObject({ card: { task: "c", branch: "b" }, messageCursor: 5, eventCursor: 7, lastSeen: t0 });
      expect(await s.updateAgent("ah_uma", { lastSeen: later, leaseExpiresAt: later, idle: true, messageCursor: 4, eventCursor: 9 })).toMatchObject({ card: { task: "c", branch: "b" }, messageCursor: 5, eventCursor: 9, lastSeen: later, leaseExpiresAt: later, idle: true });
      expect(await s.updateAgent("ah_uma", {})).toMatchObject({ messageCursor: 5 });
      await Promise.all(["x", "y", "z"].map((k) => s.updateAgent("ah_uma", { card: { [k]: k } })));
      expect((await s.getAgentByHandle("ah_uma"))?.card).toEqual({ task: "c", branch: "b", x: "x", y: "y", z: "z" });
      await s.deleteAgent("ah_uma");
      expect(await s.updateAgent("ah_uma", { lastSeen: later })).toBeUndefined();
      expect(await s.getAgent(u.id, "github:101", "main")).toBeUndefined();
    });

    it("marks agents gone quiet once, and not one heard from since", async () => {
      const u = await s.createUser("quin", t0);
      const old = new Date(t0.getTime() - 3600e3);
      const base = { userId: u.id, projectKey: "github:101", leaseExpiresAt: t0, card: {} };
      await s.putAgent({ ...base, name: "quiet", agentId: "quin/shop/quiet", handle: "ah_quiet", lastSeen: old });
      await s.putAgent({ ...base, name: "back", agentId: "quin/shop/back", handle: "ah_back", lastSeen: old });
      await s.updateAgent("ah_back", { lastSeen: t0 });
      expect((await s.markStaleAgents(new Date(t0.getTime() - 60e3))).map((a) => a.agentId)).toEqual(["quin/shop/quiet"]);
      expect((await s.getAgentByHandle("ah_quiet"))?.offlineNotified).toBe(true);
      expect(await s.markStaleAgents(new Date(t0.getTime() - 60e3))).toEqual([]);
    });

    it("moves an agent to a name another agent held, keeping its handle", async () => {
      const u = await s.createUser("ivan", t0);
      const base = { userId: u.id, projectKey: "github:101", leaseExpiresAt: t0, card: {}, lastSeen: t0 };
      await s.putAgent({ ...base, name: "main", agentId: "ivan/shop/main", handle: "ah_held" });
      await s.putAgent({ ...base, name: "session-1", agentId: "ivan/shop/session-1", handle: "ah_mine", messageCursor: 3 });
      // What join does to rename: delete by handle first, since handles are unique, then write under the new name.
      await s.deleteAgent("ah_mine");
      await s.putAgent({ ...base, name: "main", agentId: "ivan/shop/main", handle: "ah_mine", messageCursor: 3 });
      expect(await s.getAgentByHandle("ah_held")).toBeUndefined();
      expect(await s.getAgentByHandle("ah_mine")).toMatchObject({ name: "main", messageCursor: 3 });
      expect(await s.getAgent(u.id, "github:101", "session-1")).toBeUndefined();
    });

    it("removes one agent for good, retiring its handle as removed", async () => {
      const u = await s.createUser("rhea", t0);
      const agent = { userId: u.id, projectKey: "github:101", name: "gone", agentId: "rhea/shop/gone", handle: "ah_gone", leaseExpiresAt: t0, card: { task: "x" }, lastSeen: t0 };
      await s.putAgent(agent);
      await s.putAgent({ ...agent, name: "stays", agentId: "rhea/shop/stays", handle: "ah_stays" });
      expect((await s.removeAgent(u.id, "github:101", "gone"))?.agentId).toBe("rhea/shop/gone");
      expect(await s.getAgent(u.id, "github:101", "gone")).toBeUndefined();
      expect(await s.getAgentByHandle("ah_gone")).toBeUndefined();
      expect(await s.handleRetiredReason("ah_gone")).toBe("removed");
      expect(await s.removeAgent(u.id, "github:101", "gone")).toBeUndefined(); // once
      expect((await s.getAgent(u.id, "github:101", "stays"))?.handle).toBe("ah_stays");
    });

    it("removes a project with everything on it, but leaves running workers to their launcher", async () => {
      const u = await s.createUser("otto", t0);
      const project = { key: "github:900", projectId: "github.com/acme/old", instanceId: "github", externalId: "900", aliases: ["github.com/acme/old"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t0 };
      await s.upsertProject(project);
      await s.upsertProject({ ...project, key: "github:901", projectId: "github.com/acme/keep", externalId: "901", aliases: ["github.com/acme/keep"] });
      await s.putMembership({ userId: u.id, projectKey: "github:900", role: "admin", source: "repo-access", status: "active", checkedAt: t0 });
      await s.putMembership({ userId: u.id, projectKey: "github:901", role: "admin", source: "repo-access", status: "active", checkedAt: t0 });
      await s.addInvite("github:900", "someone");
      const agent = { userId: u.id, projectKey: "github:900", name: "main", agentId: "otto/old/main", handle: "ah_old", leaseExpiresAt: t0, card: {}, lastSeen: t0 };
      await s.putAgent(agent);
      await s.putAgent({ ...agent, projectKey: "github:901", agentId: "otto/keep/main", handle: "ah_keep" });
      const msg = { projectKey: "github:900", fromAgentId: "otto/old/main", fromUserId: u.id, to: "@otto", toKind: "user" as const, toValue: "otto", type: "question" as const, priority: "low" as const, subject: "s", body: "b", refs: {}, status: "pending" as const, declinedBy: [], threadId: "t1", createdAt: t0, expiresAt: new Date(t0.getTime() + 3600e3) };
      const m = await s.insertMessage({ ...msg, id: "msg_old" });
      await s.insertMessage({ ...msg, id: "msg_keep", projectKey: "github:901", threadId: "t2" });
      await s.addEvent({ projectKey: "github:900", kind: "agent_joined", agentId: "otto/old/main", summary: "joined", createdAt: t0 });
      await s.putMachine({ id: "m_o", userId: u.id, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t0, lastSeen: t0 });
      const w = { id: "wk_done", userId: u.id, machineId: "m_o", projectKey: "github:900", agentName: "w-1", harness: "codex", level: "read" as const, state: "stopped" as const, task: "t", createdAt: t0, updatedAt: t0 };
      await s.putWorker(w);
      await s.putWorker({ ...w, id: "wk_live", agentName: "w-2", state: "working" });
      await s.putWorker({ ...w, id: "wk_other", projectKey: "github:901" });
      expect((await s.listProjectWorkers("github:900")).map((x) => x.id).sort()).toEqual(["wk_done", "wk_live"]);
      const d = { id: "dir_o1", userId: u.id, projectKey: "github:900", agentName: "main", via: "hooks" as const, text: "x", state: "queued" as const, createdAt: t0, updatedAt: t0, expiresAt: new Date(t0.getTime() + 60_000) };
      await s.insertDirective(d);
      await s.insertDirective({ ...d, id: "dir_o2", agentName: "w-2", via: "launcher", workerId: "wk_live" });
      await s.putAutoStart({ userId: u.id, projectKey: "github:900", harness: "codex", createdAt: t0 });
      await s.putTrigger({ userId: u.id, projectKey: "github:900", event: "pr_opened", harness: "codex", includeForks: false, createdAt: t0 });
      await s.insertNote({ id: "note_old", projectKey: "github:900", authorUserId: u.id, author: "otto/old/main", text: "old", createdAt: t0 });
      await s.insertNote({ id: "note_keep", projectKey: "github:901", authorUserId: u.id, author: "@otto", text: "keep", createdAt: t0 });

      const removed = await s.removeProject("github:900");
      expect(removed?.project.projectId).toBe("github.com/acme/old");
      expect(removed?.agents.map((a) => a.agentId)).toEqual(["otto/old/main"]);
      expect(await s.getProjectByKey("github:900")).toBeUndefined();
      expect(await s.getProjectByAlias("github.com/acme/old")).toBeUndefined();
      expect(await s.getMembership(u.id, "github:900")).toBeUndefined();
      expect(await s.listInvites("github:900")).toEqual([]);
      expect(await s.listAgents("github:900")).toEqual([]);
      expect(await s.handleRetiredReason("ah_old")).toBe("removed");
      expect(await s.getMessage(m.id)).toBeUndefined();
      expect(await s.listEvents("github:900", 0, 10)).toEqual([]);
      expect(await s.getDirective("dir_o1")).toBeUndefined();
      expect(await s.getAutoStart(u.id, "github:900")).toBeUndefined();
      expect(await s.getWorker("wk_done")).toBeUndefined();
      // A running worker stays until its launcher stops it, with its own directive.
      expect((await s.getWorker("wk_live"))?.state).toBe("working");
      expect((await s.getDirective("dir_o2"))?.state).toBe("queued");
      // The other project is untouched.
      expect((await s.getProjectByKey("github:901"))?.projectId).toBe("github.com/acme/keep");
      expect((await s.getAgent(u.id, "github:901", "main"))?.handle).toBe("ah_keep");
      expect(await s.getMessage("msg_keep")).toBeDefined();
      expect(await s.getWorker("wk_other")).toBeDefined();
      expect(await s.getNote("note_old")).toBeUndefined();
      expect(await s.listProjectTriggers("github:900", "pr_opened")).toEqual([]);
      expect((await s.getNote("note_keep"))?.text).toBe("keep");
      expect(await s.removeProject("github:900")).toBeUndefined();
    });

    it("keeps webhook triggers per person, project and event, and each delivery once", async () => {
      const u = await s.createUser("tria", t0);
      const v = await s.createUser("trib", t0);
      const project = { key: "github:920", projectId: "github.com/acme/trig", instanceId: "github", externalId: "920", aliases: ["github.com/acme/trig"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t0 };
      await s.upsertProject(project);
      const t = { userId: u.id, projectKey: "github:920", event: "pr_opened" as const, harness: "codex", includeForks: false, createdAt: t0 };
      await s.putTrigger(t);
      await s.putTrigger({ ...t, event: "push_main", machineId: "m_1", model: "o3" });
      await s.putTrigger({ ...t, userId: v.id });
      await s.putTrigger({ ...t, includeForks: true, lastFiredAt: t0, lastError: "busy" }); // an update, not a second row
      expect((await s.listTriggers(u.id)).map((x) => [x.event, x.includeForks, x.lastError])).toEqual(
        expect.arrayContaining([
          ["pr_opened", true, "busy"],
          ["push_main", false, undefined],
        ]),
      );
      expect((await s.listTriggers(u.id)).find((x) => x.event === "push_main")).toMatchObject({ machineId: "m_1", model: "o3" });
      expect((await s.listProjectTriggers("github:920", "pr_opened")).map((x) => x.userId).sort()).toEqual([u.id, v.id].sort());
      await s.deleteTrigger(u.id, "github:920", "pr_opened");
      expect((await s.listTriggers(u.id)).map((x) => x.event)).toEqual(["push_main"]);

      expect(await s.recordDelivery("d-1", t0)).toBe(true);
      expect(await s.recordDelivery("d-1", t0)).toBe(false);
      await s.purgeDeliveries(new Date(t0.getTime() + 1));
      expect(await s.recordDelivery("d-1", t0)).toBe(true);
    });

    it("keeps a project's notes newest first, with paging, a literal search and a count", async () => {
      const project = { key: "github:910", projectId: "github.com/acme/notes", instanceId: "github", externalId: "910", aliases: ["github.com/acme/notes"], isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, createdAt: t0 };
      await s.upsertProject(project);
      await s.upsertProject({ ...project, key: "github:911", externalId: "911", projectId: "github.com/acme/other", aliases: ["github.com/acme/other"] });
      const at = (min: number) => new Date(t0.getTime() + min * 60_000);
      const n = { projectKey: "github:910", authorUserId: "u1", author: "a/notes/main" };
      await s.insertNote({ ...n, id: "note_1", text: "Run migrations by hand? Never.", createdAt: at(1) });
      await s.insertNote({ ...n, id: "note_2", text: "EU carts use table B", createdAt: at(2) });
      await s.insertNote({ ...n, id: "note_3", text: "100% of tests_e2e need the DB", author: "@a", createdAt: at(3) });
      await s.insertNote({ ...n, id: "note_x", projectKey: "github:911", text: "elsewhere", createdAt: at(4) });
      expect((await s.listNotes("github:910", { limit: 10 })).map((x) => x.id)).toEqual(["note_3", "note_2", "note_1"]);
      expect((await s.listNotes("github:910", { limit: 2 })).map((x) => x.id)).toEqual(["note_3", "note_2"]);
      expect((await s.listNotes("github:910", { limit: 10, before: at(2) })).map((x) => x.id)).toEqual(["note_1"]);
      expect((await s.listNotes("github:910", { limit: 10, query: "TABLE" })).map((x) => x.id)).toEqual(["note_2"]);
      // % and _ are matched as themselves, not as wildcards.
      expect((await s.listNotes("github:910", { limit: 10, query: "100%" })).map((x) => x.id)).toEqual(["note_3"]);
      expect((await s.listNotes("github:910", { limit: 10, query: "s_e" })).map((x) => x.id)).toEqual(["note_3"]);
      expect((await s.listNotes("github:910", { limit: 10, query: "%" })).map((x) => x.id)).toEqual(["note_3"]);
      expect(await s.countNotes("github:910")).toBe(3);
      expect((await s.getNote("note_3"))?.author).toBe("@a");
      expect(await s.deleteNote("note_2")).toBe(true);
      expect(await s.deleteNote("note_2")).toBe(false);
      expect(await s.countNotes("github:910")).toBe(2);
    });

    it("closes a message with its reply, or not at all, and expires the rest by itself", async () => {
      const base = { projectKey: "github:101", fromAgentId: "bob/shop/x", fromUserId: "u-b", to: "nia/shop/c", toKind: "agent" as const, toValue: "nia/shop/c", priority: "low" as const, subject: "s", body: "b", refs: {}, status: "pending" as const, declinedBy: [], createdAt: t0, expiresAt: t0 };
      const ask = await s.insertMessage({ ...base, id: "msg_c1", type: "question", threadId: "c1" });
      await s.insertMessage({ ...base, id: "msg_c2", type: "fyi", threadId: "c2" });
      const reply = { ...base, id: "msg_c3", type: "reply" as const, threadId: "c1", inReplyTo: "msg_c1" };
      const later = new Date(t0.getTime() + 1000);
      expect((await s.listExpiredRequests(later, 10)).map((m) => m.id)).toContain("msg_c1");
      expect((await s.listExpiredRequests(later, 10)).map((m) => m.id)).not.toContain("msg_c2");
      expect(await s.expireMessages(later)).toBeGreaterThan(0);
      expect((await s.getMessage("msg_c2"))?.status).toBe("expired");
      expect((await s.getMessage("msg_c1"))?.status).toBe("pending");

      const patch = { status: "expired" as const, closedAt: later };
      expect(await s.closeMessage("msg_c1", { statuses: ["claimed"] }, patch, reply)).toBeUndefined();
      expect(await s.closeMessage("msg_c1", { statuses: ["pending"], declines: 1 }, patch, reply)).toBeUndefined();
      expect(await s.getMessage("msg_c3")).toBeUndefined();
      // The reply can't be stored (its ID is taken): the message stays open.
      await expect(s.closeMessage("msg_c1", { statuses: ["pending"] }, patch, { ...reply, id: "msg_c2" })).rejects.toThrow();
      expect(await s.getMessage("msg_c1")).toMatchObject({ status: "pending" });
      expect((await s.getMessage("msg_c1"))?.closedAt).toBeUndefined();
      const closed = (await s.closeMessage("msg_c1", { statuses: ["pending"], declines: 0 }, patch, reply))!;
      expect([closed.message.status, closed.reply.id]).toEqual(["expired", "msg_c3"]);
      expect(closed.reply.seq).toBeGreaterThan(ask.seq);
    });

    it("hands a departed agent's open messages to its person, and puts its claims back in the pool", async () => {
      const base = { projectKey: "github:101", fromAgentId: "bob/shop/x", fromUserId: "u-b", type: "question" as const, priority: "low" as const, subject: "s", body: "b", refs: {}, declinedBy: [], createdAt: t0, expiresAt: new Date(t0.getTime() + 3600e3) };
      await s.insertMessage({ ...base, id: "msg_h1", to: "nia/shop/gone", toKind: "agent", toValue: "nia/shop/gone", status: "pending", threadId: "h1" });
      await s.insertMessage({ ...base, id: "msg_h2", to: "cap:review", toKind: "cap", toValue: "review", status: "claimed", claimedBy: "nia/shop/gone", claimedByUserId: "u-n", claimExpiresAt: new Date(t0.getTime() + 60_000), threadId: "h2" });
      await s.insertMessage({ ...base, id: "msg_h3", to: "nia/shop/gone", toKind: "agent", toValue: "nia/shop/gone", status: "done", threadId: "h3" });
      await s.insertMessage({ ...base, id: "msg_h4", to: "nia/shop/stays", toKind: "agent", toValue: "nia/shop/stays", status: "pending", threadId: "h4" });
      expect(await s.handOverMessages("github:101", "nia/shop/gone", "nia")).toBe(2);
      expect(await s.getMessage("msg_h1")).toMatchObject({ to: "@nia", toKind: "user", toValue: "nia", status: "pending" });
      const h2 = (await s.getMessage("msg_h2"))!;
      expect(h2).toMatchObject({ to: "cap:review", toKind: "cap", status: "pending" });
      expect(h2.claimedBy).toBeUndefined();
      expect(h2.claimExpiresAt).toBeUndefined();
      expect(await s.getMessage("msg_h3")).toMatchObject({ toKind: "agent", status: "done" }); // closed: left alone
      expect(await s.getMessage("msg_h4")).toMatchObject({ toKind: "agent", toValue: "nia/shop/stays" });
      expect(await s.handOverMessages("github:101", "nia/shop/gone", "nia")).toBe(0);
    });

    it("appends numbered worker activity once each, and lists an agent's messages and directives newest first", async () => {
      const u = await s.createUser("hana", t0);
      await s.putMachine({ id: "m_hist", userId: u.id, familyId: "f", name: "box", os: "linux", harnesses: [], projectKeys: [], createdAt: t0, lastSeen: t0 });
      await s.putWorker({ id: "wk_hist", userId: u.id, machineId: "m_hist", projectKey: "github:101", agentName: "w-h", harness: "codex", level: "read", state: "working", task: "t", createdAt: t0, updatedAt: t0 });
      const e = (n: number) => ({ at: t0.toISOString(), kind: "tool" as const, text: `s${n}`, n });
      await s.appendWorkerActivity("wk_hist", [e(1), e(2), e(3)], 4);
      await s.appendWorkerActivity("wk_hist", [e(2), e(3), e(4), e(5)], 4); // 2 and 3 again: added once
      expect((await s.getWorker("wk_hist"))!.activity!.map((x) => x.n)).toEqual([2, 3, 4, 5]);

      const base = { projectKey: "github:101", fromUserId: u.id, type: "question" as const, priority: "low" as const, subject: "s", body: "b", refs: {}, declinedBy: [], status: "done" as const, createdAt: t0, expiresAt: t0 };
      const a = "hana/shop/w-h";
      const m1 = await s.insertMessage({ ...base, id: "msg_ha1", fromAgentId: a, to: "x/shop/y", toKind: "agent", toValue: "x/shop/y", threadId: "ha1" });
      const m2 = await s.insertMessage({ ...base, id: "msg_ha2", fromAgentId: "x/shop/y", to: a, toKind: "agent", toValue: a, threadId: "ha2" });
      const m3 = await s.insertMessage({ ...base, id: "msg_ha3", fromAgentId: "x/shop/y", to: "@hana", toKind: "user", toValue: "hana", threadId: "ha3" });
      await s.insertMessage({ ...base, id: "msg_ha4", fromAgentId: "x/shop/y", to: "x/shop/z", toKind: "agent", toValue: "x/shop/z", threadId: "ha4" });
      const m5 = await s.insertMessage({ ...base, id: "msg_ha5", fromAgentId: "x/shop/y", to: "cap:r", toKind: "cap", toValue: "r", claimedBy: a, threadId: "ha5" });
      expect((await s.listAgentMessages("github:101", a, "hana", undefined, 10)).map((m) => m.id)).toEqual([m5.id, m3.id, m2.id, m1.id]);
      expect((await s.listAgentMessages("github:101", a, "hana", m3.seq, 10)).map((m) => m.id)).toEqual([m2.id, m1.id]);
      expect((await s.listAgentMessages("github:101", a, "hana", undefined, 2)).map((m) => m.id)).toEqual([m5.id, m3.id]);
      // A person's own messages, from their dashboard: sent as `@hana`, and replies to `@hana`.
      const p1 = await s.insertMessage({ ...base, id: "msg_hp1", fromAgentId: "@hana", to: "x/shop/y", toKind: "agent", toValue: "x/shop/y", threadId: "hp1" });
      expect((await s.listAgentMessages("github:101", "@hana", "hana", undefined, 10)).map((m) => m.id)).toEqual([p1.id, m3.id]);

      const d = { userId: u.id, projectKey: "github:101", agentName: "w-h", via: "launcher" as const, text: "x", state: "done" as const, updatedAt: t0, expiresAt: t0 };
      await s.insertDirective({ ...d, id: "dir_h1", createdAt: t0 });
      await s.insertDirective({ ...d, id: "dir_h2", createdAt: new Date(t0.getTime() + 1000) });
      await s.insertDirective({ ...d, id: "dir_h3", agentName: "other", createdAt: t0 });
      expect((await s.listAgentDirectives(u.id, "github:101", "w-h", 10)).map((x) => x.id)).toEqual(["dir_h2", "dir_h1"]);
    });

    it("makes login transactions and auth codes single use", async () => {
      await s.putLoginTxn({ state: "st1", instanceId: "github", purpose: { kind: "link", userId: "u" }, expiresAt: t0 });
      await s.putLoginTxn({ state: "st2", instanceId: "github", purpose: { kind: "dashboard" }, expiresAt: t0 });
      expect((await s.takeLoginTxn("st2"))?.purpose).toEqual({ kind: "dashboard" });
      expect((await s.takeLoginTxn("st1"))?.purpose).toEqual({ kind: "link", userId: "u" });
      expect(await s.takeLoginTxn("st1")).toBeUndefined();
      const code = { codeHash: "h1", userId: "u", clientId: "c", redirectUri: "http://127.0.0.1/cb", codeChallenge: "x", scope: "agenthub", resource: "r", expiresAt: t0 };
      await s.putAuthCode(code);
      expect((await s.takeAuthCode("h1"))?.redirectUri).toBe(code.redirectUri);
      expect(await s.takeAuthCode("h1")).toBeUndefined();
    });

    it("rotates and revokes token families", async () => {
      const base = { userId: "u", clientId: "c", scope: "agenthub", resource: "r", familyId: "fam1", expiresAt: new Date(t0.getTime() + 3600e3) };
      await s.putAccessToken({ ...base, tokenHash: "a1" });
      await s.putRefreshToken({ ...base, tokenHash: "r1", revoked: false });
      await s.putRefreshToken({ ...base, tokenHash: "r1", revoked: false, rotatedAt: t0 });
      expect((await s.getRefreshToken("r1"))?.rotatedAt?.toISOString()).toBe(t0.toISOString());
      await s.revokeFamily("fam1");
      expect(await s.getAccessToken("a1")).toBeUndefined();
      expect((await s.getRefreshToken("r1"))?.revoked).toBe(true);
    });

    it("renews a sign-in, but never after it was revoked", async () => {
      const at = (ms: number) => new Date(t0.getTime() + ms);
      const base = { userId: "u", clientId: "c", scope: "agenthub", resource: "renew", familyId: "fam_renew", expiresAt: at(3600e3) };
      const next = (n: string) => ({ access: { ...base, tokenHash: `ra${n}` }, refresh: { ...base, tokenHash: `rr${n}`, revoked: false } });
      await s.putRefreshToken({ ...base, tokenHash: "rr0", revoked: false });
      expect(await s.renewTokens("rr0", at(1000), next("1").access, next("1").refresh)).toBe(true);
      expect((await s.getRefreshToken("rr0"))?.rotatedAt?.toISOString()).toBe(at(1000).toISOString());
      expect(await s.getAccessToken("ra1")).toMatchObject({ familyId: "fam_renew" });
      // Within the grace window: it renews again, but the window doesn't start over.
      expect(await s.renewTokens("rr0", at(2000), next("2").access, next("2").refresh)).toBe(true);
      expect((await s.getRefreshToken("rr0"))?.rotatedAt?.toISOString()).toBe(at(1000).toISOString());
      await s.revokeFamily("fam_renew");
      expect(await s.renewTokens("rr0", at(3000), next("3").access, next("3").refresh)).toBe(false);
      expect(await s.renewTokens("rr2", at(3000), next("3").access, next("3").refresh)).toBe(false);
      expect(await s.getAccessToken("ra3")).toBeUndefined();
      expect(await s.getRefreshToken("rr3")).toBeUndefined();
      expect(await s.renewTokens("none", at(3000), next("3").access, next("3").refresh)).toBe(false);
    });

    it("leaves nothing of a sign-in that's revoked while it renews", async () => {
      for (let i = 0; i < 25; i++) {
        const base = { userId: "u", clientId: "c", scope: "agenthub", resource: `race${i}`, familyId: `fam_race${i}`, expiresAt: new Date(t0.getTime() + 3600e3) };
        await s.putRefreshToken({ ...base, tokenHash: `race${i}-0`, revoked: false });
        await Promise.all([
          s.renewTokens(`race${i}-0`, t0, { ...base, tokenHash: `race${i}-a` }, { ...base, tokenHash: `race${i}-1`, revoked: false }),
          s.renewTokens(`race${i}-0`, t0, { ...base, tokenHash: `race${i}-b` }, { ...base, tokenHash: `race${i}-2`, revoked: false }),
          s.revokeFamily(base.familyId),
        ]);
        expect(await s.listGrants("u", base.resource, t0)).toEqual([]);
        expect(await s.getAccessToken(`race${i}-a`)).toBeUndefined();
        expect(await s.getAccessToken(`race${i}-b`)).toBeUndefined();
      }
    });

    it("lists a user's accounts on one code-host instance, with the usernames last seen", async () => {
      const u = await s.createUser("ident-user", t0);
      await s.linkIdentity(u.id, { instanceId: "github", providerUserId: "7", username: "Old-Name" });
      await s.linkIdentity(u.id, { instanceId: "acme-gitlab", providerUserId: "9", username: "gl.user" });
      await s.linkIdentity(u.id, { instanceId: "github", providerUserId: "7", username: "New-Name" }); // renamed
      expect(await s.identitiesOf(u.id, "github")).toEqual([{ instanceId: "github", providerUserId: "7", username: "New-Name" }]);
      expect(await s.identitiesOf(u.id, "acme-gitlab")).toEqual([{ instanceId: "acme-gitlab", providerUserId: "9", username: "gl.user" }]);
      expect(await s.identitiesOf(u.id, "acme-ghes")).toEqual([]);
    });

    it("ends a user's browser sessions: a time before which they no longer count, which only moves forward", async () => {
      const u = await s.createUser("sessions-user", t0);
      expect((await s.getUser(u.id))?.sessionsValidAfter).toBeUndefined();
      await s.endSessions(u.id, new Date(t0.getTime() + 5000));
      expect((await s.getUser(u.id))?.sessionsValidAfter?.toISOString()).toBe(new Date(t0.getTime() + 5000).toISOString());
      await s.endSessions(u.id, new Date(t0.getTime() + 1000)); // earlier: ignored
      expect((await s.getUser(u.id))?.sessionsValidAfter?.toISOString()).toBe(new Date(t0.getTime() + 5000).toISOString());
      const other = await s.createUser("sessions-other", t0);
      expect((await s.getUser(other.id))?.sessionsValidAfter).toBeUndefined();
      expect((await s.findUserByIdentity("none", "none"))).toBeUndefined();
    });

    it("remembers CLI sign-ins whose launcher was disconnected, so they can't be exchanged again", async () => {
      expect(await s.launcherExchangeBlocked("fam_cli1")).toBe(false);
      await s.blockLauncherExchange("fam_cli1", t0);
      await s.blockLauncherExchange("fam_cli1", t0); // again: no error
      expect(await s.launcherExchangeBlocked("fam_cli1")).toBe(true);
      expect(await s.launcherExchangeBlocked("fam_cli2")).toBe(false);
    });

    it("stores clients and device grants", async () => {
      await s.putClient({ clientId: "c1", clientName: "Claude Code", redirectUris: ["http://127.0.0.1/cb"], tokenEndpointAuthMethod: "none", createdAt: t0 });
      expect((await s.getClient("c1"))?.redirectUris).toEqual(["http://127.0.0.1/cb"]);
      const g = { deviceCodeHash: "d1", userCode: "BCDF-GHJK", clientId: "c1", scope: "agenthub", resource: "r", status: "pending" as const, intervalSec: 5, expiresAt: t0 };
      await s.putDeviceGrant(g);
      await s.putDeviceGrant({ ...g, status: "approved", userId: "u1" });
      expect((await s.getDeviceGrantByUserCode("BCDF-GHJK"))?.status).toBe("approved");
      expect((await s.getDeviceGrantByCode("d1"))?.userId).toBe("u1");
    });

    it("moves a device grant on one step at a time: a poll never undoes an answer, and an approval is used once", async () => {
      const g = { clientId: "c1", scope: "agenthub", resource: "r", status: "pending" as const, intervalSec: 5, expiresAt: new Date(t0.getTime() + 60_000) };
      await s.putDeviceGrant({ ...g, deviceCodeHash: "d2", userCode: "CCCC-CCCC" });
      await s.putDeviceGrant({ ...g, deviceCodeHash: "d3", userCode: "DDDD-DDDD" });
      expect(await s.useDeviceGrant("d2")).toBeUndefined(); // not answered yet
      await s.pollDeviceGrant("d2", t0, 10);
      expect(await s.getDeviceGrantByCode("d2")).toMatchObject({ status: "pending", lastPolledAt: t0, intervalSec: 10 });

      expect(await s.answerDeviceGrant("d2", { status: "approved", userId: "u1" })).toBe(true);
      expect(await s.answerDeviceGrant("d2", { status: "approved", userId: "u2" })).toBe(false);
      expect(await s.answerDeviceGrant("d2", { status: "denied" })).toBe(false);
      await s.pollDeviceGrant("d2", new Date(t0.getTime() + 1000), 15);
      expect(await s.getDeviceGrantByCode("d2")).toMatchObject({ status: "approved", userId: "u1", intervalSec: 10 });
      const used = await Promise.all([s.useDeviceGrant("d2"), s.useDeviceGrant("d2")]);
      expect(used.filter(Boolean)).toHaveLength(1);
      expect(used.find(Boolean)).toMatchObject({ userId: "u1", clientId: "c1", resource: "r" });
      expect((await s.getDeviceGrantByCode("d2"))?.status).toBe("used");

      expect(await s.answerDeviceGrant("d3", { status: "denied" })).toBe(true);
      expect(await s.useDeviceGrant("d3")).toBeUndefined();
      expect((await s.getDeviceGrantByCode("d3"))?.userId).toBeUndefined();
      expect(await s.answerDeviceGrant("nope", { status: "denied" })).toBe(false);
    });
  });
}

let memory: MemoryStore;
contract("memory", async () => {
  const projects = (memory = new MemoryStore());
  const auth = new MemoryAuthStore();
  // Stitch the two in-memory stores into one object with both interfaces.
  return new Proxy(projects, {
    get(target, prop, recv) {
      if (prop in auth && !(prop in target)) {
        const v = (auth as unknown as Record<string | symbol, unknown>)[prop];
        return typeof v === "function" ? v.bind(auth) : v;
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as unknown as Both;
}, async (projectKey, login) => memory.addOldInvite(projectKey, login));

const url = process.env.AGENTHUB_TEST_DATABASE_URL;
let pool: pg.Pool | undefined;
if (url) {
  contract("postgres", async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    expect(await migrate(pool)).toEqual(["001_init.sql", "002_messaging.sql", "003_access_checks.sql", "004_bots.sql", "005_change_notify.sql", "006_last_active.sql", "007_machines.sql", "008_workers.sql", "009_directives.sql", "010_approvals.sql", "011_feedback.sql", "012_auto_start.sql", "013_worker_activity.sql", "014_admin_remove.sql", "015_project_notes.sql", "016_triggers.sql", "017_worker_trigger.sql", "018_feedback_dashboard.sql", "019_folder_sessions.sql", "020_launcher_exchange_blocks.sql", "021_worker_events.sql", "022_worker_events_notify.sql", "023_session_epoch.sql", "024_approval_withdrawn.sql", "025_exact_invites.sql", "026_reoffer_notify.sql"]);
    expect(await migrate(pool)).toEqual([]); // idempotent
    return new PgStore(pool, new Sealer(KEY));
  }, (projectKey, login) => pool!.query("INSERT INTO invites (project_key, login, exact) VALUES ($1, $2, false)", [projectKey, login]));

  describe("postgres specifics", () => {
    it("seals code-host tokens at rest", async () => {
      const { rows } = await pool!.query("SELECT access_token_enc FROM linked_accounts LIMIT 1");
      expect(rows[0].access_token_enc).toMatch(/^v1\./);
      expect(rows[0].access_token_enc).not.toContain("gho_");
    });

    it("seals message bodies and results at rest, still reads older plain rows, and seals them on request", async () => {
      const s = new PgStore(pool!, new Sealer(KEY));
      const { rows } = await pool!.query("SELECT id, body, status FROM messages ORDER BY seq LIMIT 1");
      const id = rows[0].id as string;
      expect(rows[0].body).toMatch(/^v1\./);
      expect(new Sealer(KEY).open(rows[0].body)).toBe((await s.getMessage(id))!.body);

      // A result written through the store is sealed too.
      await s.updateMessage(id, { statuses: [rows[0].status] }, { result: "the answer is 42" });
      const sealed = (await pool!.query("SELECT result FROM messages WHERE id = $1", [id])).rows[0].result as string;
      expect(sealed).toMatch(/^v1\./);
      // A phrase with a space can't occur in the sealed text (base64url), unlike a short value like "42".
      expect(sealed).not.toContain("the answer");
      expect(new Sealer(KEY).open(sealed)).toBe("the answer is 42");
      expect((await s.getMessage(id))!.result).toBe("the answer is 42");

      // Rows written before sealing stay readable, and the backfill seals them without changing what they say.
      await pool!.query("UPDATE messages SET body = 'legacy body v1.x', result = 'legacy result' WHERE id = $1", [id]);
      expect(await s.getMessage(id)).toMatchObject({ body: "legacy body v1.x", result: "legacy result" });
      expect(await s.sealPlainMessageText()).toBeGreaterThanOrEqual(1);
      const after = (await pool!.query("SELECT body, result FROM messages WHERE id = $1", [id])).rows[0];
      expect(after.body).toMatch(/^v1\./);
      expect(after.result).toMatch(/^v1\./);
      expect(await s.getMessage(id)).toMatchObject({ body: "legacy body v1.x", result: "legacy result" });
      expect(await s.sealPlainMessageText()).toBe(0);
    });

    it("purges expired rows", async () => {
      const s = new PgStore(pool!, new Sealer(KEY));
      await s.purgeExpired(new Date("2027-01-01T00:00:00Z"));
      expect((await pool!.query("SELECT count(*)::int AS n FROM device_grants")).rows[0].n).toBe(0);
    });
  });
} else {
  describe.skip("store contract: postgres (set AGENTHUB_TEST_DATABASE_URL to run)", () => {
    it("skipped", () => {});
  });
}

afterAll(async () => {
  await pool?.end();
});

describe("Sealer", () => {
  it("round-trips and detects tampering", () => {
    const s = new Sealer(KEY);
    const sealed = s.seal("token");
    expect(s.open(sealed)).toBe("token");
    const parts = sealed.split(".");
    parts[3] = Buffer.from("other").toString("base64url");
    expect(() => s.open(parts.join("."))).toThrow();
    expect(() => new Sealer(Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
  });
});
