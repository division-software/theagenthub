import { describe, expect, it } from "vitest";
import { LauncherService } from "../src/launcher/service.js";
import { MessagingService } from "../src/messages/service.js";
import { MemoryStore } from "../src/projects/store.js";
import { buildConfig } from "../src/providers/config.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { AdminActions } from "../src/server/admin-actions.js";
import { ENTERPRISE_YAML, ENV } from "./helpers.js";

const op = { instanceId: "github", providerUserId: "id-alice", username: "alice" };

async function setup() {
  const now = new Date("2026-11-18T12:00:00Z");
  const store = new MemoryStore();
  const registry = new ProviderRegistry(buildConfig({ ...ENTERPRISE_YAML, hub: undefined }, { env: ENV }).instances);
  const messages = new MessagingService({ store, registry, now: () => now });
  const launchers = new LauncherService({ store, revokeFamily: async () => undefined, now: () => now });
  const user = { id: "u1", login: "u1" };
  const launcher = { ...user, audience: "launcher" as const, familyId: "fam1" };
  await store.upsertProject({ key: "github:1", projectId: "github.com/acme/shop", instanceId: "github", externalId: "1", aliases: ["github.com/acme/shop"], isPublic: false, membershipMode: "auto", minAccess: "write", createdAt: now });
  await store.putMembership({ userId: "u1", projectKey: "github:1", role: "member", source: "repo-access", status: "active", checkedAt: now });
  const { machine } = await launchers.register(launcher, { name: "box", os: "linux", harnesses: [{ id: "claude-code", startable: true }], projects: ["github.com/acme/shop"], capabilities: ["start"] });
  // Two running workers, each joined as its agent.
  const workers = [];
  for (const task of ["a", "b"]) {
    const w = await launchers.startWorker(user, { project: "github.com/acme/shop", task });
    const [cmd] = await launchers.pending(machine.id);
    await launchers.ack(launcher, machine.id, cmd!.id);
    await launchers.workerEvent(launcher, machine.id, { workerId: w.id, state: "working" });
    const agentName = (await store.getWorker(w.id))!.agentName;
    await store.putAgent({ userId: "u1", projectKey: "github:1", name: agentName, agentId: `u1/shop/${agentName}`, handle: `h-${agentName}`, leaseExpiresAt: new Date(now.getTime() + 3600e3), card: {}, lastSeen: now });
    workers.push({ id: w.id, agentName });
  }
  return { store, launchers, machine, workers, actions: new AdminActions({ store, messages, launchers, now: () => now }) };
}

describe("admin actions", () => {
  it("stops the worker behind an agent it removes, and only that one", async () => {
    const { store, launchers, machine, workers, actions } = await setup();
    const [one, two] = workers;
    expect((await actions.removeAgent(op, { projectKey: "github:1", userId: "u1", name: one!.agentName }))?.agentId).toBe(`u1/shop/${one!.agentName}`);
    const stops = (await launchers.pending(machine.id)).filter((c) => c.kind === "stop");
    expect(stops.map((c) => c.workerId)).toEqual([one!.id]);
    expect(stops[0]!.payload).toMatchObject({ mode: "kill" });
    expect(store.auditLog.map((e) => e.action).slice(-2)).toEqual(["admin.agent.remove", "admin.worker.stop"]);
    expect(await store.getAgent("u1", "github:1", two!.agentName)).toBeDefined();
    expect(await actions.removeAgent(op, { projectKey: "github:1", userId: "u1", name: one!.agentName })).toBeUndefined();
  });

  it("stops every running worker on a project it removes, and their launcher can still report them", async () => {
    const { store, launchers, machine, workers, actions } = await setup();
    const out = await actions.removeProject(op, "github:1");
    expect(out).toEqual({ projectId: "github.com/acme/shop", agents: 2, workers: 2 });
    expect((await launchers.pending(machine.id)).filter((c) => c.kind === "stop").map((c) => c.workerId).sort()).toEqual(workers.map((w) => w.id).sort());
    expect(await store.getProjectByKey("github:1")).toBeUndefined();
    // The workers stay until they've stopped, so the launcher's reports still land.
    const launcher = { id: "u1", login: "u1", audience: "launcher" as const, familyId: "fam1" };
    await launchers.workerEvent(launcher, machine.id, { workerId: workers[0]!.id, state: "stopped" });
    expect((await store.getWorker(workers[0]!.id))?.state).toBe("stopped");
    expect(await actions.removeProject(op, "github:1")).toBeUndefined();
  });
});
