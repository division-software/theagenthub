import type { Agent, Membership, MembershipMode, Project, Store } from "./store.js";

/**
 * What a project admin (a repo admin on the code host, re-checked every 15 minutes)
 * can change about who joins: the membership mode, the minimum repo access, invites,
 * and approving or turning down people waiting in approval mode.
 *
 * Changing the mode or the minimum never touches existing members directly: approval
 * mode only holds new joins, and the access re-check applies a raised minimum.
 */

export class ProjectAdminError extends Error {
  constructor(
    public readonly code: "NOT_PROJECT_ADMIN" | "INVALID_SETTING" | "INVALID_LOGIN" | "MEMBER_NOT_FOUND" | "NOT_PENDING",
    message: string,
  ) {
    super(message);
    this.name = "ProjectAdminError";
  }
}

export interface ProjectSettings {
  project_id: string;
  public: boolean;
  membership_mode: MembershipMode;
  /** Minimum repo access to join without an invite. Public repos always need write. */
  min_access: Project["minAccess"];
  you_are_admin: boolean;
}

export interface MemberSummary {
  login: string;
  role: Membership["role"];
  source: Membership["source"];
  status: Membership["status"];
  checked_at: string;
}

/** Hub logins are lowercase letters, digits and dashes (see the auth store). */
const LOGIN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Usernames on the code hosts may also have dots and underscores. */
const HOST_LOGIN = /^[a-z0-9_][a-z0-9._-]{0,254}$/;

export class ProjectAdminService {
  constructor(
    private readonly d: {
      store: Store;
      /** Hub login for a user ID; production passes the auth store's. */
      loginOf?: (userId: string) => Promise<string | undefined>;
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  private async isAdmin(agent: Agent): Promise<boolean> {
    const m = await this.d.store.getMembership(agent.userId, agent.projectKey);
    return m?.status === "active" && m.role === "admin";
  }

  private async requireAdmin(agent: Agent): Promise<void> {
    if (!(await this.isAdmin(agent))) {
      throw new ProjectAdminError("NOT_PROJECT_ADMIN", "only project admins (repo admins on the code host) can change who joins this project");
    }
  }

  private async project(agent: Agent): Promise<Project> {
    const p = await this.d.store.getProjectByKey(agent.projectKey);
    if (!p) throw new Error(`project ${agent.projectKey} is missing`);
    return p;
  }

  /** Reads the settings; with a change, applies it (admins only). */
  async settings(agent: Agent, change: { membershipMode?: MembershipMode | undefined; minAccess?: Project["minAccess"] | undefined } = {}): Promise<ProjectSettings> {
    let p = await this.project(agent);
    const admin = await this.isAdmin(agent);
    const wanted = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) as Partial<Pick<Project, "membershipMode" | "minAccess">>;
    if (Object.keys(wanted).length) {
      if (!admin) await this.requireAdmin(agent);
      if (p.isPublic && wanted.minAccess === "read") {
        throw new ProjectAdminError("INVALID_SETTING", `${p.projectId} is public: everyone can read it, so joining always needs write access or an invite`);
      }
      const next = await this.d.store.updateProjectSettings(p.key, wanted);
      if (!next) throw new Error(`project ${agent.projectKey} is missing`);
      if (next.membershipMode !== p.membershipMode || next.minAccess !== p.minAccess) {
        const at = this.now();
        for (const [k, v] of Object.entries(wanted)) {
          await this.audit(agent, `set_${k === "membershipMode" ? "membership_mode" : "min_access"}`, String(v), at);
        }
      }
      p = next;
    }
    return { project_id: p.projectId, public: p.isPublic, membership_mode: p.membershipMode, min_access: p.minAccess, you_are_admin: admin };
  }

  /** Members (people waiting for approval first) and outstanding invites. Bots are listed by list_bots. */
  async members(agent: Agent): Promise<{ members: MemberSummary[]; invites: string[] }> {
    await this.requireAdmin(agent);
    const rows = (await this.d.store.listProjectMemberships(agent.projectKey)).filter((m) => m.source !== "bot");
    const members: MemberSummary[] = [];
    for (const m of rows) {
      members.push({ login: (await this.loginOf(m.userId, agent.projectKey)) ?? m.userId, role: m.role, source: m.source, status: m.status, checked_at: m.checkedAt.toISOString() });
    }
    members.sort((a, b) => (a.status === b.status ? a.login.localeCompare(b.login) : a.status === "pending" ? -1 : 1));
    return { members, invites: (await this.d.store.listInvites(agent.projectKey)).sort() };
  }

  /** Lets in (or turns down) someone waiting in approval mode. They call join_project again to get in. */
  async approve(agent: Agent, login: string, approve: boolean): Promise<{ login: string; status: "active" | "denied" }> {
    await this.requireAdmin(agent);
    const clean = this.login(login);
    const m = await this.findMember(agent.projectKey, clean);
    if (!m) throw new ProjectAdminError("MEMBER_NOT_FOUND", `${clean} hasn't asked to join this project`);
    if (m.status !== "pending") throw new ProjectAdminError("NOT_PENDING", `${clean} is already a member`);
    const at = this.now();
    if (approve) await this.d.store.putMembership({ ...m, status: "active", checkedAt: at });
    else await this.d.store.deleteMembership(m.userId, m.projectKey);
    await this.audit(agent, approve ? "approve_member" : "deny_member", clean, at);
    return { login: clean, status: approve ? "active" : "denied" };
  }

  /**
   * Invites a login on the project's code host, exactly as it's written there, so that person can join with read access (or on a public repo)
   * and without waiting for approval. They still need to be able to see the repo.
   */
  async invite(agent: Agent, login: string, remove = false): Promise<{ login: string; invited: boolean }> {
    await this.requireAdmin(agent);
    const clean = login.trim().replace(/^@/, "").toLowerCase();
    if (!HOST_LOGIN.test(clean)) throw new ProjectAdminError("INVALID_LOGIN", "invite the person's username on the project's code host: letters, digits, dots, dashes and underscores");
    if (remove) await this.d.store.deleteInvite(agent.projectKey, clean);
    else await this.d.store.addInvite(agent.projectKey, clean);
    await this.audit(agent, remove ? "remove_invite" : "invite_member", clean, this.now());
    return { login: clean, invited: !remove };
  }

  private login(login: string): string {
    const clean = login.trim().replace(/^@/, "").toLowerCase();
    if (!LOGIN.test(clean)) throw new ProjectAdminError("INVALID_LOGIN", "a hub login is lowercase letters, digits and -, as shown in agent IDs (the part before the first /)");
    return clean;
  }

  private async findMember(projectKey: string, login: string): Promise<Membership | undefined> {
    for (const m of await this.d.store.listProjectMemberships(projectKey)) {
      if ((await this.loginOf(m.userId, projectKey)) === login) return m;
    }
    return undefined;
  }

  /** From the auth store, or else from the user's agent IDs (`login/project/name`), which is all dev mode has. */
  private async loginOf(userId: string, projectKey: string): Promise<string | undefined> {
    const fromAuth = await this.d.loginOf?.(userId);
    if (fromAuth) return fromAuth;
    const agent = (await this.d.store.listAgentsByUser(userId)).find((a) => a.projectKey === projectKey) ?? (await this.d.store.listAgentsByUser(userId))[0];
    return agent?.agentId.split("/")[0];
  }

  private async audit(agent: Agent, action: string, target: string, at: Date): Promise<void> {
    await this.d.store.audit({ actorUserId: agent.userId, actorAgentId: agent.agentId, action, target, projectKey: agent.projectKey, at });
  }
}
