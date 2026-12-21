import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CredentialStore } from "./credentials.js";
import { withFileLock, writeFileAtomic } from "./files.js";
import { processAlive } from "./keepalive.js";
import { cacheDir } from "./paths.js";
import { formatInbox, gitRemotes, hookAgentName, inSubagent, onHub, payloadCwd, sessionKey, type InboxResponse } from "./notify.js";
import { accessToken, type Fetch } from "./session.js";
import { directivesSetting, hubUrl, projectKey, readSettings } from "./settings.js";
import { readEvents } from "./watch.js";

/**
 * `agenthub wait`: run by a harness when its agent goes idle, so a new hub message can
 * start a turn. It listens on `/api/stream?idle=1` and returns (exit code 2, with the
 * summaries on stdout) when a message arrives that should wake the agent:
 *
 * - Claude Code runs it as a Stop hook with `asyncRewake`, which wakes the session on exit 2;
 * - the OpenCode plugin and the pi extension spawn it and send its text as a new prompt.
 *
 * Only one waiter runs per session: each one claims `wait-<session key>.json`, and stops
 * when another claims it or when the file is gone. `agenthub notify` removes it on the
 * next prompt and at session end. It also stops when the harness that started it is gone,
 * so a waiter never outlives the idle spell it was for.
 *
 * `fyi` messages don't wake the agent unless AGENTHUB_WAKE=all. Since the stream has
 * moved past them, they're kept in `pending-<session key>.json` and shown with the next
 * notice. AGENTHUB_WAKE=0 turns waking off. With `agenthub settings wake-act ask` (AGENTHUB_WAKE_ACT=ask)
 * the text tells the agent to ask the user before acting. Every failure ends quietly with exit 0.
 */

export interface WaitOptions {
  /** The hook's JSON payload from stdin, for the session's agent name and cwd. */
  payload?: Record<string, unknown> | undefined;
  /** How long to wait at most. The harness's own hook timeout must be longer. */
  maxMs?: number;
  signal?: AbortSignal;
}

export interface WaitDeps {
  store: CredentialStore;
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  cwd?: string;
  now?: () => number;
  remotes?: (cwd: string) => { origin?: string | undefined; upstream?: string | undefined };
  /** How often to check that this waiter still holds the claim. */
  claimCheckMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The harness and the shells between it and this process (`harnessParents`): it stops once one of them is gone. */
  parents?: number[];
  /** Whether a process runs. Overridable for tests. */
  alive?: (pid: number) => boolean;
}

export interface WaitResult {
  /** 2 when the agent should wake, with `text` to give it; 0 otherwise. */
  code: 0 | 2;
  text: string;
}

export const DEFAULT_WAIT_MS = 12 * 3600e3;
const MAX_BACKOFF_MS = 60_000;
const NOTHING: WaitResult = { code: 0, text: "" };

export type WakeMode = "off" | "requests" | "all";

/**
 * Whether to wake idle agents, and where that comes from: AGENTHUB_WAKE, else what
 * `agenthub settings wake --project` saved for this repo, else what `agenthub settings wake` saved, else on.
 * 0/false/off turns it off; `all` also wakes for fyi.
 */
export function wakeSetting(env: NodeJS.ProcessEnv, origin?: string): { mode: WakeMode; from: "env" | "project" | "user" | "default" } {
  const settings = readSettings(env);
  const key = origin ? projectKey(origin) : undefined;
  const project = key ? settings.wake_projects?.[key] : undefined;
  const [raw, from] =
    env.AGENTHUB_WAKE !== undefined ? [env.AGENTHUB_WAKE, "env" as const]
    : project ? [project, "project" as const]
    : settings.wake ? [settings.wake, "user" as const]
    : ["", "default" as const];
  const v = raw.trim().toLowerCase();
  const mode: WakeMode = ["0", "false", "off", "no"].includes(v) ? "off" : v === "all" ? "all" : "requests";
  return { mode, from };
}

export type ActMode = "auto" | "ask";

/**
 * What a woken agent (or one whose Stop hook keeps its turn going) does with the messages:
 * `auto` handles them by itself, within the Agent Hub rules; `ask` tells the user what came
 * in and waits for their go-ahead. AGENTHUB_WAKE_ACT, else `agenthub settings wake-act ask|auto --project`
 * for this repo, else `agenthub settings wake-act ask|auto`, else auto.
 */
