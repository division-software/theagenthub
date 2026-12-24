import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { liveCheckouts } from "./checkouts.js";
import type { CredentialStore } from "./credentials.js";
import { login } from "./login.js";
import { configDir } from "./paths.js";
import { accessToken, CLI_CLIENT_ID, credentialsFrom, type Fetch, type TokenResponse } from "./session.js";
import { readEvents } from "./watch.js";
import { readSettings } from "./settings.js";
import { HARNESS_DEFS, launchPolicy, Workers, type HarnessDef, type StartCommand } from "./workers.js";

/**
 * `agenthub launcher`: connects this machine to the hub, so the person's orchestrator can see it (and, in later
 * versions, start agents on it). It signs in with its own launcher credential (exchanged for `agenthub login`'s sign-in
 * when there is one, else from a browser sign-in), registers the machine with the harnesses on its PATH and the
 * projects it has checkouts of, and keeps a stream open to the hub. The machine listens on no port: everything goes
 * out over HTTPS.
 */

/** Harnesses the launcher looks for, by their `agenthub hooks install` id and command. */
export const LAUNCHER_HARNESSES: ReadonlyArray<{ id: string; bin: string }> = [
  { id: "claude-code", bin: "claude" },
  { id: "codex", bin: "codex" },
  { id: "opencode", bin: "opencode" },
  { id: "copilot", bin: "copilot" },
  { id: "cursor", bin: "cursor-agent" },
  { id: "pi", bin: "pi" },
  { id: "amp", bin: "amp" },
  { id: "gemini", bin: "gemini" },
  { id: "qwen", bin: "qwen" },
  { id: "droid", bin: "droid" },
  { id: "goose", bin: "goose" },
  { id: "kimi", bin: "kimi" },
  { id: "crush", bin: "crush" },
];

const REREGISTER_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 60_000;

/** Where the launcher's own credential is kept, apart from `agenthub login`'s. */
export function launcherKey(hub: string): string {
  return `launcher@${hub}`;
}

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const REFRESH_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:refresh_token";
export const SIGNED_IN_BY_EXCHANGE = "Signed the launcher in with your agenthub login.";

export interface ExchangeDeps {
  store: CredentialStore;
  fetch?: Fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Hears why the hub refused the sign-in (its `error_description`), when it's safe to show; see `refusalReason`. */
  onRefused?: (reason: string) => void;
}

/**
 * The hub's reason for refusing an exchange, to show the person: only an `invalid_grant`'s (an older hub's "unsupported
 * grant type" is no news), plain text, short, and never one that holds the token sent or looks like it holds a token.
 */
function refusalReason(body: unknown, sent: string): string | undefined {
  const b = body as { error?: unknown; error_description?: unknown } | undefined;
  if (b?.error !== "invalid_grant" || typeof b.error_description !== "string") return undefined;
  const reason = b.error_description.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  if (!reason || reason.length > 200 || reason.includes(sent) || /\bah[a-z]_|[A-Za-z0-9_-]{24,}/.test(reason)) return undefined;
  return reason;
}

/** What the launcher prints when the hub refused to sign it in from agenthub login, and said why. */
function refusedBecause(reason: string): string {
  return `The hub didn't sign the launcher in with your agenthub login: ${reason.replace(/[.\s]+$/, "")}.`;
}

/**
 * Signs the launcher in from `agenthub login`'s sign-in to this exact hub, without a browser: the hub exchanges the
 * CLI's refresh token for a launcher credential, kept under `launcherKey(hub)`. The CLI's own sign-in is left as it
 * is. False when there's no such sign-in, the launcher was disconnected here (until a browser sign-in), or the hub
 * refuses (an older hub, a sign-in it no longer takes, a launcher the person disconnected); a hub that can't be
 * reached or errs is an error, to try again later.
 */
