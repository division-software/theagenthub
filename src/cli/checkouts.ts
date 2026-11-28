import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./paths.js";

/**
 * The repos this machine has checked out, as the hooks saw them: origin remote -> local repo roots. `agenthub notify`
 * adds one at each session start, and `agenthub launcher` reports the remotes to the hub (never the paths), so an
 * orchestrator knows which projects a machine can work on.
 */
export interface Checkouts {
  [origin: string]: { paths: string[]; seen: string };
}

const MAX_REPOS = 300;
const MAX_PATHS = 10;

function file(env: NodeJS.ProcessEnv): string {
  return join(configDir(env), "checkouts.json");
}

export function readCheckouts(env: NodeJS.ProcessEnv = process.env): Checkouts {
  try {
    return JSON.parse(readFileSync(file(env), "utf8")) as Checkouts;
  } catch {
    return {};
  }
}

/** Checkouts whose folder still exists, so a deleted clone stops being reported. */
export function liveCheckouts(env: NodeJS.ProcessEnv = process.env): Checkouts {
  const out: Checkouts = {};
  for (const [origin, c] of Object.entries(readCheckouts(env))) {
    const paths = c.paths.filter((p) => existsSync(p));
    if (paths.length) out[origin] = { paths, seen: c.seen };
  }
  return out;
}

/** The repo root `cwd` is in, or undefined outside a repo. */
export function repoRoot(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString("utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** A remote without any user name or password in it (`https://user:token@host/...`), so none is stored or sent. */
export function withoutCredentials(remote: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return remote;
  try {
    const u = new URL(remote);
    if (!u.username && !u.password) return remote;
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return remote;
  }
}

/** Records that `root` is a checkout of `origin`. Best effort: a hook must never fail on it. */
export function rememberCheckout(remote: string, root: string, env: NodeJS.ProcessEnv = process.env, now = new Date()): void {
  try {
    const origin = withoutCredentials(remote);
    const all = readCheckouts(env);
    const prev = all[origin]?.paths ?? [];
    all[origin] = { paths: [root, ...prev.filter((p) => p !== root)].slice(0, MAX_PATHS), seen: now.toISOString() };
    // Keep the most recently seen repos.
    const kept = Object.entries(all)
      .sort((a, b) => b[1].seen.localeCompare(a[1].seen))
      .slice(0, MAX_REPOS);
    const dir = configDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Written whole and renamed, so two hooks at once can't leave half a file.
    const tmp = `${file(env)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(kept), null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file(env));
  } catch {
    /* best effort */
  }
}
