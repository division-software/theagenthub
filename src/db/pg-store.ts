import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  sanitizeLogin,
  type AccessToken,
  type AuthCode,
  type AuthStore,
  type BotClient,
  type DeviceGrant,
  type HubUser,
  type Identity,
  type Grant,
  type LoginTxn,
  type OAuthClient,
  type RefreshToken,
} from "../auth/store.js";
import { CLAIMABLE } from "../messages/types.js";
import type { AuditEntry, HubEvent, InboxQuery, Message, MessageCondition, MessagePatch, NewMessage } from "../messages/types.js";
import { mergeActivity } from "../projects/store.js";
import type { ActivityEntry, Agent, AgentPatch, Approval, ApprovalState, AutoStart, Feedback, Directive, DirectiveState, LauncherCommand, LinkedAccount, Machine, Membership, Project, ProjectNote, RemovedProject, RetiredReason, Store, Traffic, Trigger, TriggerEvent, Worker, WorkerLogEvent, WorkerState } from "../projects/store.js";
import type { Sealer } from "./seal.js";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Postgres implementation of both stores. The hub itself stays stateless. */
export class PgStore implements Store, AuthStore {
  constructor(
    private readonly pool: Pool,
    private readonly sealer: Sealer,
  ) {}

  private async one(sql: string, params: unknown[] = [], db: Pool | PoolClient = this.pool): Promise<Row | undefined> {
    return (await db.query(sql, params)).rows[0];
  }

  /** Message bodies and results are sealed at rest, like code-host tokens. */
  private sealText(text: string): string {
    return this.sealer.seal(text);
  }

  /** Opens a sealed body or result; a row written before sealing began is plain text and comes back as it is. */
  private openText(stored: string): string {
    if (!stored.startsWith("v1.")) return stored;
    try {
      return this.sealer.open(stored);
    } catch {
      return stored;
    }
  }

  private messageRow(r: Row): Message {
    const m = messageFromRow(r);
    m.body = this.openText(m.body);
    if (m.result !== undefined) m.result = this.openText(m.result);
    return m;
  }

  /**
   * Seals message bodies and results written before sealing began, a batch at a time; returns how many rows it sealed.
   * The hub runs it once at start. A value that already opens with the key is left alone.
   */
  async sealPlainMessageText(batch = 500): Promise<number> {
    let total = 0;
    let after = 0;
    for (;;) {
      const { rows } = await this.pool.query(
        `SELECT id, seq, body, result FROM messages
         WHERE seq > $1 AND (body NOT LIKE 'v1.%' OR (result IS NOT NULL AND result NOT LIKE 'v1.%'))
         ORDER BY seq LIMIT $2`,
        [after, batch],
      );
      for (const r of rows) {
        const res = await this.pool.query("UPDATE messages SET body = $2, result = $3 WHERE id = $1 AND body = $4 AND result IS NOT DISTINCT FROM $5", [
          r.id,
          this.needsSeal(r.body) ? this.sealText(r.body) : r.body,
          r.result !== null && this.needsSeal(r.result) ? this.sealText(r.result) : r.result,
          r.body,
          r.result,
        ]);
        total += res.rowCount ?? 0;
      }
      if (rows.length < batch) return total;
      after = Number(rows[rows.length - 1].seq);
    }
  }

  private needsSeal(stored: string): boolean {
    if (!stored.startsWith("v1.")) return true;
    try {
      this.sealer.open(stored);
      return false;
    } catch {
      return true;
    }
  }

