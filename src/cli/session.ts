import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CredentialStore, Credentials } from "./credentials.js";
import { cacheDir } from "./paths.js";

export const CLI_CLIENT_ID = "agenthub-cli";

function sameHub(a: string | undefined, b: string): boolean {
  return a !== undefined && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}
const REFRESH_EARLY_MS = 60_000;
const LOCK_STALE_MS = 15_000;

export type Fetch = typeof fetch;

export interface SessionDeps {
  store: CredentialStore;
  fetch?: Fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export function credentialsFrom(hub: string, t: TokenResponse, now: number, login?: string): Credentials {
  return { hub, login, accessToken: t.access_token, accessExpiresAt: now + t.expires_in * 1000, refreshToken: t.refresh_token };
}

/**
 * Returns a usable hub access token, refreshing it when it's about to expire. Undefined when there's no sign-in, or the
 * hub no longer takes it; a hub that can't be reached or errs is an error, to try again later.
 *
 * Several hook processes can start at once. A lock file makes one of them refresh
 * while the others wait and then re-read the store; the hub's 30-second grace window
 * for rotated refresh tokens covers whatever slips through.
 */
export async function accessToken(hub: string, deps: SessionDeps, key = hub): Promise<string | undefined> {
  // A worker's hooks use the worker's own token, which its launcher set, for the hub it was started from and no other.
  const env = deps.env ?? process.env;
  if (env.AGENTHUB_WORKER_TOKEN && key === hub && sameHub(env.AGENTHUB_URL, hub)) return env.AGENTHUB_WORKER_TOKEN;
  // A worker never acts as its person: without its own token for this hub (a worker with no project has none, and a
  // setting may point AGENTHUB_URL elsewhere), it has no sign-in at all.
  if (env.AGENTHUB_WORKER) return undefined;
  const now = deps.now ?? Date.now;
  const fetchFn = deps.fetch ?? fetch;
  let cred = deps.store.get(key);
  if (!cred) return undefined;
  if (cred.accessExpiresAt - REFRESH_EARLY_MS > now()) return cred.accessToken;

  const lock = join(cacheDir(deps.env), `refresh-${Buffer.from(key).toString("base64url").slice(0, 40)}.lock`);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < 20 && !takeLock(lock, now()); i++) {
    await sleep(150);
    cred = deps.store.get(key);
    if (!cred) return undefined;
    if (cred.accessExpiresAt - REFRESH_EARLY_MS > now()) return cred.accessToken;
  }
  try {
    // Another process may have refreshed between our read and taking the lock.
    cred = deps.store.get(key);
    if (!cred) return undefined;
    if (cred.accessExpiresAt - REFRESH_EARLY_MS > now()) return cred.accessToken;
    const res = await fetchFn(`${hub}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: cred.refreshToken, client_id: CLI_CLIENT_ID }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 400 || res.status === 401) {
      // Revoked or expired: the user has to sign in again. Unless something else (a new sign-in) replaced it meanwhile.
      if (deps.store.get(key)?.refreshToken === cred.refreshToken) deps.store.delete(key);
      return undefined;
    }
    if (res.status >= 500 || res.status === 429) {
      // The hub is in trouble (restarting, say), which says nothing about the sign-in: an error, as when it can't be reached.
      await res.body?.cancel();
      throw new Error(`the hub answered HTTP ${res.status} to renewing the sign-in`);
    }
    if (!res.ok) return undefined;
    const next = credentialsFrom(key, (await res.json()) as TokenResponse, now(), cred.login);
    deps.store.set(next);
    return next.accessToken;
  } finally {
    rmSync(lock, { force: true });
  }
}

function takeLock(path: string, now: number): boolean {
  try {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "wx", 0o600));
    return true;
  } catch {
    try {
      if (now - statSync(path).mtimeMs > LOCK_STALE_MS) rmSync(path, { force: true });
    } catch {
      /* gone already */
    }
    return false;
  }
}