export async function exchangeForLauncher(hub: string, deps: ExchangeDeps): Promise<boolean> {
  const env = deps.env ?? process.env;
  // A worker never acts as its person; and a launcher the person disconnected stays disconnected.
  if (env.AGENTHUB_WORKER || !exchangeAllowed(hub, env)) return false;
  // Read just before sending: the CLI rotates its refresh token, and an old one would cost it its sign-in.
  const cli = deps.store.get(hub);
  if (!cli?.refreshToken) return false;
  const res = await (deps.fetch ?? fetch)(`${hub}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      client_id: CLI_CLIENT_ID,
      subject_token: cli.refreshToken,
      subject_token_type: REFRESH_TOKEN_TYPE,
      resource: `${hub}/api/launcher`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status >= 500 || res.status === 429) {
    await res.body?.cancel();
    throw new Error(`the hub answered HTTP ${res.status} to signing the launcher in`);
  }
  if (!res.ok) {
    const reason = refusalReason(await res.json().catch(() => undefined), cli.refreshToken);
    if (reason) deps.onRefused?.(reason);
    return false;
  }
  const t = (await res.json().catch(() => ({}))) as Partial<TokenResponse>;
  if (typeof t.access_token !== "string" || typeof t.refresh_token !== "string" || typeof t.expires_in !== "number") return false;
  deps.store.set(credentialsFrom(launcherKey(hub), t as TokenResponse, (deps.now ?? Date.now)(), cli.login));
  return true;
}

/**
 * `agenthub launcher install`: signs the launcher in first when it isn't, with `agenthub login`'s sign-in when it
 * can, else in a browser.
 */
export async function launcherSignInIfNeeded(
  hub: string,
  deps: ExchangeDeps & { print?: (line: string) => void; signIn?: (hub: string) => Promise<void> },
): Promise<void> {
  if (deps.store.get(launcherKey(hub))) return;
  const print = deps.print ?? ((l: string) => console.log(l));
  // Any failure, a hub that can't be reached included, leaves the browser.
  let reason: string | undefined;
  if (await exchangeForLauncher(hub, { ...deps, onRefused: (r) => (reason = r) }).catch(() => false)) return print(SIGNED_IN_BY_EXCHANGE);
  if (reason) print(refusedBecause(reason));
  print(`First, sign this machine's launcher in to ${hub}.`);
  await (deps.signIn ?? ((h: string) => login(h, { store: deps.store, ...(deps.fetch ? { fetch: deps.fetch } : {}), print }, { resource: `${h}/api/launcher`, key: launcherKey(h) })))(hub);
  if (deps.store.get(launcherKey(hub))) allowExchange(hub, true, deps.env ?? process.env);
}

export interface LauncherDeps {
  store: CredentialStore;
  fetch?: Fetch;
  env?: NodeJS.ProcessEnv;
  print?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Stops the launcher; it then exits 0. */
  signal?: AbortSignal;
  /** Whether a command is on the PATH. */
  which?: (bin: string) => boolean;
  hostname?: () => string;
  platform?: string;
  /**
   * Signs the launcher in in a browser, when it has no credential and `agenthub login`'s sign-in can't be exchanged
   * for one; the device flow by default.
   */
  signIn?: (hub: string) => Promise<void>;
  /** How often it reports the machine again while connected; 10 minutes by default. */
  reregisterMs?: number;
  /** Harness definitions for workers; the built-in ones by default. */
  harnessDefs?: Record<string, HarnessDef>;
  /** How long a worker's permission prompt waits for an answer before it's no; the hub's deadline by default. */
  approvalTimeoutMs?: number;
  /**
   * Running as a background service (`--service`): it never waits for a browser sign-in. When it needs one, it says
   * so and exits cleanly, which the service doesn't restart.
   */
  service?: boolean;
}

interface LauncherState {
  /**
   * `no_exchange`: the person disconnected this machine's launcher (or the hub said so), so it isn't signed in again
   * from `agenthub login`'s sign-in until it's signed in through the browser.
   */
  [hub: string]: { machine_id?: string; no_exchange?: boolean };
}

function stateFile(env: NodeJS.ProcessEnv): string {
  return join(configDir(env), "launcher.json");
}

export function readMachineId(hub: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    return (JSON.parse(readFileSync(stateFile(env), "utf8")) as LauncherState)[hub]?.machine_id;
  } catch {
    return undefined;
  }
}

function readState(env: NodeJS.ProcessEnv): LauncherState {
  try {
    return JSON.parse(readFileSync(stateFile(env), "utf8")) as LauncherState;
  } catch {
    return {}; // new file
  }
}