  /** Runs `fn` in one transaction: all of it happens, or none of it. */
  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    // A connection that drops rejects the query it's running; its error event alone would end the process.
    const dropped = () => undefined;
    c.on("error", dropped);
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.off("error", dropped);
      c.release();
    }
  }

  // ------------------------------------------------------------ linked accounts

  async getLinkedAccount(userId: string, instanceId: string): Promise<LinkedAccount | undefined> {
    const r = await this.one("SELECT * FROM linked_accounts WHERE user_id = $1 AND instance_id = $2", [userId, instanceId]);
    return r && this.linkedFromRow(r);
  }

  async listLinkedAccounts(userId: string): Promise<LinkedAccount[]> {
    const { rows } = await this.pool.query("SELECT * FROM linked_accounts WHERE user_id = $1 ORDER BY instance_id", [userId]);
    return rows.map((r) => this.linkedFromRow(r));
  }

  async putLinkedAccount(a: LinkedAccount): Promise<void> {
    await this.pool.query(
      `INSERT INTO linked_accounts (user_id, instance_id, provider_user_id, access_token_enc, refresh_token_enc, expires_at, scopes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, instance_id) DO UPDATE SET
         provider_user_id = EXCLUDED.provider_user_id, access_token_enc = EXCLUDED.access_token_enc,
         refresh_token_enc = EXCLUDED.refresh_token_enc, expires_at = EXCLUDED.expires_at, scopes = EXCLUDED.scopes`,
      [
        a.userId,
        a.instanceId,
        a.providerUserId,
        this.sealer.seal(a.accessToken),
        a.refreshToken ? this.sealer.seal(a.refreshToken) : null,
        a.expiresAt ?? null,
        a.scopes ?? null,
      ],
    );
  }

  private linkedFromRow(r: Row): LinkedAccount {
    return {
      userId: r.user_id,
      instanceId: r.instance_id,
      providerUserId: r.provider_user_id,
      accessToken: this.sealer.open(r.access_token_enc),
      refreshToken: r.refresh_token_enc ? this.sealer.open(r.refresh_token_enc) : undefined,
      expiresAt: r.expires_at ?? undefined,
      scopes: r.scopes ?? undefined,
    };
  }

  // ------------------------------------------------------------ projects and memberships

  async getProjectByKey(key: string): Promise<Project | undefined> {
    const r = await this.one("SELECT * FROM projects WHERE key = $1", [key]);
    return r && projectFromRow(r);
  }

  async getProjectByAlias(projectId: string): Promise<Project | undefined> {
    const r = await this.one("SELECT * FROM projects WHERE aliases @> ARRAY[$1]::text[] ORDER BY (project_id = $1) DESC, created_at DESC LIMIT 1", [projectId]);
    return r && projectFromRow(r);
  }

  async listProjects(): Promise<Project[]> {
    const { rows } = await this.pool.query("SELECT * FROM projects ORDER BY created_at, key");
    return rows.map(projectFromRow);
  }

  async upsertProject(p: Project): Promise<void> {
    await this.pool.query(
      `INSERT INTO projects (key, project_id, instance_id, external_id, aliases, is_public, membership_mode, min_access, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (key) DO UPDATE SET project_id = EXCLUDED.project_id, aliases = EXCLUDED.aliases,
         is_public = EXCLUDED.is_public, membership_mode = EXCLUDED.membership_mode, min_access = EXCLUDED.min_access`,
      [p.key, p.projectId, p.instanceId, p.externalId, p.aliases, p.isPublic, p.membershipMode, p.minAccess, p.createdAt],
    );
  }

  async updateProjectRepo(key: string, projectId: string, isPublic: boolean): Promise<Project | undefined> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `UPDATE projects SET project_id = $2, is_public = $3,
           aliases = CASE WHEN aliases @> ARRAY[$2]::text[] THEN aliases ELSE array_append(aliases, $2::text) END
         WHERE key = $1 RETURNING *`,
        [key, projectId, isPublic],
      );
      if (!rows[0]) return undefined;
      await c.query("UPDATE projects SET aliases = array_remove(aliases, $2::text) WHERE key <> $1 AND aliases @> ARRAY[$2]::text[]", [key, projectId]);
      return projectFromRow(rows[0]);
    });
  }

  async updateProjectSettings(key: string, change: Partial<Pick<Project, "membershipMode" | "minAccess">>): Promise<Project | undefined> {
    const r = await this.one("UPDATE projects SET membership_mode = COALESCE($2, membership_mode), min_access = COALESCE($3, min_access) WHERE key = $1 RETURNING *", [
      key,
      change.membershipMode ?? null,
      change.minAccess ?? null,
    ]);
    return r && projectFromRow(r);
  }

  async getMembership(userId: string, projectKey: string): Promise<Membership | undefined> {
    const r = await this.one("SELECT * FROM memberships WHERE user_id = $1 AND project_key = $2", [userId, projectKey]);
    return r && { userId: r.user_id, projectKey: r.project_key, role: r.role, source: r.source, status: r.status, checkedAt: r.checked_at };
  }

  async putMembership(m: Membership): Promise<void> {
    await this.pool.query(
      `INSERT INTO memberships (user_id, project_key, role, source, status, checked_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, project_key) DO UPDATE SET role = EXCLUDED.role, source = EXCLUDED.source,
         status = EXCLUDED.status, checked_at = EXCLUDED.checked_at`,
      [m.userId, m.projectKey, m.role, m.source, m.status, m.checkedAt],
    );
  }

  async hasInvite(projectKey: string, login: string): Promise<boolean> {
    return !!(await this.one("SELECT 1 FROM invites WHERE project_key = $1 AND login = $2", [projectKey, login]));
  }

  async hasOldInvite(projectKey: string, login: string): Promise<boolean> {
    return !!(await this.one("SELECT 1 FROM invites WHERE project_key = $1 AND login = $2 AND NOT exact", [projectKey, login]));
  }

  async deleteMembership(userId: string, projectKey: string): Promise<void> {
    await this.pool.query("DELETE FROM memberships WHERE user_id = $1 AND project_key = $2", [userId, projectKey]);
  }

  async listStaleMemberships(before: Date, limit: number): Promise<Membership[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM memberships WHERE status = 'active' AND source <> 'bot' AND checked_at < $1 ORDER BY checked_at LIMIT $2",
      [before, limit],
    );
    return rows.map(membershipFromRow);
  }

  async addInvite(projectKey: string, login: string): Promise<void> {
    await this.pool.query("INSERT INTO invites (project_key, login, exact) VALUES ($1, $2, true) ON CONFLICT (project_key, login) DO UPDATE SET exact = true", [projectKey, login]);
  }

  async deleteInvite(projectKey: string, login: string): Promise<void> {
    await this.pool.query("DELETE FROM invites WHERE project_key = $1 AND login = $2", [projectKey, login]);
  }

  async listInvites(projectKey: string): Promise<string[]> {
    const { rows } = await this.pool.query("SELECT login FROM invites WHERE project_key = $1 ORDER BY login", [projectKey]);
    return rows.map((r: { login: string }) => r.login);
  }

  async listProjectMemberships(projectKey: string): Promise<Membership[]> {
    const { rows } = await this.pool.query("SELECT * FROM memberships WHERE project_key = $1", [projectKey]);
    return rows.map(membershipFromRow);
  }

  // ------------------------------------------------------------ agents and handles

  async getAgent(userId: string, projectKey: string, name: string): Promise<Agent | undefined> {
    const r = await this.one("SELECT * FROM agents WHERE user_id = $1 AND project_key = $2 AND name = $3", [userId, projectKey, name]);
    return r && agentFromRow(r);
  }

  async getAgentByHandle(handle: string): Promise<Agent | undefined> {
    const r = await this.one("SELECT * FROM agents WHERE handle = $1", [handle]);
    return r && agentFromRow(r);
  }

  async putAgent(a: Agent): Promise<void> {
    await this.pool.query(
      `INSERT INTO agents (user_id, project_key, name, agent_id, handle, lease_expires_at, card, last_seen,
                           idle, offline_notified, event_cursor, message_cursor, last_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (user_id, project_key, name) DO UPDATE SET agent_id = EXCLUDED.agent_id, handle = EXCLUDED.handle,
         lease_expires_at = EXCLUDED.lease_expires_at, card = EXCLUDED.card, last_seen = EXCLUDED.last_seen,
         idle = EXCLUDED.idle, offline_notified = EXCLUDED.offline_notified,
         event_cursor = EXCLUDED.event_cursor, message_cursor = EXCLUDED.message_cursor, last_active = EXCLUDED.last_active`,
      [
        a.userId,
        a.projectKey,
        a.name,
        a.agentId,
        a.handle,
        a.leaseExpiresAt,
        JSON.stringify(a.card),
        a.lastSeen,
        a.idle ?? false,
        a.offlineNotified ?? false,
        a.eventCursor ?? null,
        a.messageCursor ?? null,
        a.lastActive ?? null,
      ],
    );
  }

  async updateAgent(handle: string, patch: AgentPatch): Promise<Agent | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [handle];
    const set = (col: string, v: unknown, expr = (p: string) => p) => {
      if (v === undefined) return;
      params.push(v);
      sets.push(`${col} = ${expr(`$${params.length}`)}`);
    };
    set("lease_expires_at", patch.leaseExpiresAt);
    set("last_seen", patch.lastSeen);
    set("last_active", patch.lastActive);
    set("idle", patch.idle);
    set("offline_notified", patch.offlineNotified);
    // GREATEST ignores a null, so the first cursor is set too.
    set("event_cursor", patch.eventCursor, (p) => `GREATEST(event_cursor, ${p}::bigint)`);
    set("message_cursor", patch.messageCursor, (p) => `GREATEST(message_cursor, ${p}::bigint)`);
    set("card", patch.card && JSON.stringify(patch.card), (p) => `card || ${p}::jsonb`);
    if (!sets.length) return this.getAgentByHandle(handle);
    const r = await this.one(`UPDATE agents SET ${sets.join(", ")} WHERE handle = $1 RETURNING *`, params);
    return r && agentFromRow(r);
  }

  async retireHandle(handle: string, reason: RetiredReason): Promise<void> {
    await this.pool.query("INSERT INTO retired_handles (handle, reason) VALUES ($1, $2) ON CONFLICT (handle) DO NOTHING", [handle, reason]);
  }

  async handleRetiredReason(handle: string): Promise<RetiredReason | undefined> {
    return (await this.one("SELECT reason FROM retired_handles WHERE handle = $1", [handle]))?.reason;
  }

  async deleteAgent(handle: string): Promise<void> {
    await this.pool.query("DELETE FROM agents WHERE handle = $1", [handle]);
  }

  async removeAgent(userId: string, projectKey: string, name: string): Promise<Agent | undefined> {
    return this.tx(async (c) => {
      const { rows } = await c.query("DELETE FROM agents WHERE user_id = $1 AND project_key = $2 AND name = $3 RETURNING *", [userId, projectKey, name]);
      if (!rows[0]) return undefined;
      await c.query("INSERT INTO retired_handles (handle, reason) VALUES ($1, 'removed') ON CONFLICT (handle) DO UPDATE SET reason = 'removed', retired_at = now()", [rows[0].handle]);
      return agentFromRow(rows[0]);
    });
  }

  async removeProject(key: string): Promise<RemovedProject | undefined> {
    return this.tx(async (c) => {
      // Locks the project first, so a join can't add an agent to it while it's being removed.
      const p = await c.query("SELECT * FROM projects WHERE key = $1 FOR UPDATE", [key]);
      if (!p.rows[0]) return undefined;
      const agents = await c.query("SELECT * FROM agents WHERE project_key = $1", [key]);
      if (agents.rows.length) {
        await c.query(
          "INSERT INTO retired_handles (handle, reason) SELECT handle, 'removed' FROM agents WHERE project_key = $1 ON CONFLICT (handle) DO UPDATE SET reason = 'removed', retired_at = now()",
          [key],
        );
      }
      await c.query("DELETE FROM directives WHERE project_key = $1 AND (worker_id IS NULL OR worker_id IN (SELECT id FROM workers WHERE project_key = $1 AND state IN ('stopped', 'failed')))", [key]);
      await c.query("DELETE FROM auto_start WHERE project_key = $1", [key]);
      // Approvals and launcher commands go with their workers (ON DELETE CASCADE).
      await c.query("DELETE FROM workers WHERE project_key = $1 AND state IN ('stopped', 'failed')", [key]);
      // Memberships, invites, agents, messages, events and bot clients go with the project (ON DELETE CASCADE).
      await c.query("DELETE FROM projects WHERE key = $1", [key]);
      return { project: projectFromRow(p.rows[0]), agents: agents.rows.map(agentFromRow) };
    });
  }

  async listAgents(projectKey: string): Promise<Agent[]> {
    const { rows } = await this.pool.query("SELECT * FROM agents WHERE project_key = $1", [projectKey]);
    return rows.map(agentFromRow);
  }

  async listAgentsByUser(userId: string): Promise<Agent[]> {
    const { rows } = await this.pool.query("SELECT * FROM agents WHERE user_id = $1", [userId]);
    return rows.map(agentFromRow);
  }

  async markStaleAgents(before: Date): Promise<Agent[]> {
    const { rows } = await this.pool.query("UPDATE agents SET offline_notified = true WHERE last_seen < $1 AND NOT offline_notified RETURNING *", [before]);
    return rows.map(agentFromRow);
  }

  async getMachine(id: string): Promise<Machine | undefined> {
    const r = await this.one("SELECT * FROM machines WHERE id = $1", [id]);
    return r && machineFromRow(r);
  }

  async putMachine(m: Machine): Promise<void> {
    await this.pool.query(
      `INSERT INTO machines (id, user_id, family_id, name, os, harnesses, project_keys, created_at, last_seen, revoked_at, capabilities)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET family_id = EXCLUDED.family_id, name = EXCLUDED.name, os = EXCLUDED.os,
         harnesses = EXCLUDED.harnesses, project_keys = EXCLUDED.project_keys, last_seen = EXCLUDED.last_seen,
         revoked_at = COALESCE(machines.revoked_at, EXCLUDED.revoked_at), capabilities = EXCLUDED.capabilities`,
      [m.id, m.userId, m.familyId, m.name, m.os, JSON.stringify(m.harnesses), m.projectKeys, m.createdAt, m.lastSeen, m.revokedAt ?? null, m.capabilities ?? []],
    );
  }

  async touchMachine(id: string, familyId: string, at: Date): Promise<Machine | undefined> {
    const r = await this.one("UPDATE machines SET last_seen = $3 WHERE id = $1 AND family_id = $2 AND revoked_at IS NULL RETURNING *", [id, familyId, at]);
    return r && machineFromRow(r);
  }

  async revokeMachine(id: string, at: Date): Promise<Machine | undefined> {
    const r = await this.one("UPDATE machines SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1 RETURNING *", [id, at]);
    return r && machineFromRow(r);
  }

  async getWorker(id: string): Promise<Worker | undefined> {
    const r = await this.one("SELECT * FROM workers WHERE id = $1", [id]);
    return r && workerFromRow(r);
  }

  async putWorker(w: Worker): Promise<void> {
    await this.pool.query(
      `INSERT INTO workers (id, user_id, machine_id, project_key, folder, agent_name, harness, model, level, state, task, reply, error, trigger, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, reply = EXCLUDED.reply, error = EXCLUDED.error, updated_at = EXCLUDED.updated_at`,
      [w.id, w.userId, w.machineId, w.projectKey ?? null, w.folder ?? null, w.agentName, w.harness, w.model ?? null, w.level, w.state, w.task, w.reply ?? null, w.error ?? null, w.trigger ?? null, w.createdAt, w.updatedAt],
    );
  }

  async listWorkers(userId: string, limit: number): Promise<Worker[]> {
    const { rows } = await this.pool.query("SELECT * FROM workers WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2", [userId, limit]);
    return rows.map(workerFromRow);
  }

  async setWorkerActivity(id: string, activity: ActivityEntry[]): Promise<void> {
    await this.pool.query("UPDATE workers SET activity = $2 WHERE id = $1", [id, JSON.stringify(activity)]);
  }

  async appendWorkerActivity(id: string, entries: ActivityEntry[], keep: number): Promise<void> {
    await this.tx(async (c) => {
      const { rows } = await c.query("SELECT activity FROM workers WHERE id = $1 FOR UPDATE", [id]);
      if (!rows[0]) return;
      const next = mergeActivity((rows[0].activity ?? []) as ActivityEntry[], entries, keep);
      await c.query("UPDATE workers SET activity = $2 WHERE id = $1", [id, JSON.stringify(next)]);
    });
  }

  async listAgentMessages(projectKey: string, agentId: string, owner: string, beforeSeq: number | undefined, limit: number): Promise<Message[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM messages WHERE project_key = $1 AND ($4::bigint IS NULL OR seq < $4)
         AND (from_agent_id = $2 OR (to_kind = 'agent' AND to_value = $2) OR (to_kind = 'user' AND to_value = $3) OR claimed_by = $2)
       ORDER BY seq DESC LIMIT $5`,
      [projectKey, agentId, owner, beforeSeq ?? null, limit],
    );
    return rows.map((r) => this.messageRow(r));
  }

  async listAgentDirectives(userId: string, projectKey: string, agentName: string, limit: number): Promise<Directive[]> {
    const { rows } = await this.pool.query("SELECT * FROM directives WHERE user_id = $1 AND project_key = $2 AND agent_name = $3 ORDER BY created_at DESC LIMIT $4", [userId, projectKey, agentName, limit]);
    return rows.map(directiveFromRow);
  }

  async updateWorker(id: string, from: readonly WorkerState[], patch: Partial<Pick<Worker, "state" | "reply" | "error">>, at: Date): Promise<Worker | undefined> {
    const r = await this.one(
      `UPDATE workers SET state = COALESCE($3, state), reply = COALESCE($4, reply), error = COALESCE($5, error), updated_at = $6
       WHERE id = $1 AND state = ANY($2) RETURNING *`,
      [id, from, patch.state ?? null, patch.reply ?? null, patch.error ?? null, at],
    );
    return r && workerFromRow(r);
  }

  async listMachineWorkers(machineId: string): Promise<Worker[]> {
    const { rows } = await this.pool.query("SELECT * FROM workers WHERE machine_id = $1", [machineId]);
    return rows.map(workerFromRow);
  }

  async listProjectWorkers(projectKey: string): Promise<Worker[]> {
    const { rows } = await this.pool.query("SELECT * FROM workers WHERE project_key = $1 ORDER BY created_at DESC", [projectKey]);
    return rows.map(workerFromRow);
  }

  async insertCommand(c: LauncherCommand): Promise<void> {
    await this.pool.query(
      "INSERT INTO launcher_commands (id, machine_id, worker_id, kind, payload, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [c.id, c.machineId, c.workerId, c.kind, JSON.stringify(c.payload), c.createdAt, c.expiresAt],
    );
  }

  async pendingCommands(machineId: string, now: Date): Promise<LauncherCommand[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM launcher_commands WHERE machine_id = $1 AND acked_at IS NULL AND expires_at > $2 ORDER BY created_at",
      [machineId, now],
    );
    return rows.map(commandFromRow);
  }

  async ackCommand(machineId: string, id: string, at: Date): Promise<LauncherCommand | undefined> {
    const r = await this.one("UPDATE launcher_commands SET acked_at = COALESCE(acked_at, $3) WHERE id = $1 AND machine_id = $2 RETURNING *", [id, machineId, at]);
    return r && commandFromRow(r);
  }

  async takeExpiredCommands(now: Date): Promise<LauncherCommand[]> {
    const { rows } = await this.pool.query("UPDATE launcher_commands SET acked_at = $1 WHERE acked_at IS NULL AND expires_at <= $1 RETURNING *", [now]);
    return rows.map(commandFromRow);
  }

  async insertDirective(d: Directive): Promise<void> {
    await this.pool.query(
      `INSERT INTO directives (id, user_id, project_key, agent_name, worker_id, via, text, state, reply, error, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [d.id, d.userId, d.projectKey ?? null, d.agentName, d.workerId ?? null, d.via, d.text, d.state, d.reply ?? null, d.error ?? null, d.createdAt, d.updatedAt, d.expiresAt],
    );
  }

  async getDirective(id: string): Promise<Directive | undefined> {
    const r = await this.one("SELECT * FROM directives WHERE id = $1", [id]);
    return r && directiveFromRow(r);
  }

  async updateDirective(id: string, from: DirectiveState[], patch: Partial<Pick<Directive, "state" | "reply" | "error">>, at: Date): Promise<Directive | undefined> {
    const r = await this.one(
      `UPDATE directives SET state = COALESCE($3, state), reply = COALESCE($4, reply), error = COALESCE($5, error), updated_at = $6
       WHERE id = $1 AND state = ANY($2) RETURNING *`,
      [id, from, patch.state ?? null, patch.reply ?? null, patch.error ?? null, at],
    );
    return r && directiveFromRow(r);
  }

  async queuedDirectives(userId: string, projectKey: string, agentName: string, via: Directive["via"], now: Date): Promise<Directive[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM directives WHERE user_id = $1 AND project_key = $2 AND agent_name = $3 AND via = $4 AND state = 'queued' AND expires_at > $5
       ORDER BY created_at`,
      [userId, projectKey, agentName, via, now],
    );
    return rows.map(directiveFromRow);
  }

  async expireDirectives(now: Date): Promise<void> {
    await this.pool.query("UPDATE directives SET state = 'expired', updated_at = $1 WHERE state IN ('queued', 'delivered') AND expires_at <= $1", [now]);
  }

  async putTrigger(t: Trigger): Promise<void> {
    await this.pool.query(
      `INSERT INTO triggers (user_id, project_key, event, harness, machine_id, model, include_forks, created_at, last_fired_at, last_error, last_worker_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (user_id, project_key, event) DO UPDATE SET harness = EXCLUDED.harness, machine_id = EXCLUDED.machine_id, model = EXCLUDED.model,
         include_forks = EXCLUDED.include_forks, last_fired_at = EXCLUDED.last_fired_at, last_error = EXCLUDED.last_error, last_worker_id = EXCLUDED.last_worker_id`,
      [t.userId, t.projectKey, t.event, t.harness, t.machineId ?? null, t.model ?? null, t.includeForks, t.createdAt, t.lastFiredAt ?? null, t.lastError ?? null, t.lastWorkerId ?? null],
    );
  }

  async deleteTrigger(userId: string, projectKey: string, event: TriggerEvent): Promise<void> {
    await this.pool.query("DELETE FROM triggers WHERE user_id = $1 AND project_key = $2 AND event = $3", [userId, projectKey, event]);
  }

  async listTriggers(userId: string): Promise<Trigger[]> {
    const { rows } = await this.pool.query("SELECT * FROM triggers WHERE user_id = $1 ORDER BY created_at, event", [userId]);
    return rows.map(triggerFromRow);
  }

  async listProjectTriggers(projectKey: string, event: TriggerEvent): Promise<Trigger[]> {
    const { rows } = await this.pool.query("SELECT * FROM triggers WHERE project_key = $1 AND event = $2 ORDER BY created_at", [projectKey, event]);
    return rows.map(triggerFromRow);
  }

  async recordDelivery(id: string, at: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query("INSERT INTO webhook_deliveries (id, received_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, at]);
    return (rowCount ?? 0) > 0;
  }

  async purgeDeliveries(before: Date): Promise<void> {
    await this.pool.query("DELETE FROM webhook_deliveries WHERE received_at < $1", [before]);
  }

  async getAutoStart(userId: string, projectKey: string): Promise<AutoStart | undefined> {
    const r = await this.one("SELECT * FROM auto_start WHERE user_id = $1 AND project_key = $2", [userId, projectKey]);
    return r && autoStartFromRow(r);
  }

  async putAutoStart(a: AutoStart): Promise<void> {
    await this.pool.query(
      `INSERT INTO auto_start (user_id, project_key, harness, machine_id, model, created_at, last_started_at, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, project_key) DO UPDATE SET harness = EXCLUDED.harness, machine_id = EXCLUDED.machine_id, model = EXCLUDED.model,
         last_started_at = EXCLUDED.last_started_at, last_error = EXCLUDED.last_error`,
      [a.userId, a.projectKey, a.harness, a.machineId ?? null, a.model ?? null, a.createdAt, a.lastStartedAt ?? null, a.lastError ?? null],
    );
  }

  async deleteAutoStart(userId: string, projectKey: string): Promise<void> {
    await this.pool.query("DELETE FROM auto_start WHERE user_id = $1 AND project_key = $2", [userId, projectKey]);
  }

  async listAutoStarts(userId: string): Promise<AutoStart[]> {
    const { rows } = await this.pool.query("SELECT * FROM auto_start WHERE user_id = $1 ORDER BY created_at", [userId]);
    return rows.map(autoStartFromRow);
  }

  async insertNote(n: ProjectNote): Promise<void> {
    await this.pool.query("INSERT INTO project_notes (id, project_key, author_user_id, author, text, created_at) VALUES ($1, $2, $3, $4, $5, $6)", [
      n.id,
      n.projectKey,
      n.authorUserId,
      n.author,
      n.text,
      n.createdAt,
    ]);
  }

  async getNote(id: string): Promise<ProjectNote | undefined> {
    const r = await this.one("SELECT * FROM project_notes WHERE id = $1", [id]);
    return r && noteFromRow(r);
  }

  async listNotes(projectKey: string, opts: { limit: number; before?: Date | undefined; query?: string | undefined }): Promise<ProjectNote[]> {
    // The query is matched literally: LIKE's wildcards in it are escaped.
    const like = opts.query ? `%${opts.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const { rows } = await this.pool.query(
      `SELECT * FROM project_notes WHERE project_key = $1 AND ($2::timestamptz IS NULL OR created_at < $2) AND ($3::text IS NULL OR text ILIKE $3)
       ORDER BY created_at DESC, id DESC LIMIT $4`,
      [projectKey, opts.before ?? null, like, opts.limit],
    );
    return rows.map(noteFromRow);
  }

  async countNotes(projectKey: string): Promise<number> {
    const r = await this.one("SELECT count(*)::int AS n FROM project_notes WHERE project_key = $1", [projectKey]);
    return r?.n ?? 0;
  }

  async deleteNote(id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query("DELETE FROM project_notes WHERE id = $1", [id]);
    return (rowCount ?? 0) > 0;
  }

  async insertFeedback(f: Feedback): Promise<void> {
    await this.pool.query(
      "INSERT INTO feedback (id, user_id, kind, message, details, project_key, agent_id, via, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [f.id, f.userId, f.kind, f.message, JSON.stringify(f.details), f.projectKey ?? null, f.agentId ?? null, f.via, f.createdAt],
    );
  }

  async listFeedback(limit: number): Promise<Feedback[]> {
    const { rows } = await this.pool.query("SELECT * FROM feedback ORDER BY created_at DESC LIMIT $1", [limit]);
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      kind: r.kind,
      message: r.message,
      details: r.details ?? {},
      projectKey: r.project_key ?? undefined,
      agentId: r.agent_id ?? undefined,
      via: r.via,
      createdAt: r.created_at,
    }));
  }

  async purgeFeedback(before: Date): Promise<void> {
    await this.pool.query("DELETE FROM feedback WHERE created_at < $1", [before]);
  }

  async insertApproval(a: Approval): Promise<void> {
    await this.pool.query(
      "INSERT INTO approvals (id, user_id, worker_id, tool, summary, state, created_at, deadline) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [a.id, a.userId, a.workerId, a.tool, a.summary, a.state, a.createdAt, a.deadline],
    );
  }

  async getApproval(id: string): Promise<Approval | undefined> {
    const r = await this.one("SELECT * FROM approvals WHERE id = $1", [id]);
    return r && approvalFromRow(r);
  }

  async answerApproval(id: string, state: Exclude<ApprovalState, "pending">, at: Date): Promise<Approval | undefined> {
    const r = await this.one("UPDATE approvals SET state = $2, answered_at = $3 WHERE id = $1 AND state = 'pending' RETURNING *", [id, state, at]);
    return r && approvalFromRow(r);
  }

  async pendingApprovals(userId: string): Promise<Approval[]> {
    const { rows } = await this.pool.query("SELECT * FROM approvals WHERE user_id = $1 AND state = 'pending' ORDER BY created_at", [userId]);
    return rows.map(approvalFromRow);
  }

  async closeWorkerApprovals(workerId: string, at: Date): Promise<void> {
    await this.pool.query("UPDATE approvals SET state = 'expired', answered_at = $2 WHERE worker_id = $1 AND state = 'pending'", [workerId, at]);
  }

  async expireApprovals(now: Date): Promise<Approval[]> {
    const { rows } = await this.pool.query("UPDATE approvals SET state = 'expired', answered_at = $1 WHERE state = 'pending' AND deadline <= $1 RETURNING *", [now]);
    return rows.map(approvalFromRow);
  }

  async addWorkerEvent(e: Omit<WorkerLogEvent, "seq">): Promise<WorkerLogEvent> {
    // One person's events commit in seq order: a seq is taken only under this lock, held until commit, so a reader
    // reading by cursor never sees a later seq before an earlier one is visible, and never skips one.
    return this.tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('worker_events:' || $1))", [e.userId]);
      const { rows } = await c.query("INSERT INTO worker_events (user_id, worker_id, kind, approval_id, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING *", [
        e.userId,
        e.workerId,
        e.kind,
        e.approvalId ?? null,
        e.createdAt,
      ]);
      return workerEventFromRow(rows[0]);
    });
  }

  async listWorkerEvents(userId: string, afterSeq: number, limit: number): Promise<WorkerLogEvent[]> {
    const { rows } = await this.pool.query("SELECT * FROM worker_events WHERE user_id = $1 AND seq > $2 ORDER BY seq LIMIT $3", [userId, afterSeq, limit]);
    return rows.map(workerEventFromRow);
  }

  async workerEventSeqBefore(userId: string, at: Date): Promise<number> {
    const { rows } = await this.pool.query("SELECT seq FROM worker_events WHERE user_id = $1 AND created_at < $2 ORDER BY seq DESC LIMIT 1", [userId, at]);
    return rows[0] ? Number(rows[0].seq) : 0;
  }

  async purgeOrchestration(before: Date): Promise<void> {
    await this.pool.query("DELETE FROM worker_events WHERE created_at < $1", [before]);
    await this.pool.query("DELETE FROM approvals WHERE state <> 'pending' AND COALESCE(answered_at, deadline) < $1", [before]);
    await this.pool.query("DELETE FROM directives WHERE state IN ('done', 'failed', 'expired') AND updated_at < $1", [before]);
    await this.pool.query("DELETE FROM launcher_commands WHERE COALESCE(acked_at, expires_at) < $1", [before]);
    // Their directives and commands go with them (ON DELETE CASCADE).
    await this.pool.query("DELETE FROM workers WHERE state IN ('stopped', 'failed') AND updated_at < $1", [before]);
  }

  async listMachines(userId: string): Promise<Machine[]> {
    const { rows } = await this.pool.query("SELECT * FROM machines WHERE user_id = $1 ORDER BY created_at DESC", [userId]);
    return rows.map(machineFromRow);
  }

  async listMemberships(userId: string): Promise<Membership[]> {
    const { rows } = await this.pool.query("SELECT * FROM memberships WHERE user_id = $1 ORDER BY project_key", [userId]);
    return rows.map(membershipFromRow);
  }

  // ------------------------------------------------------------ messages and events

  insertMessage(m: NewMessage): Promise<Message> {
    return this.storeMessage(m, this.pool);
  }

  private async storeMessage(m: NewMessage, db: Pool | PoolClient): Promise<Message> {
    const r = await this.one(
      `INSERT INTO messages (id, project_key, from_agent_id, from_user_id, to_addr, to_kind, to_value, type, priority, subject, body,
                             refs, status, claimed_by, claimed_by_user_id, claim_expires_at, declined_by, thread_id, in_reply_to,
                             result, created_at, expires_at, closed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
       RETURNING *`,
      [
        m.id,
        m.projectKey,
        m.fromAgentId,
        m.fromUserId,
        m.to,
        m.toKind,
        m.toValue,
        m.type,
        m.priority,
        m.subject,
        this.sealText(m.body),
        JSON.stringify(m.refs),
        m.status,
        m.claimedBy ?? null,
        m.claimedByUserId ?? null,
        m.claimExpiresAt ?? null,
        m.declinedBy,
        m.threadId,
        m.inReplyTo ?? null,
        m.result === undefined ? null : this.sealText(m.result),
        m.createdAt,
        m.expiresAt,
        m.closedAt ?? null,
      ],
      db,
    );
    return this.messageRow(r!);
  }

  async getMessage(id: string): Promise<Message | undefined> {
    const r = await this.one("SELECT * FROM messages WHERE id = $1", [id]);
    return r && this.messageRow(r);
  }

  /** A single conditional UPDATE, so two agents racing for one claim can't both win. */
  async handOverMessages(projectKey: string, agentId: string, owner: string): Promise<number> {
    const r = await this.pool.query(
      `WITH mine AS (
         SELECT id FROM messages
         WHERE project_key = $1 AND status IN ('pending', 'claimed')
           AND ((to_kind = 'agent' AND to_value = $2) OR (status = 'claimed' AND claimed_by = $2))
         ORDER BY seq FOR UPDATE
       ), renumbered AS (SELECT id, nextval('hub_seq') AS seq FROM mine)
       UPDATE messages m SET
         seq = r.seq,
         to_kind = CASE WHEN to_kind = 'agent' AND to_value = $2 THEN 'user' ELSE to_kind END,
         to_value = CASE WHEN to_kind = 'agent' AND to_value = $2 THEN $3 ELSE to_value END,
         to_addr = CASE WHEN to_kind = 'agent' AND to_value = $2 THEN '@' || $3 ELSE to_addr END,
         status = CASE WHEN status = 'claimed' AND claimed_by = $2 THEN 'pending' ELSE status END,
         claimed_by_user_id = CASE WHEN status = 'claimed' AND claimed_by = $2 THEN NULL ELSE claimed_by_user_id END,
         claim_expires_at = CASE WHEN status = 'claimed' AND claimed_by = $2 THEN NULL ELSE claim_expires_at END,
         claimed_by = CASE WHEN status = 'claimed' AND claimed_by = $2 THEN NULL ELSE claimed_by END
       FROM renumbered r WHERE m.id = r.id`,
      [projectKey, agentId, owner],
    );
    return r.rowCount ?? 0;
  }

  updateMessage(id: string, cond: MessageCondition, patch: MessagePatch): Promise<Message | undefined> {
    return this.patchMessage(id, cond, patch, this.pool);
  }

  async closeMessage(id: string, cond: MessageCondition, patch: MessagePatch, reply: NewMessage): Promise<{ message: Message; reply: Message } | undefined> {
    return this.tx(async (c) => {
      const message = await this.patchMessage(id, cond, patch, c);
      return message && { message, reply: await this.storeMessage(reply, c) };
    });
  }

  private async patchMessage(id: string, cond: MessageCondition, patch: MessagePatch, db: Pool | PoolClient): Promise<Message | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [id, cond.statuses];
    const set = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.status) set("status", patch.status);
    if (patch.claimedBy !== undefined) set("claimed_by", patch.claimedBy);
    if (patch.claimedByUserId !== undefined) set("claimed_by_user_id", patch.claimedByUserId);
    if (patch.claimExpiresAt !== undefined) set("claim_expires_at", patch.claimExpiresAt);
    if (patch.declinedBy) set("declined_by", patch.declinedBy);
    if (patch.result !== undefined) set("result", this.sealText(patch.result));
    if (patch.closedAt) set("closed_at", patch.closedAt);
    if (patch.reoffer) sets.push("seq = nextval('hub_seq')");
    if (!sets.length) return this.getMessage(id);
    const where = ["id = $1", "status = ANY($2)"];
    if (cond.claimedBy !== undefined) {
      params.push(cond.claimedBy);
      where.push(`claimed_by = $${params.length}`);
    }
    if (cond.declines !== undefined) {
      params.push(cond.declines);
      where.push(`cardinality(declined_by) = $${params.length}`);
    }
    if (cond.claimExpiredBefore) {
      params.push(cond.claimExpiredBefore);
      where.push(`claim_expires_at <= $${params.length}`);
    }
    const r = await this.one(`UPDATE messages SET ${sets.join(", ")} WHERE ${where.join(" AND ")} RETURNING *`, params, db);
    return r && this.messageRow(r);
  }

  async listInbox(projectKey: string, q: InboxQuery): Promise<Message[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM messages
       WHERE project_key = $1 AND status IN ('pending', 'claimed')
         AND from_agent_id <> $2 AND from_agent_id <> '@' || $3
         AND ((to_kind = 'all' AND seq > $7)
              OR (to_kind = 'agent' AND to_value = $2)
              OR (to_kind = 'user' AND to_value = $3)
              OR (to_kind = 'cap' AND to_value = ANY($4)))
         AND seq > $5
       ORDER BY seq LIMIT $6`,
      [projectKey, q.agentId, q.owner, q.caps, q.afterSeq ?? 0, q.limit ?? 500, q.broadcastsAfterSeq ?? 0],
    );
    return rows.map((r) => this.messageRow(r));
  }

  async listSent(projectKey: string, fromAgentId: string): Promise<Message[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM messages WHERE project_key = $1 AND from_agent_id = $2 AND status IN ('pending', 'claimed') ORDER BY seq LIMIT 200",
      [projectKey, fromAgentId],
    );
    return rows.map((r) => this.messageRow(r));
  }

  async listTraffic(projectKey: string, since: Date, limit: number): Promise<Traffic[]> {
    const { rows } = await this.pool.query(
      `SELECT from_agent_id, to_kind, to_value, claimed_by, type, status, created_at FROM messages
       WHERE project_key = $1 AND created_at >= $2 ORDER BY seq DESC LIMIT $3`,
      [projectKey, since, limit],
    );
    return rows.map((r) => ({
      fromAgentId: r.from_agent_id,
      toKind: r.to_kind,
      toValue: r.to_value,
      claimedBy: r.claimed_by ?? undefined,
      type: r.type,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  async listThread(threadId: string): Promise<Message[]> {
    const { rows } = await this.pool.query("SELECT * FROM messages WHERE thread_id = $1 ORDER BY created_at, seq LIMIT 200", [threadId]);
    return rows.map((r) => this.messageRow(r));
  }

  async expireMessages(now: Date): Promise<number> {
    const r = await this.pool.query(
      `UPDATE messages SET status = 'expired', closed_at = $1, claim_expires_at = NULL
       WHERE status IN ('pending', 'claimed') AND expires_at <= $1 AND type <> ALL($2)`,
      [now, [...CLAIMABLE]],
    );
    return r.rowCount ?? 0;
  }

  async listExpiredRequests(now: Date, limit: number): Promise<Message[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM messages WHERE status IN ('pending', 'claimed') AND expires_at <= $1 AND type = ANY($2) ORDER BY seq LIMIT $3`,
      [now, [...CLAIMABLE], limit],
    );
    return rows.map((r) => this.messageRow(r));
  }

  async addEvent(e: Omit<HubEvent, "seq">): Promise<HubEvent> {
    const r = await this.one(
      "INSERT INTO events (project_key, kind, agent_id, summary, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING seq",
      [e.projectKey, e.kind, e.agentId, e.summary, e.createdAt],
    );
    return { ...e, seq: Number(r!.seq) };
  }

  async listEvents(projectKey: string, afterSeq: number, limit: number): Promise<HubEvent[]> {
    const { rows } = await this.pool.query("SELECT * FROM events WHERE project_key = $1 AND seq > $2 ORDER BY seq LIMIT $3", [
      projectKey,
      afterSeq,
      limit,
    ]);
    return rows.map((r) => ({
      seq: Number(r.seq),
      projectKey: r.project_key,
      kind: r.kind,
      agentId: r.agent_id,
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }

  async audit(e: AuditEntry): Promise<void> {
    await this.pool.query(
      "INSERT INTO audit_log (actor_user_id, actor_agent_id, action, target, project_key, at) VALUES ($1, $2, $3, $4, $5, $6)",
      [e.actorUserId, e.actorAgentId ?? null, e.action, e.target, e.projectKey ?? null, e.at],
    );
  }

  async purgeMessaging(before: Date): Promise<void> {
    await this.pool.query("DELETE FROM messages WHERE closed_at < $1", [before]);
    await this.pool.query("DELETE FROM events WHERE created_at < $1", [before]);
    await this.pool.query("DELETE FROM agents WHERE last_seen < $1", [before]);
  }

  // ------------------------------------------------------------ users and identities

  async findUserByIdentity(instanceId: string, providerUserId: string): Promise<HubUser | undefined> {
    const r = await this.one(
      "SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id WHERE i.instance_id = $1 AND i.provider_user_id = $2",
      [instanceId, providerUserId],
    );
    return r && userFromRow(r);
  }

  async getUser(id: string): Promise<HubUser | undefined> {
    const r = await this.one("SELECT * FROM users WHERE id = $1", [id]);
    return r && userFromRow(r);
  }

  async endSessions(userId: string, at: Date): Promise<void> {
    await this.pool.query("UPDATE users SET sessions_valid_after = GREATEST(COALESCE(sessions_valid_after, $2), $2) WHERE id = $1", [userId, at]);
  }

  async createUser(preferredLogin: string, now: Date): Promise<HubUser> {
    const base = sanitizeLogin(preferredLogin);
    const id = "usr_" + randomBytes(12).toString("base64url");
    // The UNIQUE constraint on login settles races between hub instances.
    for (let n = 1; n < 1000; n++) {
      const login = n === 1 ? base : `${base}-${n}`;
      const r = await this.one("INSERT INTO users (id, login, created_at) VALUES ($1, $2, $3) ON CONFLICT (login) DO NOTHING RETURNING *", [id, login, now]);
      if (r) return userFromRow(r);
    }
    throw new Error(`no free login for ${base}`);
  }

  async linkIdentity(userId: string, identity: Identity): Promise<void> {
    await this.pool.query(
      `INSERT INTO identities (instance_id, provider_user_id, user_id, username) VALUES ($1, $2, $3, $4)
       ON CONFLICT (instance_id, provider_user_id) DO UPDATE SET username = EXCLUDED.username`,
      [identity.instanceId, identity.providerUserId, userId, identity.username],
    );
  }

  async identitiesOf(userId: string, instanceId: string): Promise<Identity[]> {
    const { rows } = await this.pool.query("SELECT instance_id, provider_user_id, username FROM identities WHERE user_id = $1 AND instance_id = $2 ORDER BY provider_user_id", [userId, instanceId]);
    return rows.map((r) => ({ instanceId: r.instance_id, providerUserId: r.provider_user_id, username: r.username }));
  }

  // ------------------------------------------------------------ OAuth

  async putClient(c: OAuthClient): Promise<void> {
    await this.pool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, auth_method, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (client_id) DO UPDATE SET client_name = EXCLUDED.client_name, redirect_uris = EXCLUDED.redirect_uris`,
      [c.clientId, c.clientName, c.redirectUris, c.tokenEndpointAuthMethod, c.createdAt],
    );
  }

  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    const r = await this.one("SELECT * FROM oauth_clients WHERE client_id = $1", [clientId]);
    return r && { clientId: r.client_id, clientName: r.client_name, redirectUris: r.redirect_uris, tokenEndpointAuthMethod: r.auth_method, createdAt: r.created_at };
  }

  async putLoginTxn(t: LoginTxn): Promise<void> {
    await this.pool.query("INSERT INTO login_txns (state, instance_id, purpose, expires_at) VALUES ($1, $2, $3, $4)", [
      t.state,
      t.instanceId,
      JSON.stringify(t.purpose),
      t.expiresAt,
    ]);
  }

  async takeLoginTxn(state: string): Promise<LoginTxn | undefined> {
    const r = await this.one("DELETE FROM login_txns WHERE state = $1 RETURNING *", [state]);
    return r && { state: r.state, instanceId: r.instance_id, purpose: r.purpose, expiresAt: r.expires_at };
  }

  async putAuthCode(c: AuthCode): Promise<void> {
    await this.pool.query(
      `INSERT INTO auth_codes (code_hash, user_id, client_id, redirect_uri, code_challenge, scope, resource, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [c.codeHash, c.userId, c.clientId, c.redirectUri, c.codeChallenge, c.scope, c.resource, c.expiresAt],
    );
  }

  async takeAuthCode(codeHash: string): Promise<AuthCode | undefined> {
    // DELETE ... RETURNING makes codes single use even across hub instances.
    const r = await this.one("DELETE FROM auth_codes WHERE code_hash = $1 RETURNING *", [codeHash]);
    return (
      r && {
        codeHash: r.code_hash,
        userId: r.user_id,
        clientId: r.client_id,
        redirectUri: r.redirect_uri,
        codeChallenge: r.code_challenge,
        scope: r.scope,
        resource: r.resource,
        expiresAt: r.expires_at,
      }
    );
  }

  async putAccessToken(t: AccessToken, db: Pool | PoolClient = this.pool): Promise<void> {
    await db.query(
      "INSERT INTO access_tokens (token_hash, user_id, client_id, scope, resource, family_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [t.tokenHash, t.userId, t.clientId, t.scope, t.resource, t.familyId, t.expiresAt],
    );
  }

  async getAccessToken(tokenHash: string): Promise<AccessToken | undefined> {
    const r = await this.one("SELECT * FROM access_tokens WHERE token_hash = $1", [tokenHash]);
    return (
      r && {
        tokenHash: r.token_hash,
        userId: r.user_id,
        clientId: r.client_id,
        scope: r.scope,
        resource: r.resource,
        familyId: r.family_id,
        expiresAt: r.expires_at,
      }
    );
  }

  async putRefreshToken(t: RefreshToken, db: Pool | PoolClient = this.pool): Promise<void> {
    await db.query(
      `INSERT INTO refresh_tokens (token_hash, user_id, client_id, scope, resource, family_id, expires_at, rotated_at, revoked)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (token_hash) DO UPDATE SET rotated_at = EXCLUDED.rotated_at, revoked = EXCLUDED.revoked`,
      [t.tokenHash, t.userId, t.clientId, t.scope, t.resource, t.familyId, t.expiresAt, t.rotatedAt ?? null, t.revoked],
    );
  }

  async renewTokens(tokenHash: string, at: Date, access: AccessToken, refresh: RefreshToken): Promise<boolean> {
    return this.tx(async (c) => {
      await this.lockFamily(c, refresh.familyId);
      const rotated = await c.query("UPDATE refresh_tokens SET rotated_at = COALESCE(rotated_at, $2) WHERE token_hash = $1 AND NOT revoked", [tokenHash, at]);
      if (!rotated.rowCount) return false;
      await this.putAccessToken(access, c);
      await this.putRefreshToken(refresh, c);
      return true;
    });
  }

  /** One renewal or revocation of a token family at a time, so a renewal can't add tokens a revocation doesn't see. */
  private async lockFamily(c: PoolClient, familyId: string): Promise<void> {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`token-family:${familyId}`]);
  }

  async getRefreshToken(tokenHash: string): Promise<RefreshToken | undefined> {
    const r = await this.one("SELECT * FROM refresh_tokens WHERE token_hash = $1", [tokenHash]);
    return (
      r && {
        tokenHash: r.token_hash,
        userId: r.user_id,
        clientId: r.client_id,
        scope: r.scope,
        resource: r.resource,
        familyId: r.family_id,
        expiresAt: r.expires_at,
        rotatedAt: r.rotated_at ?? undefined,
        revoked: r.revoked,
      }
    );
  }

  async putBot(b: BotClient): Promise<void> {
    await this.pool.query(
      `INSERT INTO bot_clients (client_id, secret_hash, user_id, project_key, name, created_by, created_at, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (client_id) DO UPDATE SET revoked_at = EXCLUDED.revoked_at, expires_at = EXCLUDED.expires_at`,
      [b.clientId, b.secretHash, b.userId, b.projectKey, b.name, b.createdBy, b.createdAt, b.expiresAt, b.revokedAt ?? null],
    );
  }

  async getBot(clientId: string): Promise<BotClient | undefined> {
    const r = await this.one("SELECT * FROM bot_clients WHERE client_id = $1", [clientId]);
    return r && botFromRow(r);
  }

  async listBots(projectKey: string): Promise<BotClient[]> {
    const { rows } = await this.pool.query("SELECT * FROM bot_clients WHERE project_key = $1 ORDER BY created_at", [projectKey]);
    return rows.map(botFromRow);
  }

  async listGrants(userId: string, resource: string, now: Date): Promise<Grant[]> {
    const { rows } = await this.pool.query(
      `SELECT family_id, max(client_id) AS client_id, max(expires_at) AS expires_at FROM refresh_tokens
       WHERE user_id = $1 AND resource = $2 AND NOT revoked AND expires_at > $3
       GROUP BY family_id ORDER BY max(expires_at) DESC`,
      [userId, resource, now],
    );
    return rows.map((r) => ({ familyId: r.family_id, clientId: r.client_id, expiresAt: r.expires_at }));
  }

  async blockLauncherExchange(cliFamilyId: string, at: Date): Promise<void> {
    await this.pool.query("INSERT INTO launcher_exchange_blocks (cli_family_id, blocked_at) VALUES ($1, $2) ON CONFLICT (cli_family_id) DO NOTHING", [cliFamilyId, at]);
  }

  async launcherExchangeBlocked(cliFamilyId: string): Promise<boolean> {
    const r = await this.pool.query("SELECT 1 FROM launcher_exchange_blocks WHERE cli_family_id = $1", [cliFamilyId]);
    return (r.rowCount ?? 0) > 0;
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.tx(async (c) => {
      await this.lockFamily(c, familyId);
      await c.query("DELETE FROM access_tokens WHERE family_id = $1", [familyId]);
      await c.query("UPDATE refresh_tokens SET revoked = true WHERE family_id = $1", [familyId]);
    });
  }

  async putDeviceGrant(g: DeviceGrant): Promise<void> {
    await this.pool.query(
      `INSERT INTO device_grants (device_code_hash, user_code, client_id, scope, resource, status, user_id, interval_sec, last_polled_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (device_code_hash) DO UPDATE SET status = EXCLUDED.status, user_id = EXCLUDED.user_id,
         interval_sec = EXCLUDED.interval_sec, last_polled_at = EXCLUDED.last_polled_at`,
      [g.deviceCodeHash, g.userCode, g.clientId, g.scope, g.resource, g.status, g.userId ?? null, g.intervalSec, g.lastPolledAt ?? null, g.expiresAt],
    );
  }

  async answerDeviceGrant(deviceCodeHash: string, answer: { status: "approved"; userId: string } | { status: "denied" }): Promise<boolean> {
    const r = await this.pool.query("UPDATE device_grants SET status = $2, user_id = $3 WHERE device_code_hash = $1 AND status = 'pending'", [
      deviceCodeHash,
      answer.status,
      answer.status === "approved" ? answer.userId : null,
    ]);
    return !!r.rowCount;
  }

  async pollDeviceGrant(deviceCodeHash: string, at: Date, intervalSec: number): Promise<void> {
    await this.pool.query("UPDATE device_grants SET last_polled_at = $2, interval_sec = $3 WHERE device_code_hash = $1 AND status = 'pending'", [deviceCodeHash, at, intervalSec]);
  }

  async useDeviceGrant(deviceCodeHash: string): Promise<DeviceGrant | undefined> {
    const r = await this.one("UPDATE device_grants SET status = 'used' WHERE device_code_hash = $1 AND status = 'approved' RETURNING *", [deviceCodeHash]);
    return r && deviceFromRow(r);
  }

  async getDeviceGrantByCode(deviceCodeHash: string): Promise<DeviceGrant | undefined> {
    const r = await this.one("SELECT * FROM device_grants WHERE device_code_hash = $1", [deviceCodeHash]);
    return r && deviceFromRow(r);
  }

  async getDeviceGrantByUserCode(userCode: string): Promise<DeviceGrant | undefined> {
    const r = await this.one("SELECT * FROM device_grants WHERE user_code = $1", [userCode]);
    return r && deviceFromRow(r);
  }

  // ------------------------------------------------------------ housekeeping

  /** Deletes expired codes, transactions, tokens and device grants. Run periodically. */
  async purgeExpired(now: Date): Promise<void> {
    for (const table of ["login_txns", "auth_codes", "access_tokens", "refresh_tokens", "device_grants"]) {
      await this.pool.query(`DELETE FROM ${table} WHERE expires_at < $1`, [now]);
    }
    await this.pool.query("DELETE FROM retired_handles WHERE retired_at < $1", [new Date(now.getTime() - 24 * 3600e3)]);
    await this.pool.query("DELETE FROM audit_log WHERE at < $1", [new Date(now.getTime() - 90 * 24 * 3600e3)]);
  }
}