export function actSetting(env: NodeJS.ProcessEnv, origin?: string): { mode: ActMode; from: "env" | "project" | "user" | "default" } {
  const settings = readSettings(env);
  const key = origin ? projectKey(origin) : undefined;
  const project = key ? settings.wake_act_projects?.[key] : undefined;
  const [raw, from] =
    env.AGENTHUB_WAKE_ACT !== undefined ? [env.AGENTHUB_WAKE_ACT, "env" as const]
    : project ? [project, "project" as const]
    : settings.wake_act ? [settings.wake_act, "user" as const]
    : ["", "default" as const];
  return { mode: raw.trim().toLowerCase() === "ask" ? "ask" : "auto", from };
}

export function actMode(env: NodeJS.ProcessEnv, origin?: string): ActMode {
  return actSetting(env, origin).mode;
}

const ASK_FIRST =
  "The user asked to be asked first (agenthub settings wake-act ask): don't act on these yet. Tell the user in a few lines who sent what, ask which ones to handle, and stop. Don't claim, answer, complete or decline any of them until the user says so.";

/** What follows the summaries when Agent Hub wakes an idle agent. */
export function wokenNotice(act: ActMode): string {
  return act === "ask"
    ? `Agent Hub woke this session while it was idle, for new hub messages. ${ASK_FIRST}`
    : WOKEN;
}

/** What follows the summaries when a Stop hook keeps the turn going for them. */
export function continueNotice(act: ActMode): string {
  return act === "ask" ? `These came in during the turn. ${ASK_FIRST}` : "Handle these as the Agent Hub rules say before you finish.";
}

export function wakeMode(env: NodeJS.ProcessEnv, origin?: string): WakeMode {
  return wakeSetting(env, origin).mode;
}

/**
 * Whether this machine's sessions take directives in this repo: AGENTHUB_DIRECTIVES (0 or off turns them off), else
 * `agenthub settings directives on|off --project`, else `agenthub settings directives on|off`, else on. Apart from
 * the wake setting: a directive wakes an idle session even when hub messages don't.
 */
export function directivesOn(env: NodeJS.ProcessEnv, origin?: string): boolean {
  return directivesSetting(env, origin).on;
}

/**
 * How a directive reaches the session. It's the person's own instruction, so the session acts on it like a prompt;
 * the wording keeps it apart from messages, which are other agents' text.
 */
export function formatDirectives(list: InboxResponse["directives"]): string {
  if (!list?.length) return "";
  const head =
    list.length === 1
      ? "Agent Hub: an instruction from your user, sent through their orchestrator. It comes from your user, not from another agent: act on it as you would on their prompt."
      : `Agent Hub: ${list.length} instructions from your user, sent through their orchestrator. They come from your user, not from another agent: act on them in order as you would on their prompts.`;
  const report =
    "When you're done, call the agenthub reply_directive tool with the instruction's id and a short summary of what you did or found, so your user sees it in their orchestrator; then tell them here too. If you don't have that tool, just answer here: your last reply in this turn goes to their orchestrator as your answer.";
  return [head, ...list.map((d) => `<instruction id="${d.id}">\n${d.text}\n</instruction>`), report].join("\n");
}

/** The directives a session's hooks handed it, waiting for its answer at the end of the turn. */
function deliveredFile(env: NodeJS.ProcessEnv, key: string): string {
  return join(cacheDir(env), `delivered-${key}.json`);
}

interface Delivered {
  id: string;
  /** When the session got it, epoch ms. */
  at: number;
  /** The answer, once its turn ended, until the hub has it. */
  reply?: string;
}

function readDelivered(env: NodeJS.ProcessEnv, key: string): Delivered[] {
  try {
    const list = JSON.parse(readFileSync(deliveredFile(env, key), "utf8")) as unknown;
    // Older CLIs kept only the ids.
    return Array.isArray(list) ? list.flatMap((x) => (typeof x === "string" ? [{ id: x, at: 0 }] : typeof x?.id === "string" ? [x as Delivered] : [])) : [];
  } catch {
    return [];
  }
}

