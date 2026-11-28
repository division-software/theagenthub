import type { Operator } from "../auth/server.js";
import type { LauncherService } from "../launcher/service.js";
import { presenceOf } from "../messages/card.js";
import type { MessagingService } from "../messages/service.js";
import type { Agent, Store } from "../projects/store.js";

/**
 * What the hub's operator can remove from the admin panel: one agent, a project's offline agents, or a whole project.
 * Each removal is one store transaction, stops the workers behind what it removes, tells the project (an
 * `agent_left` event, which also ends the agents' open streams) and goes into the audit log with the operator's login.
 */

export interface AdminActionDeps {
  store: Store;
  messages: MessagingService;
  launchers?: LauncherService | undefined;
  now?: () => Date;
}

/** The audit log's actor for an operator, who isn't a hub user: `operator:<code host>:<login>`. */
export function operatorActor(op: Operator): string {
  return `operator:${op.instanceId}:${op.username}`;
}

export interface AgentRef {
  projectKey: string;
  userId: string;
  name: string;
}

export class AdminActions {
  constructor(private readonly d: AdminActionDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  /** Removes one agent. Its session can join again; until then its handle answers AGENT_REMOVED. */
  async removeAgent(op: Operator, ref: AgentRef): Promise<Agent | undefined> {
    const agent = await this.d.store.removeAgent(ref.userId, ref.projectKey, ref.name);
    if (!agent) return undefined;
    const stopped = (await this.d.launchers?.stopForRemoval(ref.projectKey, { userId: ref.userId, agentName: ref.name })) ?? [];
    await this.d.messages.announceRemoved(agent);
    await this.d.store.handOverMessages(agent.projectKey, agent.agentId, agent.agentId.split("/")[0]!);
    await this.audit(op, "admin.agent.remove", agent.agentId, ref.projectKey);
    for (const w of stopped) await this.audit(op, "admin.worker.stop", w.id, ref.projectKey);
    return agent;
  }

  /** Removes every agent on a project that's offline now. Returns how many. */
  async removeOffline(op: Operator, projectKey: string): Promise<number> {
    const now = this.now();
    let n = 0;
    for (const a of await this.d.store.listAgents(projectKey)) {
      if (presenceOf(a, now) !== "offline") continue;
      if (await this.removeAgent(op, { projectKey, userId: a.userId, name: a.name })) n++;
    }
    return n;
  }

  /**
   * Removes a project with everything on it. Its running workers are stopped first. It comes back, empty, when any
   * member's agent joins it again.
   */
  async removeProject(op: Operator, projectKey: string): Promise<{ projectId: string; agents: number; workers: number } | undefined> {
    const project = await this.d.store.getProjectByKey(projectKey);
    if (!project) return undefined;
    const stopped = (await this.d.launchers?.stopForRemoval(projectKey)) ?? [];
    const removed = await this.d.store.removeProject(projectKey);
    if (!removed) return undefined;
    await this.audit(op, "admin.project.remove", removed.project.projectId, projectKey);
    for (const w of stopped) await this.audit(op, "admin.worker.stop", w.id, projectKey);
    return { projectId: removed.project.projectId, agents: removed.agents.length, workers: stopped.length };
  }

  private audit(op: Operator, action: string, target: string, projectKey: string): Promise<void> {
    return this.d.store.audit({ actorUserId: operatorActor(op), action, target, projectKey, at: this.now() });
  }
}
