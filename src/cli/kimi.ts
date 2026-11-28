import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "./session.js";

/**
 * Waking an idle Kimi Code session. Kimi's hooks can't start a turn, but its local server
 * (`kimi web`) takes a prompt for a session over HTTP: `POST /api/v1/sessions/{id}/prompts`.
 * So the Stop hook starts a detached `agenthub wait --deliver kimi`, and when a hub message
 * should wake the session, that sends the summaries to the server as a prompt.
 *
 * Only sessions the server runs are woken: the hook's `client_type` is `kimi_code_cli` in the
 * terminal, where a prompt from another process could write into a session the TUI has open.
 * The server's address comes from its instance files, else its default port, and its token
 * from `~/.kimi-code/server.token`. Every failure is quiet.
 */

export const KIMI_DEFAULT_PORT = 58627;
const TUI_CLIENT = "kimi_code_cli";

export function kimiHome(env: NodeJS.ProcessEnv, home = homedir()): string {
  return env.KIMI_CODE_HOME || join(home, ".kimi-code");
}

/** Whether a Stop hook's session is one that `kimi web` can be asked to wake. */
export function kimiWakeable(payload: Record<string, unknown> | undefined): boolean {
  const client = payload?.client_type;
  return typeof payload?.session_id === "string" && typeof client === "string" && client !== TUI_CLIENT;
}

/** The base URLs of running `kimi web` servers: from their instance files, then the default port. */
export function kimiServers(env: NodeJS.ProcessEnv, home = homedir()): string[] {
  const dir = join(kimiHome(env, home), "server", "instances");
  const urls: string[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    /* none registered */
  }
  for (const f of files) {
    try {
      const entry = JSON.parse(readFileSync(join(dir, f), "utf8")) as { url?: unknown; port?: unknown; host?: unknown };
      if (typeof entry.url === "string" && /^https?:\/\//.test(entry.url)) urls.push(entry.url.replace(/\/+$/, ""));
      else if (typeof entry.port === "number") {
        const host = typeof entry.host === "string" && entry.host && entry.host !== "0.0.0.0" ? entry.host : "127.0.0.1";
        urls.push(`http://${host}:${entry.port}`);
      }
    } catch {
      /* not JSON, or not ours to read */
    }
  }
  urls.push(`http://127.0.0.1:${KIMI_DEFAULT_PORT}`);
  return [...new Set(urls)];
}

/** Sends `text` to the session as a prompt on the first server that knows it. True if one took it. */
export async function deliverToKimi(sessionId: string, text: string, deps: { env?: NodeJS.ProcessEnv; home?: string; fetch?: Fetch } = {}): Promise<boolean> {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetch ?? fetch;
  let token = "";
  try {
    token = readFileSync(join(kimiHome(env, deps.home), "server.token"), "utf8").trim();
  } catch {
    /* a server started with --dangerous-bypass-auth needs none */
  }
  for (const base of kimiServers(env, deps.home)) {
    try {
      const res = await fetchFn(`${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ content: [{ type: "text", text }] }),
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return true;
    } catch {
      /* not running there */
    }
  }
  return false;
}

/**
 * Starts `agenthub wait --deliver kimi` in the background, detached so the hook can return.
 * The hook's payload goes in an environment variable, since nothing writes its stdin.
 */
export function startKimiWaiter(payload: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): void {
  // A single-file build runs as itself; `node agenthub.js` needs the script too.
  const script = process.argv[1];
  const args = script && /\.[cm]?[jt]s$/.test(script) ? [script, "wait", "--deliver", "kimi"] : ["wait", "--deliver", "kimi"];
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...env, AGENTHUB_WAIT_PAYLOAD: JSON.stringify(payload) },
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* stay quiet */
  }
}
