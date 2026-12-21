import { randomBytes } from "node:crypto";
import { clientFor, CodeHostError, type CodeHostClient } from "../providers/clients.js";
import type { HubConfig } from "../providers/config.js";
import { CanonicalizeError, type CanonicalProject, type ProviderRegistry } from "../providers/registry.js";
import type { CodeHostTokens } from "../providers/tokens.js";
import type { ProviderInstance, RepoInfo } from "../providers/types.js";
import { CardError, MAX_CARD_BYTES, normalizeCard, ownerOf } from "../messages/card.js";
import { isInvited, type UsernamesOn } from "./invites.js";
import { allowlisted, decideJoin } from "./policy.js";
import type { Agent, Project, Store, User } from "./store.js";

/** Matches the offline threshold: an idle agent keeps its handle until presence says it is gone. */
export const HANDLE_LEASE_MS = 30 * 60 * 1000;
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export type JoinErrorCode =
  | "INVALID_REMOTE"
  | "UNKNOWN_CODE_HOST"
  | "INVALID_REPO_PATH"
  | "INVALID_AGENT_NAME"
  | "PROJECT_NOT_ALLOWED"
  | "PROVIDER_NOT_LINKED"
  | "NO_REPO_ACCESS"
  | "INVITE_REQUIRED"
  | "MEMBERSHIP_PENDING"
  | "CODE_HOST_UNAVAILABLE";

export class JoinError extends Error {
  constructor(
    public readonly code: JoinErrorCode,
    message: string,
    public readonly details: Record<string, string> = {},
  ) {
    super(message);
    this.name = "JoinError";
  }
}

export interface JoinInput {
  /** Raw `git remote get-url origin`, or a canonical project ID. */
  remote: string;
  /** Optional `upstream` remote; when present it is preferred over origin (fork workflows). */
  upstream?: string | undefined;
  agentName?: string | undefined;
  /**
   * The caller's current handle. When it is the caller's agent on this project and hasn't left or been replaced (its
   * lease may have lapsed), the join keeps that agent and its handle, renaming it if `agentName` differs, rather than
   * placing a second agent.
   */
  handle?: string | undefined;
  card?: Record<string, unknown> | undefined;
  /** The project the hook resolved locally, for the mismatch warning. */
  localProjectHint?: string | undefined;
}

export interface JoinResult {
  agentId: string;
  handle: string;
  leaseExpiresAt: Date;
  projectId: string;
  role: "member" | "admin";
  /** True when this join took over a live handle with the same agent name. */
  replacedPrevious: boolean;
  /**
   * True when the caller passed its own handle with that agent's name, and the agent wasn't announced offline: the same
   * agent, nothing new to announce.
   */
  rejoined: boolean;
  warnings: string[];
}

export interface JoinDeps {
  config: HubConfig;
  registry: ProviderRegistry;
  store: Store;
  /** Refreshes expiring code-host tokens. Without it, the stored token is used as is. */
  tokens?: CodeHostTokens;
  clients?: (instance: ProviderInstance) => CodeHostClient;
  /** The person's usernames on the project's code host, for invites. Without it, invites match the hub login. */
  usernamesOn?: UsernamesOn;
  now?: () => Date;
}

export class JoinService {
  private readonly clients: (instance: ProviderInstance) => CodeHostClient;
  private readonly now: () => Date;

  constructor(private readonly deps: JoinDeps) {
    this.clients = deps.clients ?? ((i) => clientFor(i));
    this.now = deps.now ?? (() => new Date());
  }

