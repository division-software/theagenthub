import type { CredentialStore } from "./credentials.js";
import { formatInbox, gitRemotes, type InboxResponse } from "./notify.js";
import { accessToken, type Fetch } from "./session.js";
import { hubUrl } from "./settings.js";

/**
 * `agenthub watch`: prints this repo's agent's new hub messages as they arrive, from
 * `GET /api/stream`. For a terminal next to an agent, or a plugin that reads JSON lines.
 * It reconnects by itself, and stops when the agent is replaced or loses access.
 */

export interface WatchOptions {
  json: boolean;
  agentName?: string | undefined;
  signal?: AbortSignal;
}

export interface WatchDeps {
  store: CredentialStore;
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  cwd?: string;
  remotes?: (cwd: string) => { origin?: string | undefined; upstream?: string | undefined };
  write: (line: string) => void;
  /** Overridable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const MAX_BACKOFF_MS = 30_000;

/** Returns the exit code. */
export async function watch(opts: WatchOptions, deps: WatchDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const hub = hubUrl(env);
  if (!hub) {
    deps.write("No hub configured. Run agenthub login --hub <url>.");
    return 1;
  }
  const { origin, upstream } = (deps.remotes ?? gitRemotes)(deps.cwd ?? process.cwd());
  if (!origin) {
    deps.write("Not in a git repo with an origin remote.");
    return 1;
  }
  const agentName = opts.agentName ?? env.AGENTHUB_AGENT_NAME;
  // A terminal beside the agent shows messages. Directives are for the session itself, so watch doesn't ask for them.
  const query = new URLSearchParams({ project: origin, ...(upstream ? { upstream } : {}), ...(agentName ? { agent_name: agentName } : {}) });

  let backoff = 1000;
  let saidWaiting = false;
  let waitingApproval = false;
  while (!opts.signal?.aborted) {
    const token = await accessToken(hub, { store: deps.store, fetch: fetchFn, env });
    if (!token) {
      deps.write("Not signed in. Run agenthub login.");
      return 1;
    }
    let res: Response;
    try {
      res = await fetchFn(`${hub}/api/stream?${query}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch {
      if (opts.signal?.aborted) break;
      await sleep(backoff, opts.signal);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      continue;
    }
    if (res.status === 404) {
      // Not joined yet: wait for the agent to call join_project, or for an admin's approval.
      const { membership } = (await res.json().catch(() => ({}))) as { membership?: string };
      if (membership === "pending") {
        if (!waitingApproval) deps.write(opts.json ? JSON.stringify({ membership: "pending" }) : "Your request to join is waiting for a project admin's approval.");
        waitingApproval = true;
      } else {
        if (waitingApproval) {
          if (membership === "active") deps.write(opts.json ? JSON.stringify({ membership: "approved" }) : "A project admin approved you: ask your agent to call join_project.");
          else deps.write(opts.json ? JSON.stringify({ membership: "declined" }) : "A project admin turned down your request to join.");
          waitingApproval = false;
          saidWaiting = true;
        }
        if (!saidWaiting) deps.write("No agent of yours has joined this project yet; waiting.");
        saidWaiting = true;
      }
      await sleep(backoff, opts.signal);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      continue;
    }
    if (res.status === 403 || res.status === 409 || res.status === 410) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      deps.write(body.message ?? `The hub refused the stream (${res.status}).`);
      return 1;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      await sleep(backoff, opts.signal);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      continue;
    }
    backoff = 1000;
    saidWaiting = false;

    let stop: number | undefined;
    try {
      for await (const ev of readEvents(res.body)) {
        if (ev.event === "inbox") {
          const data = JSON.parse(ev.data) as InboxResponse;
          if (opts.json) deps.write(JSON.stringify(data));
          else {
            const text = formatInbox(data);
            if (text) deps.write(text);
          }
        } else if (ev.event === "end") {
          const { reason } = JSON.parse(ev.data) as { reason: string };
          if (reason === "replaced") {
            deps.write("Another session joined with this agent name; stopping.");
            stop = 1;
          } else if (reason === "revoked") {
            deps.write("This agent lost access to the project; stopping.");
            stop = 1;
          } else if (reason === "left") {
            if (opts.json) deps.write(JSON.stringify({ left: true }));
            else deps.write("The agent left the project; waiting for it to join again.");
          }
          // unauthorized, reconnect, shutdown: reconnect at once (with a fresh token).
        }
      }
    } catch {
      /* dropped connection: reconnect */
    }
    if (stop !== undefined) return stop;
  }
  return 0;
}

/** Minimal server-sent events reader: `event:` and `data:` lines, blank line ends an event. */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}