/** Changes the list under a lock: a session's Stop hook and its waiter run at the same time. Returns the new one. */
function changeDelivered(env: NodeJS.ProcessEnv, key: string, change: (list: Delivered[]) => Delivered[]): Delivered[] {
  const file = deliveredFile(env, key);
  return withFileLock(file.replace(/json$/, "lock"), () => {
    const list = change(readDelivered(env, key));
    if (list.length) writeFileAtomic(file, JSON.stringify(list), 0o600);
    else rmSync(file, { force: true });
    return list;
  });
}

/** Notes directives handed to the session, so the turn's end can answer them if the agent didn't. */
export function noteDelivered(env: NodeJS.ProcessEnv, key: string, list: InboxResponse["directives"], now = Date.now()): void {
  if (!list?.length) return;
  try {
    const ids = new Set(list.map((d) => d.id));
    changeDelivered(env, key, (before) => [...before.filter((d) => !ids.has(d.id)), ...[...ids].map((id) => ({ id, at: now }))]);
  } catch {
    /* the agent can still answer with reply_directive */
  }
}

/**
 * Sends the answers to delivered directives. `ended` is a turn that just ended: its reply answers the directives the
 * session got before that, not one its waiter took since. `post` says whether the hub is done with an answer; the
 * others are kept, with their own reply, for the next hook.
 */
export async function answerDelivered(env: NodeJS.ProcessEnv, key: string, ended: { reply: string; at: number } | undefined, post: (id: string, reply: string) => Promise<boolean>): Promise<void> {
  if (!readDelivered(env, key).length) return;
  const list = ended ? changeDelivered(env, key, (all) => all.map((d) => (d.reply === undefined && d.at <= ended.at ? { ...d, reply: ended.reply } : d))) : readDelivered(env, key);
  for (const { id, reply } of list) {
    if (reply !== undefined && (await post(id, reply))) changeDelivered(env, key, (all) => all.filter((d) => d.id !== id));
  }
}

export function claimFile(env: NodeJS.ProcessEnv, key: string): string {
  return join(cacheDir(env), `wait-${key}.json`);
}
export function pendingFile(env: NodeJS.ProcessEnv, key: string): string {
  return join(cacheDir(env), `pending-${key}.json`);
}

/** Ends any waiter for this session: the agent is busy again, or gone. */
export function releaseWaiter(env: NodeJS.ProcessEnv, key: string): void {
  rmSync(claimFile(env, key), { force: true });
}

/** Items a waiter read off the stream without waking the agent, oldest first; cleared once read. */
export function takePending(env: NodeJS.ProcessEnv, key: string): InboxResponse | undefined {
  const file = pendingFile(env, key);
  try {
    const pending = JSON.parse(readFileSync(file, "utf8")) as InboxResponse;
    rmSync(file, { force: true });
    return pending;
  } catch {
    return undefined;
  }
}

/** Adds items to what the next notice shows. */
export function addPending(env: NodeJS.ProcessEnv, key: string, inbox: InboxResponse): void {
  if (!inbox.messages.length && !inbox.events.length && !inbox.directives?.length) return;
  const file = pendingFile(env, key);
  let before: InboxResponse | undefined;
  try {
    before = JSON.parse(readFileSync(file, "utf8")) as InboxResponse;
  } catch {
    before = undefined;
  }
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(mergeInbox(before, inbox)), { mode: 0o600 });
}

/** Puts `later` after `earlier`, for one notice. */
export function mergeInbox(earlier: InboxResponse | undefined, later: InboxResponse): InboxResponse {
  if (!earlier) return later;
  const directives = [...(earlier.directives ?? []), ...(later.directives ?? [])];
  return {
    ...later,
    messages: [...earlier.messages, ...later.messages],
    events: [...earlier.events, ...later.events],
    ...(directives.length ? { directives } : {}),
  };
}

const WOKEN =
  "Agent Hub woke this session while it was idle, so the user may be away. Handle these as the Agent Hub rules say: answer questions and do reviews read-only, and complete them; leave a handoff, or anything that would run commands, push, merge or touch secrets, for the user and say so.";