  async join(user: User, input: JoinInput): Promise<JoinResult> {
    const warnings: string[] = [];
    // A worker's own token joins as the worker's agent, whatever name it was given.
    // Without a name, the agent keeps the name its handle has (see placeAgent), or gets a session name.
    const name = user.worker ? user.worker.agentName : input.agentName?.toLowerCase();
    if (user.worker && input.agentName && input.agentName.toLowerCase() !== name) {
      warnings.push(`this worker joins as ${name}, the name its launcher gave it`);
    }
    if (name !== undefined && !AGENT_NAME.test(name)) {
      throw new JoinError("INVALID_AGENT_NAME", "agent names are 1-40 characters: lowercase letters, digits, - and _");
    }

    const target = this.canonicalize(input.upstream ?? input.remote);
    if (user.bot) return this.joinAsBot(user, user.bot, input, name, target);
    const { instance } = target;

    const token = await codeHostToken(this.deps, user.id, instance, target.projectId);
    const client = this.clients(instance);
    let repo = await this.lookup(client, instance, token, target.path);
    let projectId = target.projectId;
    if (!repo) {
      // GitHub user tokens see a private repo only where the hub's GitHub App is installed.
      if (instance.type === "github") {
        const where = instance.appInstallUrl ? `: ${instance.appInstallUrl}` : "";
        throw new JoinError(
          "NO_REPO_ACCESS",
          `${projectId} doesn't exist or you can't see it on ${instance.displayName}. If it's private, install the hub's GitHub App on it${where} and try again`,
          instance.appInstallUrl ? { install_url: instance.appInstallUrl } : {},
        );
      }
      throw new JoinError("NO_REPO_ACCESS", `${projectId} doesn't exist or you can't see it on ${instance.displayName}`);
    }

    // A fork joins its parent project. Access is checked on the parent: owning a fork grants nothing there.
    if (repo.parentPath) {
      const forkId = projectId;
      projectId = `${instance.canonicalBase}/${repo.parentPath}`;
      const parent = await this.lookup(client, instance, token, repo.parentPath);
      if (!parent) {
        throw new JoinError("NO_REPO_ACCESS", `${forkId} is a fork of ${projectId}, and you can't see ${projectId}`);
      }
      warnings.push(`${forkId} is a fork; joined its parent ${projectId}`);
      repo = parent;
    }
    projectId = `${instance.canonicalBase}/${repo.path}`;

    if (!allowlisted(projectId, this.deps.config.allowlist)) {
      throw new JoinError("PROJECT_NOT_ALLOWED", `${projectId} is not on this hub's allowlist`);
    }

    if (user.worker && `${instance.id}:${repo.externalId}` !== user.worker.projectKey) {
      throw new JoinError("PROJECT_NOT_ALLOWED", `this worker can only join the project it was started for, not ${projectId}`);
    }
    const project = await this.upsertProject(instance, repo, projectId);
    const existing = await this.deps.store.getMembership(user.id, project.key);
    const invited = await isInvited(this.deps.store, project.key, instance.id, user, this.deps.usernamesOn);
    const decision = decideJoin({ access: repo.access, project, invited, existing });
    const now = this.now();

    if (decision.kind === "deny") throw new JoinError(decision.code, decision.message);
    if (decision.kind === "pending") {
      await this.deps.store.putMembership({
        userId: user.id,
        projectKey: project.key,
        role: "member",
        source: "repo-access",
        status: "pending",
        checkedAt: now,
      });
      throw new JoinError("MEMBERSHIP_PENDING", `${projectId} is in approval mode: ask a project admin (a repo admin) to approve ${user.login} with approve_member, then call join_project again`);
    }
    await this.deps.store.putMembership({
      userId: user.id,
      projectKey: project.key,
      role: decision.role,
      source: decision.source,
      status: "active",
      checkedAt: now,
    });

    if (input.localProjectHint && input.localProjectHint.toLowerCase() !== projectId) {
      warnings.push(`your working directory resolves to ${input.localProjectHint}, but you joined ${projectId}`);
    }

    const shortName = repo.path.split("/").pop()!;
    return this.placeAgent(user, project, projectId, shortName, name, input.handle, input.card ?? {}, decision.role, warnings, now);
  }

  /** A bot joins only the project it was created for; its membership was set up by a project admin. */
  private async joinAsBot(user: User, bot: { projectKey: string }, input: JoinInput, name: string | undefined, target: CanonicalProject): Promise<JoinResult> {
    const project = await this.deps.store.getProjectByKey(bot.projectKey);
    if (!project || !project.aliases.includes(target.projectId)) {
      throw new JoinError("PROJECT_NOT_ALLOWED", `this bot can only join ${project?.projectId ?? "the project it was created for"}`);
    }
    const m = await this.deps.store.getMembership(user.id, project.key);
    if (m?.status !== "active" || m.source !== "bot") throw new JoinError("PROJECT_NOT_ALLOWED", "this bot was removed from the project");
    const shortName = project.projectId.split("/").pop()!;
    return this.placeAgent(user, project, project.projectId, shortName, name, input.handle, { ...(input.card ?? {}), kind: "bot" }, "member", [], this.now());
  }

  private async placeAgent(
    user: User,
    project: Project,
    projectId: string,
    shortName: string,
    requestedName: string | undefined,
    handle: string | undefined,
    card: Record<string, unknown>,
    role: "member" | "admin",
    warnings: string[],
    now: Date,
  ): Promise<JoinResult> {
    const { store } = this.deps;
    // A session passing its own handle on this project stays that agent: same handle, renamed if the name differs,
    // with a fresh lease.
    const self = handle ? await this.ownAgent(user, project, handle, requestedName) : undefined;
    const name = requestedName ?? self?.name ?? `session-${randomBytes(3).toString("hex")}`;

    // A second live join with the same name takes over; the older handle gets HANDLE_REPLACED.
    const previous = await store.getAgent(user.id, project.key, name);
    let replacedPrevious = false;
    if (previous && previous.handle !== self?.handle) {
      await store.retireHandle(previous.handle, "replaced");
      replacedPrevious = previous.leaseExpiresAt > now;
    }
    // Renamed: the agent leaves its old name. Delete before writing, since handles are unique.
    if (self && self.name !== name) await store.deleteAgent(self.handle);
    // The agent this join continues: the caller's own, or the one that had this name.
    const kept = self ?? previous;

    // A rejoin is the same session coming back: keep what its card said unless this join says otherwise.
    let merged = card;
    if (kept) {
      try {
        merged = normalizeCard({ ...kept.card, ...card });
      } catch (err) {
        if (!(err instanceof CardError)) throw err;
        warnings.push(`your card has only what this join gave it: with its earlier fields it would be over the limit of ${MAX_CARD_BYTES} bytes`);
      }
    }

    const agent: Agent = {
      userId: user.id,
      projectKey: project.key,
      name,
      // Display ID. Internally agents are keyed by user, project key and name, so short names never collide.
      agentId: `${user.login}/${shortName}/${name}`,
      handle: self?.handle ?? newHandle(),
      leaseExpiresAt: new Date(now.getTime() + HANDLE_LEASE_MS),
      card: merged,
      lastSeen: now,
      // Same agent: keep its place in the inbox and event stream.
      ...(kept ? { eventCursor: kept.eventCursor, messageCursor: kept.messageCursor } : {}),
    };
    await store.putAgent(agent);
    // Renamed: what was sent to the old name, or claimed under it, goes to the person's pool, which the agent still sees.
    if (self && self.name !== name) await store.handOverMessages(project.key, self.agentId, ownerOf(self));

    // Back after it was announced offline: announced again, as when a hook revives it.
    const rejoined = self?.name === name && !self.offlineNotified;
    return { agentId: agent.agentId, handle: agent.handle, leaseExpiresAt: agent.leaseExpiresAt, projectId, role, replacedPrevious, rejoined, warnings };
  }

