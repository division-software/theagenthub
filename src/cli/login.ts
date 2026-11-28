import { spawn } from "node:child_process";
import type { CredentialStore } from "./credentials.js";
import { CLI_CLIENT_ID, credentialsFrom, type Fetch, type TokenResponse } from "./session.js";

export interface LoginDeps {
  store: CredentialStore;
  fetch?: Fetch;
  print?: (line: string) => void;
  openBrowser?: (url: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface LoginOptions {
  /** The token's resource, when it isn't the hub's /mcp: `agenthub launcher` asks for `<hub>/api/launcher`. */
  resource?: string;
  /** Where the credentials are kept, when it isn't under the hub's URL (see `launcherKey`). */
  key?: string;
}

/** OAuth device flow (RFC 8628) against the hub, with the built-in CLI client. */
export async function login(hub: string, deps: LoginDeps, opts: LoginOptions = {}): Promise<void> {
  const fetchFn = deps.fetch ?? fetch;
  const print = deps.print ?? ((l: string) => console.log(l));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const start = await fetchFn(`${hub}/oauth/device_authorization`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLI_CLIENT_ID, ...(opts.resource ? { resource: opts.resource } : {}) }),
  });
  if (!start.ok) throw new Error(`the hub refused to start sign-in (HTTP ${start.status}); is ${hub} an Agent Hub?`);
  const d = (await start.json()) as DeviceStart;

  print(`Open ${d.verification_uri} and enter the code ${d.user_code}`);
  (deps.openBrowser ?? openBrowser)(d.verification_uri_complete ?? d.verification_uri);

  let interval = Math.max(d.interval, 1) * 1000;
  const deadline = now() + d.expires_in * 1000;
  while (now() < deadline) {
    await sleep(interval);
    const res = await fetchFn(`${hub}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: CLI_CLIENT_ID }),
    });
    if (res.ok) {
      deps.store.set(credentialsFrom(opts.key ?? hub, (await res.json()) as TokenResponse, now()));
      print(`Signed in to ${hub}. Credentials are in the ${deps.store.kind === "file" ? "credentials file" : "OS keychain"}.`);
      return;
    }
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    if (err === "authorization_pending") continue;
    if (err === "slow_down") {
      interval += 5000;
      continue;
    }
    throw new Error(err === "access_denied" ? "sign-in was denied" : err === "expired_token" ? "the code expired; run agenthub login again" : `sign-in failed: ${err ?? res.status}`);
  }
  throw new Error("the code expired; run agenthub login again");
}

/**
 * The command that opens `url`, or undefined when the URL isn't safe to hand over. The URL comes
 * from the hub, so it must be plain http(s) with no whitespace, control characters or quotes.
 * Windows goes through rundll32, never cmd, so `&` and `%` in it can't run anything.
 */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] | undefined {
  if (/[\s\x00-\x1f\x7f"]/.test(url)) return undefined;
  let href: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    // What was checked is what gets opened: the parsed form, not the raw string.
    href = u.href;
  } catch {
    return undefined;
  }
  if (platform === "darwin") return ["open", [href]];
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", href]];
  return ["xdg-open", [href]];
}

export function openBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.AGENTHUB_NO_BROWSER) return;
  const c = browserCommand(url, platform);
  if (!c) return;
  try {
    spawnFn(c[0], c[1], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    /* the printed URL is enough */
  }
}
