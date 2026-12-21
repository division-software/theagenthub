import { clientFor, CodeHostError, type CodeHostClient } from "../providers/clients.js";
import type { HubConfig } from "../providers/config.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { CodeHostTokens } from "../providers/tokens.js";
import type { ProviderInstance, RepoInfo } from "../providers/types.js";
import { codeHostToken, JoinError } from "./join.js";
import { isInvited, type UsernamesOn } from "./invites.js";
import { decideJoin } from "./policy.js";
import type { Membership, Project, Store } from "./store.js";

/** How often each active membership is checked against the code host again. */
export const RECHECK_MS = 15 * 60 * 1000;
/** When the code host can't be reached, try that membership again this much later. */
export const RETRY_MS = 5 * 60 * 1000;

export type CheckOutcome = "kept" | "revoked" | "retry";

export interface AccessCheckerDeps {
  config: HubConfig;
  registry: ProviderRegistry;
  store: Store;
  tokens?: CodeHostTokens;
  clients?: (instance: ProviderInstance) => CodeHostClient;
  /** The user's hub login, for invite lookups. Invites are keyed by login. */
  loginOf: (userId: string) => Promise<string | undefined>;
  /** The member's usernames on the project's code host, for invites. Without it, invites match the hub login. */
  usernamesOn?: UsernamesOn;
  now?: () => Date;
}

/**
 * Keeps hub access in step with repo access. Joining checks access live; this
 * re-checks every active membership every 15 minutes, with the member's own
 * code-host token, and removes members who lost access: their handles stop
 * working and the project sees them leave.
 *
 * When the code host is down, access is kept and checked again later, so an
 * outage doesn't empty every project.
 */
export class AccessChecker {
  private readonly clients: (instance: ProviderInstance) => CodeHostClient;

  constructor(private readonly deps: AccessCheckerDeps) {
    this.clients = deps.clients ?? ((i) => clientFor(i));
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  async sweep(limit = 50): Promise<Record<CheckOutcome, number>> {
    const counts: Record<CheckOutcome, number> = { kept: 0, revoked: 0, retry: 0 };
    const stale = await this.deps.store.listStaleMemberships(new Date(this.now().getTime() - RECHECK_MS), limit);
    for (const m of stale) {
      try {
        counts[await this.check(m)]++;
      } catch (err) {
        console.error("access check failed", m.projectKey, err);
        await this.retryLater(m);
        counts.retry++;
      }
    }
    return counts;
  }

  async check(m: Membership): Promise<CheckOutcome> {
    const { store } = this.deps;
    const project = await store.getProjectByKey(m.projectKey);
    if (!project) {
      await store.deleteMembership(m.userId, m.projectKey);
      return "revoked";
    }
    const instance = this.deps.registry.get(project.instanceId);
    // The operator turned this host off; that's not the member losing access.
    if (!instance?.enabled) return this.retryLater(m);

    let token: string;
    try {
      token = await codeHostToken(this.deps, m.userId, instance, project.projectId);
    } catch (err) {
      if (err instanceof JoinError && err.code === "PROVIDER_NOT_LINKED") {
        return this.revoke(m, project, `can no longer verify access on ${instance.displayName}`);
      }
      return this.retryLater(m);
    }

    let repo: RepoInfo | null;
    try {
      const client = this.clients(instance);
      repo = client.getRepoById ? await client.getRepoById(token, project.externalId, pathOf(project, instance)) : await client.getRepo(token, pathOf(project, instance));
    } catch (err) {
      if (err instanceof CodeHostError && err.status === 401) return this.revoke(m, project, `${instance.displayName} rejected the token`);
      return this.retryLater(m);
    }
    // Gone, hidden, or the path now belongs to a different repo.
    if (!repo || repo.externalId !== project.externalId) return this.revoke(m, project, "no repo access");

    const updated = await this.refreshProject(project, instance, repo);
    const login = await this.deps.loginOf(m.userId);
    const invited = login ? await isInvited(store, project.key, instance.id, { id: m.userId, login }, this.deps.usernamesOn) : false;
    const decision = decideJoin({ access: repo.access, project: updated, invited, existing: m });
    if (decision.kind === "deny") return this.revoke(m, updated, decision.code === "INVITE_REQUIRED" ? "repo access dropped below the project's minimum" : "no repo access");
    await store.putMembership({
      ...m,
      ...(decision.kind === "allow" ? { role: decision.role, source: decision.source } : {}),
      checkedAt: this.now(),
    });
    return "kept";
  }

  /** Follows renames and visibility changes the code host reports. */
  private async refreshProject(project: Project, instance: ProviderInstance, repo: RepoInfo): Promise<Project> {
    const projectId = `${instance.canonicalBase}/${repo.path}`;
    if (projectId === project.projectId && repo.isPublic === project.isPublic) return project;
    const next: Project = {
      ...project,
      projectId,
      isPublic: repo.isPublic,
      aliases: project.aliases.includes(projectId) ? project.aliases : [...project.aliases, projectId],
    };
    await this.deps.store.upsertProject(next);
    return next;
  }

  private async retryLater(m: Membership): Promise<CheckOutcome> {
    // Pretend the last check was long enough ago that the next one comes after RETRY_MS.
    await this.deps.store.putMembership({ ...m, checkedAt: new Date(this.now().getTime() - RECHECK_MS + RETRY_MS) });
    return "retry";
  }

  private async revoke(m: Membership, project: Project, why: string): Promise<CheckOutcome> {
    const { store } = this.deps;
    const now = this.now();
    // The membership first: a join still running then places an agent that no call can use.
    await store.deleteMembership(m.userId, m.projectKey);
    const agents = (await store.listAgentsByUser(m.userId)).filter((a) => a.projectKey === m.projectKey);
    for (const a of agents) {
      await store.retireHandle(a.handle, "revoked");
      await store.deleteAgent(a.handle);
      await store.addEvent({ projectKey: m.projectKey, kind: "agent_left", agentId: a.agentId, summary: `${a.agentId} left (no repo access)`, createdAt: now });
    }
    await store.audit({ actorUserId: "hub", action: "revoke_membership", target: m.userId, projectKey: project.key, at: now });
    console.log(`removed ${m.userId} from ${project.projectId}: ${why}`);
    return "revoked";
  }
}

function pathOf(project: Project, instance: ProviderInstance): string {
  return project.projectId.slice(instance.canonicalBase.length + 1);
}