function writeState(hub: string, change: { machine_id?: string | undefined; no_exchange?: boolean }, env: NodeJS.ProcessEnv): void {
  const all = readState(env);
  const next = { ...all[hub], ...change };
  if (!next.machine_id) delete next.machine_id;
  if (!next.no_exchange) delete next.no_exchange;
  if (Object.keys(next).length) all[hub] = next;
  else delete all[hub];
  mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  writeFileSync(stateFile(env), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
}

function writeMachineId(hub: string, id: string | undefined, env: NodeJS.ProcessEnv): void {
  writeState(hub, { machine_id: id }, env);
}

/** Whether the launcher may be signed in from `agenthub login`'s sign-in on this machine. */
function exchangeAllowed(hub: string, env: NodeJS.ProcessEnv): boolean {
  return !readState(env)[hub]?.no_exchange;
}

function allowExchange(hub: string, allowed: boolean, env: NodeJS.ProcessEnv): void {
  writeState(hub, { no_exchange: !allowed }, env);
}

function onPath(bin: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore", timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/** The harnesses installed here. */
export function findHarnesses(which: (bin: string) => boolean = onPath): Array<{ id: string }> {
  return LAUNCHER_HARNESSES.filter((h) => which(h.bin)).map((h) => ({ id: h.id }));
}

/** Checkouts the hub accepted at the last register: remote -> project ID, for finding a project's local repo. */
type CheckoutMap = Array<{ remote: string; project_id: string }>;

class LauncherStop extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

/** Runs until stopped (exit 0), or until the hub turns the machine away (exit 1). */
export async function runLauncher(hub: string, deps: LauncherDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetch ?? fetch;
  const print = deps.print ?? ((l: string) => console.log(l));
  const sleep = deps.sleep ?? defaultSleep;
  const key = launcherKey(hub);
  const session = { store: deps.store, fetch: fetchFn, env, ...(deps.now ? { now: deps.now } : {}) };
  const signIn =
    deps.signIn ??
    ((h: string) => login(h, { store: deps.store, fetch: fetchFn, print }, { resource: `${h}/api/launcher`, key: launcherKey(h) }));

  // `agenthub login`'s sign-in first, in a terminal or in the background. Tried once until the launcher connects, so a
  // hub that takes the exchange but keeps refusing the credential isn't asked again and again; callers that need a
  // token meanwhile share the one in flight, as each exchange revokes the credential the one before it gave.
  let exchangeTried = false;
  let exchanging: Promise<boolean> | undefined;
  /** The refresh token the last exchange stored, while it's the launcher's credential. */
  let exchangedRefresh: string | undefined;
  /** Where the credential in use came from: kept from before, an exchange, or a browser sign-in in this run. */
  let source: "stored" | "exchange" | "browser" = "stored";
  /** Why the hub refused the last exchange, if it said; reset when another exchange starts. */
  let refusal: string | undefined;
  const exchange = (): Promise<boolean> => {
    if (exchanging) return exchanging;
    // Someone that needed a token just as the exchange finished: its credential is there.
    if (exchangedRefresh && deps.store.get(key)?.refreshToken === exchangedRefresh) return Promise.resolve(true);
    if (exchangeTried) return Promise.resolve(false);
    refusal = undefined;
    exchanging = exchangeForLauncher(hub, { ...session, onRefused: (r) => (refusal = r) })
      .catch((err) => {
        // A hub that can't be reached doesn't count, and is tried again: in the background, after a pause; in a
        // terminal, the browser sign-in is next.
        if (deps.service) throw err;
        return false;
      })
      .then((ok) => {
        exchangeTried = true;
        if (ok) {
          source = "exchange";
          exchangedRefresh = deps.store.get(key)?.refreshToken;
          print(SIGNED_IN_BY_EXCHANGE);
        }
        return ok;
      })
      .finally(() => (exchanging = undefined));
    return exchanging;
  };
  // In a browser at most once per run: at the start, or when the hub turns the credential down.
  let signedIn = false;
  const ensureSignedIn = async (why: string) => {
    if (await exchange()) return;
    // Kept until the next exchange: a caller that swallows the stop (a periodic report, say) mustn't take it from the run's own.
    const said = refusal ? refusedBecause(refusal) : undefined;
    if (deps.service) {
      throw new LauncherStop(`${why.replace(/ Sign in.*$/, "")}${said ? ` ${said}` : ""} In the background it can't sign in: in a terminal, run agenthub launcher install to sign in and start it again.`, 0);
    }
    if (signedIn) throw new LauncherStop(`The hub refused the launcher's sign-in again. Run agenthub launcher to try once more.`, 1);
    signedIn = true;
    if (said) print(said);
    print(why);
    await signIn(hub);
    // The person signed it in again themselves: a disconnection here is over.
    if (deps.store.get(key)) {
      source = "browser";
      allowExchange(hub, true, env);
    }
  };
  if (!deps.store.get(key)) {
    try {
      await ensureSignedIn(`This machine's launcher isn't signed in to ${hub} yet. Sign in to connect it to your orchestrator.`);
    } catch (err) {
      if (err instanceof LauncherStop) {
        (err.code ? console.error : print)(err.message);
        return err.code;
      }
      // In the background, a hub that can't be reached yet is waited for, below, like one that drops.
      if (!deps.service) throw err;
    }
  }

  const token = async () => {
    const t = await accessToken(hub, session, key);
    if (t) return t;
    // Expired or revoked (a revoked machine revokes its credential): sign in again.
    await ensureSignedIn(`The launcher's sign-in to ${hub} stopped working. Sign in again.`);
    const again = await accessToken(hub, session, key);
    if (!again) throw new LauncherStop(`The launcher couldn't sign in to ${hub}.`, 1);
    return again;
  };
  /**
   * The hub turned down the credential `sent` (401): forget it and sign in again. Unless another process (agenthub
   * launcher install, say) stored a new one meanwhile, as accessToken checks before it forgets one: that one is tried.
   */
  const refused = async (sent: string) => {
    const stored = deps.store.get(key);
    if (stored && stored.accessToken !== sent) return;
    if (stored) deps.store.delete(key);
    exchangedRefresh = undefined;
    await ensureSignedIn(`The hub refused the launcher's sign-in (it may have been revoked). Sign in again.`);
  };
  const errorOf = async (res: Response) => ((await res.json().catch(() => ({}))) as { error?: string; bound_elsewhere?: boolean }) ?? {};
  const errorCode = async (res: Response) => (await errorOf(res)).error;

  /**
   * The hub says this machine was revoked, or doesn't know it. Unless the person just signed it in through the browser,
   * that's a disconnection, which `agenthub login`'s sign-in mustn't undo: a credential exchanged for it is given back,
   * and the launcher signs in only as it would with no `agenthub login`.
   */
  const machineGone = async (code: string | undefined): Promise<void> => {
    writeMachineId(hub, undefined, env);
    if ((code !== "MACHINE_REVOKED" && code !== "MACHINE_UNKNOWN") || source === "browser") return;
    allowExchange(hub, false, env);
    if (source !== "exchange") return;
    const t = await accessToken(hub, session, key).catch(() => undefined);
    if (t) await signOutOnHub(hub, t, fetchFn);
    deps.store.delete(key);
    exchangedRefresh = undefined;
    source = "stored";
    await ensureSignedIn(`This machine was disconnected from ${hub}. Sign in to connect it again as a new machine.`);
  };

  let machineId = "";
  let accepted: CheckoutMap = [];
  const report = async (r: { workerId: string; state: string; reply?: string; error?: string }) => {
    try {
      const res = await fetchFn(`${hub}/api/launcher/worker`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ machine_id: machineId, worker_id: r.workerId, state: r.state, ...(r.reply !== undefined ? { reply: r.reply } : {}), ...(r.error ? { error: r.error } : {}) }),
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok ? ((await res.json()) as { state?: string }) : undefined;
    } catch {
      return undefined; // a worker's last report goes again before the next register, which else has the hub end it
    }
  };
  const reportDirective = async (r: { directiveId: string; state: string; reply?: string; error?: string }) => {
    try {
      await fetchFn(`${hub}/api/launcher/directive`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ machine_id: machineId, directive_id: r.directiveId, state: r.state, ...(r.reply !== undefined ? { reply: r.reply } : {}), ...(r.error ? { error: r.error } : {}) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      /* it expires on the hub if never reported */
    }
  };
  const requestApproval = async (r: { workerId: string; tool: string; summary: string }) => {
    try {
      const res = await fetchFn(`${hub}/api/launcher/approval`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ machine_id: machineId, worker_id: r.workerId, tool: r.tool, summary: r.summary }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return undefined;
      const a = (await res.json()) as { approval_id: string; expires_in_ms: number };
      return { approvalId: a.approval_id, expiresInMs: a.expires_in_ms };
    } catch {
      return undefined; // can't ask, so the answer is no
    }
  };
  const withdrawApproval = async (approvalId: string) => {
    try {
      await fetchFn(`${hub}/api/launcher/approval/withdraw`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ machine_id: machineId, approval_id: approvalId }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      /* the hub expires it; an answer that comes anyway is ignored here */
    }
  };
  const reportActivity = async (workerId: string, activity: Array<{ at: string; kind: string; text: string; n: number }>) => {
    try {
      const res = await fetchFn(`${hub}/api/launcher/activity`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ machine_id: machineId, worker_id: workerId, activity, append: true }),
        signal: AbortSignal.timeout(10_000),
      });
      // The worker is gone on the hub: nothing to keep.
      return res.ok || res.status === 404;
    } catch {
      return false; // sent again with the next report
    }
  };
  /** A worker's own token for this hub, so the worker joins this hub and no other. */
  const workerToken = async (workerId: string): Promise<{ token: string; expiresInMs?: number } | { error: string }> => {
    try {
      const res = await fetchFn(`${hub}/api/launcher/worker-token`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ machine_id: machineId, worker_id: workerId }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const t = (await res.json()) as { access_token?: string; expires_in_ms?: number };
        if (t.access_token) return { token: t.access_token, ...(typeof t.expires_in_ms === "number" ? { expiresInMs: t.expires_in_ms } : {}) };
      }
      if (res.status === 404 && (await errorCode(res)) === "NOT_FOUND") {
        return { error: `the hub at ${hub} can't give workers their own sign-in yet; update the hub, then start the worker again` };
      }
      return { error: `the hub didn't give the worker its sign-in (HTTP ${res.status})` };
    } catch (err) {
      return { error: `couldn't reach the hub for the worker's sign-in: ${(err as Error).message}` };
    }
  };
  // One policy, for what the launcher reports (folder sessions) and what its workers enforce.
  const policy = launchPolicy(readSettings(env), env);
  const workers = new Workers({
    hub,
    workerToken,
    reportActivity,
    requestApproval,
    withdrawApproval,
    ...(deps.approvalTimeoutMs ? { approvalTimeoutMs: deps.approvalTimeoutMs } : {}),
    reportDirective,
    defs: deps.harnessDefs ?? HARNESS_DEFS,
    policy,
    env,
    ...(deps.platform ? { platform: deps.platform } : {}),
    report,
    print,
    checkoutFor: (projectId) => {
      const live = liveCheckouts(env);
      for (const c of accepted) {
        const root = c.project_id === projectId ? live[c.remote]?.paths[0] : undefined;
        if (root) return { root, remote: c.remote };
      }
      return undefined;
    },
    // The same remote -> project mapping as checkoutFor. A folder that was just cloned isn't among the checkouts the
    // hub accepted yet, so its origin is reported once more and the hub's answer checked; then the machine is reported
    // as before, so the hub doesn't route worktree starts for that project to a machine with no checkout of it.
    isCheckoutOf: async (remote, projectId) => {
      const known = () => accepted.some((c) => c.remote === remote && c.project_id === projectId);
      if (known()) return true;
      let ok = false;
      try {
        // Quiet: the machine's summary is printed at most once for the check, by the report that restores it.
        await register([remote], true);
        ok = known();
      } catch {
        return false;
      }
      // Tried twice; the periodic report fixes it otherwise.
      if (!(await register().then(() => true, () => register().then(() => true, () => false)))) {
        print(`Couldn't report this machine's checkouts to ${hub} again after checking a folder's origin; it may list ${projectId} for this machine until the next report.`);
      }
      return ok;
    },
  });
  const leftovers = workers.recoverLeftovers();
  if (leftovers) print(`Stopped ${leftovers} worker(s) an earlier launcher left running.`);
  const handled = new Set<string>();
  let commands: Promise<void> = Promise.resolve();
  const onCommand = async (data: string) => {
    const c = JSON.parse(data) as { command_id: string; kind: string; worker_id: string; mode?: string } & StartCommand;
    if (handled.has(c.command_id)) return;
    if (c.kind === "start") {
      // The hub stops workers a register doesn't list, unless their start is still waiting to be picked up. So a
      // register sent without this worker has to be answered before the acknowledgement below.
      workers.expect(c.worker_id);
      await Promise.allSettled([...registering]);
    }
    // First, since it can fail (the hub is restarting, say): the command then comes again, and isn't handled yet.
    const bearer = await token();
    handled.add(c.command_id);
    // Acknowledged first: the hub sends it again until then, and a worker must not start twice.
    await fetchFn(`${hub}/api/launcher/ack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ machine_id: machineId, command_id: c.command_id }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
    if (c.kind === "start") await workers.start(c);
    else if (c.kind === "approval") await workers.answer((c as unknown as { approval_id: string }).approval_id, (c as unknown as { decision: string }).decision === "allow" ? "allow" : "deny");
    else if (c.kind === "directive") await workers.direct(c.worker_id, (c as unknown as { directive_id: string }).directive_id, (c as unknown as { text: string }).text);
    else if (c.kind === "stop") await workers.stop(c.worker_id, c.mode === "kill" ? "kill" : "graceful");
  };

  let reported = "";
  /** Registers on their way to the hub, each with the list of workers as it was when it was sent. */
  const registering = new Set<Promise<Response>>();
  /**
   * Registers the machine; `extra` remotes are reported with its checkouts this once (a folder session's clone).
   * `quiet`: its summary isn't printed or remembered.
   */
  const register = async (extra: string[] = [], quiet = false): Promise<string> => {
    const found = findHarnesses(deps.which);
    const startable = workers.startable(found.map((h) => h.id));
    const harnesses = found.map((h) => ({ ...h, ...(startable.has(h.id) ? { startable: true } : {}) }));
    // The extra ones first: the hub keeps only so many.
    const projects = [...new Set([...extra, ...Object.keys(liveCheckouts(env))])];
    await workers.resend();
    for (let attempt = 0; attempt < 3; attempt++) {
      const machineId = readMachineId(hub, env);
      const bearer = await token();
      const unreported = workers.unreported;
      const sent = fetchFn(`${hub}/api/launcher/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(machineId ? { machine_id: machineId } : {}),
          name: (deps.hostname ?? hostname)(),
          os: deps.platform ?? process.platform,
          harnesses,
          projects,
          capabilities: startable.size ? ["start", "directive", "review", ...(policy.allowFolders ? ["folder"] : [])] : [],
          workers: workers.known,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      registering.add(sent);
      const res = await sent.finally(() => registering.delete(sent));
      if (res.status === 401) {
        await res.body?.cancel();
        await refused(bearer);
        continue;
      }
      if (res.status === 403 || res.status === 404) {
        const code = await errorCode(res);
        if (code === "MACHINE_REVOKED" || code === "MACHINE_UNKNOWN") {
          // The credential is fine; only this machine id is gone or revoked. Register as a new machine.
          if (machineId) {
            await machineGone(code);
            continue;
          }
        }
        if (res.status === 404 && code !== "MACHINE_UNKNOWN") {
          // A hub without the launcher API: its sign-in gave an ordinary token, which is no use here.
          deps.store.delete(key);
          throw new LauncherStop(`${hub} doesn't have the launcher API yet; it needs a newer hub. Ask the hub's operator to update it.`, 1);
        }
      }
      if (!res.ok) throw new Error(`the hub answered HTTP ${res.status} to registering the machine`);
      const r = (await res.json()) as { machine_id: string; name: string; harnesses: Array<{ id: string }>; projects: string[]; checkouts?: CheckoutMap; ended?: string[] };
      workers.settled(unreported);
      if (r.ended?.length) await workers.end(r.ended);
      if (r.machine_id !== machineId) writeMachineId(hub, r.machine_id, env);
      accepted = r.checkouts ?? [];
      const summary = `Connected ${r.name} to ${hub} as machine ${r.machine_id}.\n  harnesses: ${r.harnesses.map((h) => h.id).join(", ") || "none found"}\n  projects:  ${r.projects.join(", ") || "none yet (they appear once you've used Agent Hub in a repo here)"}`;
      // Printed when it changes, so the every-10-minutes report stays quiet.
      if (!quiet) {
        if (summary !== reported) print(summary);
        reported = summary;
      }
      return r.machine_id;
    }
    throw new LauncherStop("The hub kept turning the machine away. Run agenthub launcher again.", 1);
  };

  const ac = new AbortController();
  deps.signal?.addEventListener("abort", () => ac.abort(), { once: true });
  let backoff = 1000;
  let failing = false;
  /** Retries after a pause; the first failure in a row is printed, so a hub that's down isn't silent. */
  const retry = async (err: unknown) => {
    if (!failing) print(`Can't reach ${hub} (${err instanceof Error ? err.message : String(err)}); retrying.`);
    failing = true;
    await sleep(backoff, ac.signal);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  };
  // Reports again every 10 minutes while the stream is open, so new harnesses and checkouts show up.
  const reregister = setInterval(() => void register().catch(() => undefined), deps.reregisterMs ?? REREGISTER_MS);
  try {
    while (!ac.signal.aborted) {
      try {
        if (!machineId) machineId = await register();
        const bearer = await token();
        const res = await fetchFn(`${hub}/api/launcher/stream?machine=${encodeURIComponent(machineId)}`, {
          headers: { Authorization: `Bearer ${bearer}`, Accept: "text/event-stream" },
          signal: ac.signal,
        });
        if (res.status === 401) {
          await res.body?.cancel();
          await refused(bearer);
          machineId = "";
          continue;
        }
        if (res.status === 403 || res.status === 404) {
          const e = await errorOf(res);
          // Another launcher's credential holds this machine: it connected as it, so this one stops, as when replaced.
          // Nothing was disconnected, so nothing is given back or remembered.
          if (e.error === "MACHINE_UNKNOWN" && e.bound_elsewhere === true) throw new LauncherStop("Another agenthub launcher connected as this machine, so this one stops.", 0);
          // The machine is revoked or gone, but the credential works: register again as a new machine.
          await machineGone(e.error);
          machineId = "";
          await sleep(1000, ac.signal);
          continue;
        }
        if (!res.ok || !res.body) {
          await res.body?.cancel();
          throw new Error(`stream refused: HTTP ${res.status}`);
        }
        backoff = 1000;
        failing = false;
        exchangeTried = false;
        for await (const ev of readEvents(res.body)) {
          if (ev.event === "hello") print(`Online. Your orchestrator sees this machine in my_machines. Press Ctrl+C to stop.`);
          // One at a time, in the order sent: a directive right after a start waits for the worker to run.
          if (ev.event === "command") commands = commands.then(() => onCommand(ev.data)).catch((err) => print(`A command from the hub failed: ${(err as Error).message}`));
          if (ev.event !== "end") continue;
          const { reason } = JSON.parse(ev.data) as { reason: string };
          if (reason === "revoked") {
            revoked(hub, deps.store, env);
            throw new LauncherStop("This machine was disconnected from the hub (revoked). Run agenthub launcher again to connect it as a new machine.", 1);
          }
          if (reason === "replaced") throw new LauncherStop("Another agenthub launcher connected as this machine, so this one stops.", 0);
          // unauthorized, reconnect, shutdown: reconnect with a fresh token.
        }
        // The stream ended (a reconnect, or the hub restarting): a short pause, so a hub in trouble isn't hammered.
        await sleep(1000, ac.signal);
      } catch (err) {
        if (err instanceof LauncherStop) throw err;
        if (ac.signal.aborted) break;
        await retry(err);
      }
    }
    return 0;
  } catch (err) {
    if (err instanceof LauncherStop) {
      (err.code ? console.error : print)(err.message);
      return err.code;
    }
    throw err;
  } finally {
    clearInterval(reregister);
    ac.abort();
    // Workers don't outlive their launcher: a stopped or disconnected launcher stops them.
    if (workers.ids.length) {
      print(`Stopping ${workers.ids.length} worker(s).`);
      await workers.stopAll();
    }
  }
}

