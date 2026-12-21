import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { CredentialStore } from "./credentials.js";
import { cacheDir } from "./paths.js";
import { accessToken, type Fetch } from "./session.js";

/**
 * `agenthub keepalive`: ties an agent's presence to its harness session. `agenthub notify`
 * starts one in the background, detached, once the session's agent is on the hub. It finds
 * the harness process among the hook's parents and, for as long as that process runs, tells
 * the hub every minute that the session is alive (`POST /api/session`). That keeps the agent
 * online and its handle leased while its user is away, without making it active: the hub
 * shows it as idle until it does something again. When the harness exits, even without a
 * SessionEnd hook, the keepalive takes the agent offline (`POST /api/presence`) and stops.
 *
 * Only one runs per session: each claims `keepalive-<session key>.json` and stops when another
 * claims it or the file is gone, which is what the SessionEnd hook does. It also stops when the
 * hub no longer knows the agent (it left, or another session took its name), when it can't
 * find the harness process, and after MAX_KEEPALIVE_MS. Every failure ends quietly.
 */

export const BEAT_MS = 60_000;
/** How often it checks that the harness still runs. */
export const CHECK_MS = 5_000;
export const MAX_KEEPALIVE_MS = 24 * 3600e3;
/** Long enough for the shells between the harness and the hook to exit. */
const SETTLE_MS = 2_000;

export interface KeepaliveTarget {
  /** The session key, as `sessionKey` makes it. */
  key: string;
  hub: string;
  /** How the hub finds the agent: project, upstream and agent_name, as hooks send them. */
  who: Record<string, string>;
  /** The hook's parent processes, nearest first. The first one still running is the harness. */
  ancestors: number[];
}

export interface KeepaliveDeps {
  store: CredentialStore;
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Whether a process runs. Overridable for tests. */
  alive?: (pid: number) => boolean;
  pid?: number;
}

interface Claim {
  pid: number;
  id: string;
}

export function keepaliveFile(env: NodeJS.ProcessEnv, key: string): string {
  return join(cacheDir(env), `keepalive-${key}.json`);
}

function readClaim(file: string): Claim | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Claim;
  } catch {
    return undefined;
  }
}

function writeClaim(file: string, claim: Claim): void {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(claim));
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it runs, as another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether a keepalive already runs for this session. */
export function keepaliveRunning(env: NodeJS.ProcessEnv, key: string, alive: (pid: number) => boolean = processAlive): boolean {
  const claim = readClaim(keepaliveFile(env, key));
  return Boolean(claim && claim.pid > 0 && alive(claim.pid));
}

/** Ends this session's keepalive: the session is over. */
export function stopKeepalive(env: NodeJS.ProcessEnv, key: string): void {
  rmSync(keepaliveFile(env, key), { force: true });
}

/**
 * This process's parents, nearest first, a few levels up: a hook usually runs under a shell or
 * two that the harness started. Windows has no `ps`, so there it is only the direct parent.
 */
export function parentChain(depth = 4): number[] {
  const out = [process.ppid];
  if (process.platform === "win32") return out;
  while (out.length < depth) {
    try {
      const ppid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(out.at(-1))], { stdio: ["ignore", "pipe", "ignore"], timeout: 1000 }).toString().trim());
      if (!(ppid > 1)) break;
      out.push(ppid);
    } catch {
      break;
    }
  }
  return out;
}

const SHELL = /^-?(?:sh|bash|dash|ash|zsh|ksh|fish|busybox)$/;

/**
 * The harness that started this process and the shells it did so through, nearest first: once one of them is gone,
 * nobody reads what this process prints. Empty when it was started detached. On Windows it's only the direct parent.
 */
export function harnessParents(depth = 5): number[] {
  const out: number[] = [];
  let pid = process.ppid;
  while (pid > 1 && out.length < depth) {
    out.push(pid);
    if (process.platform === "win32") break;
    try {
      const line = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"], timeout: 1000 }).toString().trim();
      const [, ppid, name] = /^(\d+)\s+(.*)$/.exec(line) ?? [];
      if (!name || !SHELL.test(basename(name))) break;
      pid = Number(ppid);
    } catch {
      break;
    }
  }
  return out;
}

/** Starts a keepalive for this session unless one runs. Detached, so the hook can return. */
export function startKeepalive(target: KeepaliveTarget, env: NodeJS.ProcessEnv = process.env): void {
  if (env.AGENTHUB_KEEPALIVE === "0" || keepaliveRunning(env, target.key)) return;
  // A single-file build runs as itself; `node agenthub.js` needs the script too.
  const script = process.argv[1];
  const args = script && /\.[cm]?[jt]s$/.test(script) ? [script, "keepalive"] : ["keepalive"];
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...env, AGENTHUB_KEEPALIVE_TARGET: JSON.stringify(target) },
    });
    child.on("error", () => {});
    // Claims the session at once, so the next hook doesn't start a second one.
    if (child.pid) writeClaim(keepaliveFile(env, target.key), { pid: child.pid, id: "" });
    child.unref();
  } catch {
    /* stay quiet */
  }
}

/** The keepalive loop. Returns when the session ends or the keepalive should stop. Never throws. */
export async function keepalive(target: KeepaliveTarget, deps: KeepaliveDeps): Promise<void> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const alive = deps.alive ?? processAlive;
  const fetchFn = deps.fetch ?? fetch;
  const file = keepaliveFile(env, target.key);
  const mine: Claim = { pid: deps.pid ?? process.pid, id: randomBytes(8).toString("hex") };
  const ours = () => readClaim(file)?.id === mine.id;
  const release = () => {
    if (ours()) rmSync(file, { force: true });
  };

  try {
    writeClaim(file, mine);
    await sleep(SETTLE_MS);
    const harness = target.ancestors.find((p) => p > 1 && alive(p));
    if (!harness) return release();

    const post = async (path: string, body: Record<string, unknown>): Promise<number> => {
      const token = await accessToken(target.hub, { store: deps.store, fetch: fetchFn, env, now });
      if (!token) return 0;
      const res = await fetchFn(`${target.hub}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...target.who, ...body }),
        signal: AbortSignal.timeout(5000),
      });
      return res.status;
    };

    const started = now();
    let lastBeat = -Infinity;
    while (now() - started < MAX_KEEPALIVE_MS) {
      if (!ours()) return;
      if (!alive(harness)) {
        // The harness exited: the session is over, whether or not a SessionEnd hook ran.
        release();
        await post("/api/presence", { status: "offline" }).catch(() => 0);
        return;
      }
      if (now() - lastBeat >= BEAT_MS) {
        lastBeat = now();
        const status = await post("/api/session", {}).catch(() => 0);
        // The agent left or another session took its name (or the hub predates keepalives).
        if ([403, 404, 409, 410].includes(status)) return release();
      }
      await sleep(CHECK_MS);
    }
    release();
  } catch {
    release();
  }
}
