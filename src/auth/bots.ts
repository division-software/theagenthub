import { timingSafeEqual } from "node:crypto";
import type { Agent, Store } from "../projects/store.js";
import { randomToken, sha256 } from "./crypto.js";
import type { AuthStore, BotClient } from "./store.js";

export const BOT_CLIENT_PREFIX = "ahbot_";
export const MAX_BOTS_PER_PROJECT = 20;
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
const NAME = /^[a-z0-9][a-z0-9-]{0,29}$/;

export class BotError extends Error {
  constructor(
    public readonly code: "NOT_PROJECT_ADMIN" | "INVALID_BOT_NAME" | "TOO_MANY_BOTS" | "BOT_NOT_FOUND",
    message: string,
  ) {
    super(message);
    this.name = "BotError";
  }
}

export interface BotSummary {
  client_id: string;
  name: string;
  login: string;
  created_at: string;
  expires_at: string;
  status: "active" | "expired" | "revoked";
}

/**
 * Bot clients for CI and headless agents. Only a project admin (repo admin on the
 * code host, re-checked every 15 minutes) can create or revoke them, and each bot
 * is limited to the project it was created for. The secret is shown once.
 */
export class BotService {
  constructor(
    private readonly d: { auth: AuthStore; store: Store; now?: () => Date },
  ) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  private async requireAdmin(agent: Agent): Promise<void> {
    const m = await this.d.store.getMembership(agent.userId, agent.projectKey);
    if (m?.status !== "active" || m.role !== "admin") {
      throw new BotError("NOT_PROJECT_ADMIN", "only project admins (repo admins on the code host) can manage bots");
    }
  }

  async create(agent: Agent, name: string, expiresInDays = DEFAULT_DAYS): Promise<{ bot: BotSummary; clientSecret: string }> {
    await this.requireAdmin(agent);
    const clean = name.toLowerCase();
    if (!NAME.test(clean)) throw new BotError("INVALID_BOT_NAME", "bot names are 1-30 characters: lowercase letters, digits and -");
    const active = (await this.d.auth.listBots(agent.projectKey)).filter((b) => this.status(b) === "active");
    if (active.length >= MAX_BOTS_PER_PROJECT) throw new BotError("TOO_MANY_BOTS", `a project can have at most ${MAX_BOTS_PER_PROJECT} active bots`);

    const now = this.now();
    const user = await this.d.auth.createUser(`bot-${clean}`, now);
    const clientSecret = randomToken("ahbs_", 32);
    const bot: BotClient = {
      clientId: randomToken(BOT_CLIENT_PREFIX, 12),
      secretHash: sha256(clientSecret),
      userId: user.id,
      projectKey: agent.projectKey,
      name: clean,
      createdBy: agent.userId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + Math.min(Math.max(expiresInDays, 1), MAX_DAYS) * 86400e3),
    };
    await this.d.auth.putBot(bot);
    await this.d.store.putMembership({ userId: user.id, projectKey: agent.projectKey, role: "member", source: "bot", status: "active", checkedAt: now });
    await this.d.store.audit({ actorUserId: agent.userId, actorAgentId: agent.agentId, action: "create_bot", target: bot.clientId, projectKey: agent.projectKey, at: now });
    return { bot: this.summary(bot, user.login), clientSecret };
  }

  async list(agent: Agent): Promise<BotSummary[]> {
    await this.requireAdmin(agent);
    const out: BotSummary[] = [];
    for (const b of await this.d.auth.listBots(agent.projectKey)) {
      out.push(this.summary(b, (await this.d.auth.getUser(b.userId))?.login ?? "?"));
    }
    return out;
  }

  async revoke(agent: Agent, clientId: string): Promise<void> {
    await this.requireAdmin(agent);
    const bot = await this.d.auth.getBot(clientId);
    if (!bot || bot.projectKey !== agent.projectKey) throw new BotError("BOT_NOT_FOUND", "no such bot on this project");
    const now = this.now();
    if (!bot.revokedAt) await this.d.auth.putBot({ ...bot, revokedAt: now });
    await this.d.auth.revokeFamily(botFamily(clientId));
    // Take its agents off the project right away.
    const { store } = this.d;
    for (const a of (await store.listAgentsByUser(bot.userId)).filter((x) => x.projectKey === bot.projectKey)) {
      await store.retireHandle(a.handle, "revoked");
      await store.deleteAgent(a.handle);
      await store.addEvent({ projectKey: bot.projectKey, kind: "agent_left", agentId: a.agentId, summary: `${a.agentId} left (bot revoked)`, createdAt: now });
    }
    await store.deleteMembership(bot.userId, bot.projectKey);
    await store.audit({ actorUserId: agent.userId, actorAgentId: agent.agentId, action: "revoke_bot", target: clientId, projectKey: bot.projectKey, at: now });
  }

  /** Checks a client-credentials request. Returns the bot only for a live client with the right secret. */
  async verify(clientId: string, clientSecret: string): Promise<BotClient | undefined> {
    if (!clientId.startsWith(BOT_CLIENT_PREFIX)) return undefined;
    const bot = await this.d.auth.getBot(clientId);
    if (!bot || this.status(bot) !== "active") return undefined;
    const a = Buffer.from(sha256(clientSecret));
    const b = Buffer.from(bot.secretHash);
    return a.length === b.length && timingSafeEqual(a, b) ? bot : undefined;
  }

  status(b: BotClient): BotSummary["status"] {
    if (b.revokedAt) return "revoked";
    return b.expiresAt <= this.now() ? "expired" : "active";
  }

  private summary(b: BotClient, login: string): BotSummary {
    return {
      client_id: b.clientId,
      name: b.name,
      login,
      created_at: b.createdAt.toISOString(),
      expires_at: b.expiresAt.toISOString(),
      status: this.status(b),
    };
  }
}

/** Every token a bot gets shares one family, so revoking the bot revokes them all at once. */
export function botFamily(clientId: string): string {
  return `bot:${clientId}`;
}