/**
 * A revoked machine can't come back: forget its id and the launcher credential, and don't sign it in again from
 * `agenthub login`'s sign-in until the person signs it in through the browser.
 */
function revoked(hub: string, store: CredentialStore, env: NodeJS.ProcessEnv): void {
  writeState(hub, { machine_id: undefined, no_exchange: true }, env);
  store.delete(launcherKey(hub));
}

/** Signs the launcher's own credential out on the hub (`/api/launcher/revoke` without a machine). */
function signOutOnHub(hub: string, token: string, fetchFn: Fetch): Promise<Response | undefined> {
  return fetchFn(`${hub}/api/launcher/revoke`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}

/** `agenthub launcher status`: what the launcher would report, without connecting. */
export function launcherStatus(hub: string, deps: Pick<LauncherDeps, "store" | "env" | "which">): string {
  const env = deps.env ?? process.env;
  const checkouts = liveCheckouts(env);
  const lines = [
    `hub: ${hub}`,
    `signed in: ${deps.store.get(launcherKey(hub)) ? "yes" : "no (agenthub launcher signs in)"}`,
    `machine: ${readMachineId(hub, env) ?? "not registered yet"}`,
    `harnesses: ${findHarnesses(deps.which).map((h) => h.id).join(", ") || "none found on PATH"}`,
    `checkouts: ${Object.keys(checkouts).length ? "" : "none yet (agenthub notify records them at session start)"}`,
    ...Object.entries(checkouts).map(([origin, c]) => `  ${origin}  ${c.paths.join(", ")}`),
  ];
  return lines.join("\n");
}

/**
 * `agenthub launcher logout`: disconnects this machine on the hub, or before it registered, the launcher's sign-in (so
 * `agenthub login`'s sign-in can't sign it in again by itself), then forgets the credential. Until the launcher is
 * signed in through the browser again, it isn't signed in from `agenthub login`'s sign-in either.
 */
export async function launcherLogout(hub: string, deps: Pick<LauncherDeps, "store" | "env" | "fetch" | "now">): Promise<string> {
  const env = deps.env ?? process.env;
  const key = launcherKey(hub);
  const fetchFn = deps.fetch ?? fetch;
  const machineId = readMachineId(hub, env);
  if (!deps.store.get(key)) {
    allowExchange(hub, false, env);
    return "The launcher isn't signed in on this machine.";
  }
  const apps = `${hub}/dashboard/apps`;
  const t = await accessToken(hub, { store: deps.store, fetch: fetchFn, env, ...(deps.now ? { now: deps.now } : {}) }, key).catch(() => undefined);
  let note = ` Its sign-in didn't work any more, so the hub wasn't told; revoke it at ${apps} to be sure.`;
  if (t) {
    const revoke = (body: Record<string, string>) =>
      machineId && body.machine_id
        ? fetchFn(`${hub}/api/launcher/revoke`, {
            method: "POST",
            headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
          }).catch(() => undefined)
        : signOutOnHub(hub, t, fetchFn);
    let res = machineId ? await revoke({ machine_id: machineId }) : undefined;
    const byMachine = !!res?.ok;
    // No machine yet, or one the hub no longer knows: the launcher's own sign-in.
    if (!res || res.status === 403 || res.status === 404) res = await revoke({});
    note = res?.ok
      ? byMachine
        ? ` Machine ${machineId} is disconnected on the hub.`
        : " Its sign-in is disconnected on the hub."
      : !res
        ? machineId
          ? " The hub couldn't be reached; revoke the machine from your orchestrator (revoke_machine) to be sure."
          : ` The hub couldn't be reached; revoke the launcher's sign-in at ${apps} to be sure.`
        : res.status === 404
          ? // An older hub: it can't sign a launcher out without its machine, and its dashboard lists no launcher sign-ins.
            " The hub doesn't support this yet: if your orchestrator lists this machine (my_machines), revoke it there (revoke_machine); otherwise its sign-in stops working after 30 days unused."
          : ` The hub answered HTTP ${res.status}; revoke it at ${apps} to be sure.`;
  }
  revoked(hub, deps.store, env);
  return `Signed the launcher out of ${hub}.${note}`;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}
