/**
 * Agent Hub for Roo Code. Roo has no hooks, but it gives other VS Code extensions an API
 * (`RooCodeAPI`): task events, and `sendMessage`, which answers the task's open question,
 * such as the one Roo asks after it finishes. Roo can't be told an agent name the way hooks
 * tell other harnesses, so the hub's own default applies: your most recently active agent
 * in the repo, which is the Roo agent while you work there. Then:
 *
 * - when a task finishes, it runs `agenthub notify --event stop`: presence, and if a request
 *   came in during the task, it sends the summaries so the agent handles them right away;
 * - otherwise it runs `agenthub wait`, and when a hub message arrives while the task waits
 *   for the user, it sends the summaries, which starts the agent again;
 * - the user answering, a new task, an aborted task or closing VS Code stops the waiter.
 *
 * Notices during a turn come from the inbox footer on hub tool responses, since Roo has no
 * way to add context mid-task. Every failure is quiet.
 */
import { spawn, type ChildProcess } from "node:child_process";

/** The parts of RooCodeAPI this uses. */
export interface RooApi {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  sendMessage(message?: string, images?: string[]): Promise<void>;
  getCurrentTaskStack(): string[];
}

export interface BridgeOptions {
  /** The agenthub command. */
  command: string;
  /** The workspace folder, for the repo. */
  cwd: () => string | undefined;
  log?: (line: string) => void;
}

type Run = { code: number; out: string };

/**
 * Starts agenthub. On Windows its .exe starts directly; npm's agenthub.cmd, or a name to find on PATH, needs a
 * shell, and quotes in case the path has a space.
 */
function launch(command: string, args: string[], cwd: string): ChildProcess {
  const shell = process.platform === "win32" && !/\.exe$/i.test(command);
  return spawn(shell ? `"${command}"` : command, args, { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell });
}

function run(command: string, args: string[], input: string, cwd: string, timeoutMs: number, onChild?: (c: ChildProcess) => void): Promise<Run> {
  return new Promise((resolve) => {
    let out = "";
    let child: ChildProcess;
    try {
      child = launch(command, args, cwd);
    } catch {
      return resolve({ code: -1, out: "" });
    }
    onChild?.(child);
    const timer = timeoutMs ? setTimeout(() => child.kill(), timeoutMs) : undefined;
    child.stdout!.on("data", (c) => (out += c));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: -1, out: "" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: out.trim() });
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}

/** Connects Roo's task events to the hub. Returns a function that disconnects it. */
export function connectRoo(api: RooApi, opts: BridgeOptions): () => Promise<void> {
  const waiting = new Map<string, ChildProcess>();
  const seen = new Set<string>();
  const stopWaiting = (id?: string) => {
    for (const [task, child] of waiting) {
      if (id && task !== id) continue;
      child.kill();
      waiting.delete(task);
    }
  };
  // No session_id: the agent joined under a name of its own choosing (see above).
  const payload = (extra: Record<string, unknown> = {}) => JSON.stringify({ cwd: opts.cwd(), ...extra });
  const notify = (event: string, extra?: Record<string, unknown>) => {
    const cwd = opts.cwd();
    if (!cwd) return Promise.resolve({ code: -1, out: "" });
    return run(opts.command, ["notify", "--format", "roo", "--event", event], payload(extra), cwd, 5000);
  };
  const isCurrent = (taskId: string) => {
    const stack = api.getCurrentTaskStack();
    return stack[stack.length - 1] === taskId;
  };
  const send = async (taskId: string, text: string) => {
    if (!isCurrent(taskId)) return;
    try {
      await api.sendMessage(text);
    } catch (e) {
      opts.log?.(`agenthub: couldn't send to task ${taskId}: ${e}`);
    }
  };

  const onStarted = (taskId: unknown) => {
    if (typeof taskId !== "string") return;
    stopWaiting();
    seen.add(taskId);
  };
  // The user answered or resumed the task: it's working again.
  const onBusy = (taskId: unknown) => {
    if (typeof taskId === "string") stopWaiting(taskId);
  };
  const onCompleted = async (taskId: unknown) => {
    if (typeof taskId !== "string") return;
    seen.add(taskId);
    const { out } = await notify("stop");
    if (out) {
      try {
        const r = JSON.parse(out) as { decision?: string; reason?: string };
        if (r.decision === "block" && r.reason) return void (await send(taskId, r.reason));
      } catch {
        /* not the stop check's JSON */
      }
    }
    const cwd = opts.cwd();
    if (!cwd) return;
    const { code, out: text } = await run(opts.command, ["wait"], payload(), cwd, 0, (child) => {
      stopWaiting(taskId);
      waiting.set(taskId, child);
    });
    // An agenthub too old to know `wait` exits 2 too, but prints nothing on stdout.
    if (code === 2 && text) await send(taskId, text);
  };
  const onAborted = async (taskId: unknown) => {
    if (typeof taskId !== "string") return;
    stopWaiting(taskId);
    // Aborted: presence, but no stop check.
    await notify("stop", { status: "aborted" });
  };

  const listeners: Array<[string, (...a: unknown[]) => unknown]> = [
    ["taskStarted", onStarted],
    ["taskAskResponded", onBusy],
    ["taskUnpaused", onBusy],
    ["taskCompleted", onCompleted],
    ["taskAborted", onAborted],
  ];
  for (const [event, fn] of listeners) api.on(event, fn as (...a: unknown[]) => void);

  return async () => {
    for (const [event, fn] of listeners) api.off?.(event, fn as (...a: unknown[]) => void);
    stopWaiting();
    if (seen.size) await notify("session-end");
  };
}