  /**
   * The caller's agent behind `handle`, if it is theirs, on this project, and hasn't left or been replaced (its handle
   * isn't retired). A lapsed lease doesn't matter: like a hook (`agentForHook`), a join proves the session is alive.
   * A worker's token shares its person's user ID, so it may only keep its own agent, never pull in another of theirs.
   */
  private async ownAgent(user: User, project: Project, handle: string, requestedName: string | undefined): Promise<Agent | undefined> {
    const agent = await this.deps.store.getAgentByHandle(handle);
    if (!agent || agent.userId !== user.id || agent.projectKey !== project.key) return undefined;
    if (user.worker && agent.name !== requestedName) return undefined;
    if (await this.deps.store.handleRetiredReason(handle)) return undefined;
    return agent;
  }

  private canonicalize(remote: string): CanonicalProject {
    try {
      return this.deps.registry.canonicalize(remote);
    } catch (err) {
      if (err instanceof CanonicalizeError) throw new JoinError(err.code, err.message);
      throw err;
    }
  }

  private async lookup(client: CodeHostClient, instance: ProviderInstance, token: string, path: string): Promise<RepoInfo | null> {
    try {
      return await client.getRepo(token, path);
    } catch (err) {
      if (err instanceof CodeHostError && err.status === 401) {
        throw new JoinError("PROVIDER_NOT_LINKED", err.message, {
          link_url: `${this.deps.config.baseUrl}/settings/linked-accounts/${instance.id}`,
        });
      }
      throw new JoinError("CODE_HOST_UNAVAILABLE", `could not check access on ${instance.displayName}: ${(err as Error).message}`);
    }
  }

  private async upsertProject(instance: ProviderInstance, repo: RepoInfo, projectId: string): Promise<Project> {
    const key = `${instance.id}:${repo.externalId}`;
    const existing = await this.deps.store.getProjectByKey(key);
    const project: Project = existing
      ? {
          ...existing,
          projectId,
          isPublic: repo.isPublic,
          aliases: existing.aliases.includes(projectId) ? existing.aliases : [...existing.aliases, projectId],
        }
      : {
          key,
          projectId,
          instanceId: instance.id,
          externalId: repo.externalId,
          aliases: [projectId],
          isPublic: repo.isPublic,
          membershipMode: "auto",
          minAccess: "write",
          createdAt: this.now(),
        };
    await this.deps.store.upsertProject(project);
    return project;
  }
}

/** The user's token for this code host, or the JoinError that tells them what to do. */
export async function codeHostToken(
  deps: Pick<JoinDeps, "store" | "tokens" | "config">,
  userId: string,
  instance: ProviderInstance,
  projectId: string,
): Promise<string> {
  const link = { link_url: `${deps.config.baseUrl}/settings/linked-accounts/${instance.id}` };
  if (deps.tokens) {
    const t = await deps.tokens.get(userId, instance.id);
    if (t.ok) return t.token;
    if (t.reason === "unavailable") throw new JoinError("CODE_HOST_UNAVAILABLE", `could not refresh your ${instance.displayName} token: ${t.message}`);
    const msg = t.reason === "not_linked" ? `link your ${instance.displayName} account to join ${projectId}` : `your ${instance.displayName} sign-in expired; link the account again`;
    throw new JoinError("PROVIDER_NOT_LINKED", msg, link);
  }
  const linked = await deps.store.getLinkedAccount(userId, instance.id);
  if (!linked) throw new JoinError("PROVIDER_NOT_LINKED", `link your ${instance.displayName} account to join ${projectId}`, link);
  return linked.accessToken;
}

function newHandle(): string {
  return "ah_" + randomBytes(32).toString("base64url");
}