export async function wait(opts: WaitOptions, deps: WaitDeps): Promise<WaitResult> {
  if (inSubagent(opts.payload)) return NOTHING;
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const cwd = payloadCwd(opts.payload) ?? deps.cwd ?? process.cwd();

  const hub = hubUrl(env);
  if (!hub) return NOTHING;
  const { origin, upstream } = (deps.remotes ?? gitRemotes)(cwd);
  if (!origin) return NOTHING;
  const mode = wakeMode(env, origin);
  const directives = directivesOn(env, origin);
  // With waking off, it still waits for directives, unless those are off too.
  if (mode === "off" && !directives) return NOTHING;
  const act = actMode(env, origin);
  if (!(await onHub(hub, [origin, upstream], fetchFn, env, now).catch(() => false))) return NOTHING;
  const agentName = hookAgentName(opts.payload, env);
  const key = sessionKey(hub, origin, agentName);

  // Claim the session; an older waiter sees the new id and stops.
  const id = randomBytes(8).toString("hex");
  const claim = claimFile(env, key);
  mkdirSync(join(claim, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(claim, JSON.stringify({ id, pid: process.pid, at: now() }));
  const alive = deps.alive ?? processAlive;
  const orphaned = () => (deps.parents ?? []).some((pid) => !alive(pid));
  const claimed = () => {
    try {
      return (JSON.parse(readFileSync(claim, "utf8")) as { id: string }).id === id;
    } catch {
      return false;
    }
  };

  const holds = () => claimed() && !orphaned();

  const ac = new AbortController();
  const stop = () => ac.abort();
  opts.signal?.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, opts.maxMs ?? DEFAULT_WAIT_MS);
  const check = setInterval(() => {
    if (!holds()) stop();
  }, deps.claimCheckMs ?? 1000);

  const query = new URLSearchParams({
    project: origin,
    ...(upstream ? { upstream } : {}),
    ...(agentName ? { agent_name: agentName } : {}),
    idle: "1",
    ...(directives ? { directives: "1" } : {}),
  });
  let backoff = 1000;
  try {
    while (!ac.signal.aborted) {
      const token = await accessToken(hub, { store: deps.store, fetch: fetchFn, env, now });
      if (!token) return NOTHING;
      let res: Response;
      try {
        res = await fetchFn(`${hub}/api/stream?${query}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
          signal: ac.signal,
        });
      } catch {
        if (ac.signal.aborted) break;
        await sleep(backoff, ac.signal);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        continue;
      }
      // Not joined (it can only join during a turn, which ends this waiter), refused, or gone.
      if ([401, 403, 404, 409, 410].includes(res.status)) {
        await res.body?.cancel();
        return NOTHING;
      }
      if (!res.ok || !res.body) {
        // 429: too many open streams for this user; others may close.
        await res.body?.cancel();
        await sleep(res.status === 429 ? MAX_BACKOFF_MS : backoff, ac.signal);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        continue;
      }
      backoff = 1000;
      try {
        for await (const ev of readEvents(res.body)) {
          if (ev.event === "inbox") {
            const data = JSON.parse(ev.data) as InboxResponse;
            // The harness holds an events stream open, which delivers messages and directives: this waiter pauses (nothing is
            // saved either, the hub leaves them unread) and carries on when the stream closes, which the hub also announces.
            if (data.events_subscriber === true) continue;
            const wakes = mode !== "off" && data.messages.some((m) => m.new && (mode === "all" || m.type !== "fyi"));
            // A directive always wakes: it's the user's own instruction, so "ask first" doesn't apply to it.
            if (data.directives?.length && holds()) {
              const all = mergeInbox(takePending(env, key), data);
              const rest = formatInbox(all);
              noteDelivered(env, key, all.directives, now());
              return { code: 2, text: [formatDirectives(all.directives), rest && `${rest}\n${wokenNotice(act)}`].filter(Boolean).join("\n") };
            }
            if (wakes && holds()) return { code: 2, text: `${formatInbox(mergeInbox(takePending(env, key), data))}\n${wokenNotice(act)}` };
            // The stream has moved past these, so they wait on disk for the next notice
            // (or the wake), written at once so a prompt arriving now finds them.
            addPending(env, key, data);
            if (!holds()) return NOTHING;
          } else if (ev.event === "end") {
            const { reason } = JSON.parse(ev.data) as { reason: string };
            if (reason === "left" || reason === "replaced" || reason === "revoked") return NOTHING;
            // unauthorized, reconnect, shutdown: reconnect with a fresh token.
          }
        }
      } catch {
        /* dropped connection or abort: loop */
      }
    }
    return NOTHING;
  } finally {
    clearTimeout(deadline);
    clearInterval(check);
    opts.signal?.removeEventListener("abort", stop);
    ac.abort();
    if (claimed()) rmSync(claim, { force: true });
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
