import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { RUNNING_WORKER_STATES, type Audience, type MemoryStore, type User, type Worker } from "../projects/store.js";

/**
 * Resolves the hub user from a request. The real implementation validates the hub's own
 * OAuth 2.1 access tokens (audience-bound to the hub); it lands in the next change.
 */
export interface Authenticator {
  authenticate(req: IncomingMessage): Promise<User | null>;
  /**
   * After `authenticate` said no: whether the token is a real one that has simply run out, so the client can fetch a
   * fresh one, rather than revoked or unknown. Optional; without it every no is a loss of access.
   */
  expired?(req: IncomingMessage): Promise<boolean>;
}

interface DevUser {
  token: string;
  id: string;
  login: string;
  /** instance id -> code-host access token */
  linked?: Record<string, string>;
  /** The token is bound to another endpoint, as if issued for it: `orchestrator` or `launcher`. */
  audience?: Audience;
}

/**
 * DEVELOPMENT ONLY. Maps static bearer tokens to users and seeds their linked accounts,
 * from AGENTHUB_DEV_USERS (JSON array). Refuses to load unless AGENTHUB_DEV_MODE=1.
 */
export class DevTokenAuthenticator implements Authenticator {
  private readonly users = new Map<string, User>();
  /** Workers' own tokens, issued while the dev hub runs. */
  private readonly workerTokens = new Map<string, { userId: string; workerId: string }>();

  constructor(
    json: string,
    store: MemoryStore,
    env: NodeJS.ProcessEnv = process.env,
    /** Finds a worker, for workers' own tokens; the hub's store, which may not be `store`. */
    private readonly workers: (id: string) => Promise<Worker | undefined> = (id) => store.getWorker(id),
  ) {
    if (env.AGENTHUB_DEV_MODE !== "1") {
      throw new Error("DevTokenAuthenticator needs AGENTHUB_DEV_MODE=1; it must never run in production");
    }
    const list = JSON.parse(json) as DevUser[];
    for (const u of list) {
      // A dev launcher token's family is its token, so each one stands for its own machine credential.
      const extra = u.audience === "launcher" ? { audience: u.audience, familyId: `dev-${u.token}` } : u.audience ? { audience: u.audience } : {};
      this.users.set(u.token, { id: u.id, login: u.login, ...extra });
      for (const [instanceId, accessToken] of Object.entries(u.linked ?? {})) {
        store.addLinkedAccount({ userId: u.id, instanceId, providerUserId: u.login, accessToken });
      }
    }
  }

  /** Dev users' logins, for services that look people up by user ID. */
  loginOf(userId: string): string | undefined {
    for (const u of this.users.values()) if (u.id === userId) return u.login;
    return undefined;
  }

  /** A worker's own token, as the real hub issues them: it works on /mcp while the worker runs. */
  async issueWorkerToken(userId: string, workerId: string): Promise<{ token: string; expiresAt: Date }> {
    const token = `dev-worker-${randomBytes(12).toString("hex")}`;
    this.workerTokens.set(token, { userId, workerId });
    return { token, expiresAt: new Date(Date.now() + 7 * 24 * 3600e3) };
  }

  async authenticate(req: IncomingMessage): Promise<User | null> {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return null;
    const w = this.workerTokens.get(h.slice(7));
    if (w) {
      const worker = await this.workers(w.workerId);
      const login = this.loginOf(w.userId);
      if (!worker || !login || !RUNNING_WORKER_STATES.includes(worker.state)) return null;
      return { id: w.userId, login, worker: { workerId: worker.id, projectKey: worker.projectKey, agentName: worker.agentName } };
    }
    return this.users.get(h.slice(7)) ?? null;
  }
}