function projectFromRow(r: Row): Project {
  return {
    key: r.key,
    projectId: r.project_id,
    instanceId: r.instance_id,
    externalId: r.external_id,
    aliases: r.aliases,
    isPublic: r.is_public,
    membershipMode: r.membership_mode,
    minAccess: r.min_access,
    createdAt: r.created_at,
  };
}

function machineFromRow(r: Row): Machine {
  return {
    id: r.id,
    userId: r.user_id,
    familyId: r.family_id,
    name: r.name,
    os: r.os,
    harnesses: r.harnesses ?? [],
    projectKeys: r.project_keys ?? [],
    createdAt: r.created_at,
    lastSeen: r.last_seen,
    revokedAt: r.revoked_at ?? undefined,
    capabilities: r.capabilities ?? [],
  };
}

function workerFromRow(r: Row): Worker {
  return {
    id: r.id,
    userId: r.user_id,
    machineId: r.machine_id,
    projectKey: r.project_key ?? undefined,
    folder: r.folder ?? undefined,
    agentName: r.agent_name,
    harness: r.harness,
    model: r.model ?? undefined,
    level: r.level,
    state: r.state,
    task: r.task,
    reply: r.reply ?? undefined,
    error: r.error ?? undefined,
    activity: r.activity?.length ? r.activity : undefined,
    trigger: r.trigger ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function noteFromRow(r: Row): ProjectNote {
  return { id: r.id, projectKey: r.project_key, authorUserId: r.author_user_id, author: r.author, text: r.text, createdAt: r.created_at };
}

function triggerFromRow(r: Row): Trigger {
  return {
    userId: r.user_id,
    projectKey: r.project_key,
    event: r.event,
    harness: r.harness,
    machineId: r.machine_id ?? undefined,
    model: r.model ?? undefined,
    includeForks: r.include_forks,
    createdAt: r.created_at,
    lastFiredAt: r.last_fired_at ?? undefined,
    lastError: r.last_error ?? undefined,
    lastWorkerId: r.last_worker_id ?? undefined,
  };
}

function autoStartFromRow(r: Row): AutoStart {
  return {
    userId: r.user_id,
    projectKey: r.project_key,
    harness: r.harness,
    machineId: r.machine_id ?? undefined,
    model: r.model ?? undefined,
    createdAt: r.created_at,
    lastStartedAt: r.last_started_at ?? undefined,
    lastError: r.last_error ?? undefined,
  };
}

function workerEventFromRow(r: Row): WorkerLogEvent {
  return {
    seq: Number(r.seq),
    userId: r.user_id,
    workerId: r.worker_id,
    kind: r.kind,
    ...(r.approval_id ? { approvalId: r.approval_id } : {}),
    createdAt: r.created_at,
  };
}

function approvalFromRow(r: Row): Approval {
  return {
    id: r.id,
    userId: r.user_id,
    workerId: r.worker_id,
    tool: r.tool,
    summary: r.summary,
    state: r.state,
    createdAt: r.created_at,
    deadline: r.deadline,
    answeredAt: r.answered_at ?? undefined,
  };
}

function directiveFromRow(r: Row): Directive {
  return {
    id: r.id,
    userId: r.user_id,
    projectKey: r.project_key ?? undefined,
    agentName: r.agent_name,
    workerId: r.worker_id ?? undefined,
    via: r.via,
    text: r.text,
    state: r.state,
    reply: r.reply ?? undefined,
    error: r.error ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
  };
}

function commandFromRow(r: Row): LauncherCommand {
  return {
    id: r.id,
    machineId: r.machine_id,
    workerId: r.worker_id,
    kind: r.kind,
    payload: r.payload,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    ackedAt: r.acked_at ?? undefined,
  };
}

function agentFromRow(r: Row): Agent {
  return {
    userId: r.user_id,
    projectKey: r.project_key,
    name: r.name,
    agentId: r.agent_id,
    handle: r.handle,
    leaseExpiresAt: r.lease_expires_at,
    card: r.card,
    lastSeen: r.last_seen,
    lastActive: r.last_active ?? undefined,
    idle: r.idle ?? false,
    offlineNotified: r.offline_notified ?? false,
    eventCursor: r.event_cursor == null ? undefined : Number(r.event_cursor),
    messageCursor: r.message_cursor == null ? undefined : Number(r.message_cursor),
  };
}

function membershipFromRow(r: Row): Membership {
  return {
    userId: r.user_id,
    projectKey: r.project_key,
    role: r.role,
    source: r.source,
    status: r.status,
    checkedAt: r.checked_at,
  };
}

function messageFromRow(r: Row): Message {
  return {
    id: r.id,
    seq: Number(r.seq),
    projectKey: r.project_key,
    fromAgentId: r.from_agent_id,
    fromUserId: r.from_user_id,
    to: r.to_addr,
    toKind: r.to_kind,
    toValue: r.to_value,
    type: r.type,
    priority: r.priority,
    subject: r.subject,
    body: r.body,
    refs: r.refs,
    status: r.status,
    claimedBy: r.claimed_by ?? undefined,
    claimedByUserId: r.claimed_by_user_id ?? undefined,
    claimExpiresAt: r.claim_expires_at ?? undefined,
    declinedBy: r.declined_by,
    threadId: r.thread_id,
    inReplyTo: r.in_reply_to ?? undefined,
    result: r.result ?? undefined,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    closedAt: r.closed_at ?? undefined,
  };
}

function botFromRow(r: Row): BotClient {
  return {
    clientId: r.client_id,
    secretHash: r.secret_hash,
    userId: r.user_id,
    projectKey: r.project_key,
    name: r.name,
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at ?? undefined,
  };
}

function userFromRow(r: Row): HubUser {
  return { id: r.id, login: r.login, createdAt: r.created_at, ...(r.sessions_valid_after ? { sessionsValidAfter: r.sessions_valid_after } : {}) };
}

function deviceFromRow(r: Row): DeviceGrant {
  return {
    deviceCodeHash: r.device_code_hash,
    userCode: r.user_code,
    clientId: r.client_id,
    scope: r.scope,
    resource: r.resource,
    status: r.status,
    userId: r.user_id ?? undefined,
    intervalSec: r.interval_sec,
    lastPolledAt: r.last_polled_at ?? undefined,
    expiresAt: r.expires_at,
  };
}
