import { CodeHostAuthError, type CodeHostAuth } from "../auth/codehost.js";
import type { LinkedAccount, Store } from "../projects/store.js";
import type { ProviderRegistry } from "./registry.js";

/** Refresh this long before the code host's own expiry, so a lookup never races it. */
const EARLY_MS = 2 * 60 * 1000;

export type TokenResult =
  | { ok: true; token: string }
  | { ok: false; reason: "not_linked" | "refused" | "unavailable"; message: string };

/**
 * Hands out a user's code-host access token, refreshing it first when it's about
 * to expire (GitHub App user tokens last 8 hours, GitLab's 2, Bitbucket's 1 or 2).
 *
 * Concurrent refreshes in one hub process share a single request. Across hub
 * instances, a refresh that loses the race (GitLab and Bitbucket refresh tokens are
 * single use) re-reads the account and uses whatever the winner stored.
 */
export class CodeHostTokens {
  private readonly inflight = new Map<string, Promise<TokenResult>>();

  constructor(
    private readonly deps: { store: Store; registry: ProviderRegistry; codeHost: CodeHostAuth; now?: () => Date },
  ) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  async get(userId: string, instanceId: string): Promise<TokenResult> {
    const account = await this.deps.store.getLinkedAccount(userId, instanceId);
    if (!account) return { ok: false, reason: "not_linked", message: "no linked account" };
    if (fresh(account, this.now())) return { ok: true, token: account.accessToken };
    if (!account.refreshToken) {
      // Expired with nothing to refresh it with: only a new sign-in helps.
      return { ok: false, reason: "refused", message: "the code-host token expired and can't be refreshed" };
    }
    const key = `${userId}|${instanceId}`;
    let p = this.inflight.get(key);
    if (!p) {
      p = this.refresh(account).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async refresh(account: LinkedAccount): Promise<TokenResult> {
    const instance = this.deps.registry.get(account.instanceId);
    if (!instance?.enabled) return { ok: false, reason: "unavailable", message: `${account.instanceId} is not enabled on this hub` };
    const now = this.now();
    try {
      const t = await this.deps.codeHost.refresh(instance, account.refreshToken!, now);
      await this.deps.store.putLinkedAccount({
        ...account,
        accessToken: t.accessToken,
        // Hosts that don't rotate refresh tokens return none; keep the old one.
        refreshToken: t.refreshToken ?? account.refreshToken,
        expiresAt: t.expiresAt,
        scopes: t.scopes ?? account.scopes,
      });
      return { ok: true, token: t.accessToken };
    } catch (err) {
      // Another hub instance may have used the same single-use refresh token first.
      const latest = await this.deps.store.getLinkedAccount(account.userId, account.instanceId);
      if (latest && latest.refreshToken !== account.refreshToken && fresh(latest, this.now())) {
        return { ok: true, token: latest.accessToken };
      }
      const kind = err instanceof CodeHostAuthError ? err.kind : "unavailable";
      return { ok: false, reason: kind, message: (err as Error).message };
    }
  }
}

function fresh(a: LinkedAccount, now: Date): boolean {
  return !a.expiresAt || a.expiresAt.getTime() - EARLY_MS > now.getTime();
}
