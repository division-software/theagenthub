import type { IncomingMessage } from "node:http";
import { RUNNING_WORKER_STATES, WORKER_CLIENT_PREFIX, type Audience, type User, type Worker } from "../projects/store.js";
import type { Authenticator } from "../server/auth.js";
import { BOT_CLIENT_PREFIX } from "./bots.js";
import { sha256 } from "./crypto.js";
import type { AuthStore } from "./store.js";

/**
 * Validates hub access tokens: known, unexpired, and issued for this hub's MCP resource or one of the other
 * resources it was given (the orchestrator endpoint, the launcher API). A token for another resource comes back with
 * its `audience`; the app decides where each kind may be used.
 */
export class HubTokenAuthenticator implements Authenticator {
  constructor(
    private readonly store: AuthStore,
    private readonly resource: string,
    private readonly now: () => Date = () => new Date(),
    private readonly others: Partial<Record<Audience, string>> = {},
    /** Finds a worker, so a worker's own token works only while it runs. Without it, worker tokens don't work. */
    private readonly workers?: (id: string) => Promise<Worker | undefined>,
  ) {}

  async expired(req: IncomingMessage): Promise<boolean> {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return false;
    const token = await this.store.getAccessToken(sha256(h.slice(7).trim()));
    return Boolean(token && token.expiresAt <= this.now());
  }

  async authenticate(req: IncomingMessage): Promise<User | null> {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return null;
    const token = await this.store.getAccessToken(sha256(h.slice(7).trim()));
    if (!token || token.expiresAt <= this.now()) return null;
    const audience = (Object.keys(this.others) as Audience[]).find((a) => this.others[a] === token.resource);
    if (token.resource !== this.resource && !audience) return null;
    const user = await this.store.getUser(token.userId);
    if (!user) return null;
    if (token.clientId.startsWith(BOT_CLIENT_PREFIX)) {
      // Re-checked on every call, so revoking or expiring a bot takes effect at once.
      const bot = await this.store.getBot(token.clientId);
      if (!bot || bot.revokedAt || bot.expiresAt <= this.now()) return null;
      return { id: user.id, login: user.login, bot: { clientId: bot.clientId, projectKey: bot.projectKey } };
    }
    if (token.clientId.startsWith(WORKER_CLIENT_PREFIX)) {
      // Re-checked on every call, so stopping the worker stops its token at once.
      const w = !audience && this.workers ? await this.workers(token.clientId.slice(WORKER_CLIENT_PREFIX.length)) : undefined;
      if (!w || w.userId !== user.id || !RUNNING_WORKER_STATES.includes(w.state)) return null;
      return { id: user.id, login: user.login, worker: { workerId: w.id, projectKey: w.projectKey, agentName: w.agentName } };
    }
    if (audience === "launcher") return { id: user.id, login: user.login, audience, familyId: token.familyId };
    return audience ? { id: user.id, login: user.login, audience } : { id: user.id, login: user.login };
  }
}
