// SPDX-License-Identifier: MIT
/**
 * The Amp plugin that `agenthub hooks install amp` writes (Amp runs plugins under Bun, from
 * `~/.config/amp/plugins/` or a repo's `.amp/plugins/`). Each Amp thread is a hub session,
 * named after its thread ID, and the plugin runs `agenthub notify` where the other
 * harnesses' hooks do:
 *
 * - `agent.start` (a thread's first prompt is session-start, later ones prompt): the notice
 *   is appended to the user's message, hidden from the UI;
 * - `tool.result` (post-tool): the notice is appended to a text result, or else sent as a
 *   steering message, which Amp hands the agent before its next step;
 * - `agent.end` (stop): presence, and if a request came in during the turn it returns
 *   `continue` with the summaries, so the agent handles it before going idle.
 *
 * After a finished turn it also runs `agenthub wait`, and when a hub message arrives for
 * the idle thread it appends the summaries to the thread as a user message, which starts a
 * turn. The next prompt, or Amp unloading the plugin, stops the waiter.
 *
 * notify throttles itself and never fails, and the plugin gives up on it after 5 seconds,
 * so a slow or missing hub never holds the agent up.
 */

/** First line of the file, so uninstall only removes a plugin we wrote. */
export const AMP_MARKER = "// Agent Hub plugin for Amp, written by `agenthub hooks install amp`.";

/** The public repo's header, in place of the marker: that copy isn't a file we manage. */
const PACKAGE_HEADER = `// Agent Hub plugin for Amp. Copy it to ~/.config/amp/plugins/ (or a repo's .amp/plugins/).
// Needs the agenthub CLI: curl -fsSL https://get.theagenthub.app | sh`;

/** The copied file can't know where agenthub is: PATH, else where the installer puts it. */
const PACKAGE_COMMAND = `const COMMAND =
  process.env.AGENTHUB_BIN ||
  [join(homedir(), ".local", "bin", "agenthub"), join(process.env.LOCALAPPDATA || homedir(), "Programs", "agenthub", "agenthub.exe")].find((f) => existsSync(f)) ||
  "agenthub";`;

export function ampPlugin(command: string, as: "file" | "package" = "file"): string {
  const header = as === "package" ? PACKAGE_HEADER : `${AMP_MARKER}\n// Re-run that command to update it, or \`agenthub hooks uninstall amp\` to remove it.`;
  return `${header}
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

${as === "package" ? PACKAGE_COMMAND : `const COMMAND = ${JSON.stringify(command)};`}
const TIMEOUT_MS = 5000;

export const description = "Agent Hub: teammates' agents' messages in your threads, and an idle thread wakes for their requests.";

/**
 * Starts agenthub. On Windows its .exe starts directly; npm's agenthub.cmd, or a name to find on PATH, needs a
 * shell, and quotes in case the path has a space.
 */
function launch(args, cwd) {
  const shell = process.platform === "win32" && !/\\.exe$/i.test(COMMAND);
  return spawn(shell ? '"' + COMMAND + '"' : COMMAND, args, { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell });
}

/** Runs agenthub; resolves to its exit code and stdout, or code -1 on any failure. */
function run(args, input, cwd, timeoutMs, onChild) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = launch(args, cwd);
    } catch {
      return resolve({ code: -1, out: "" });
    }
    onChild?.(child);
    const timer = timeoutMs ? setTimeout(() => child.kill(), timeoutMs) : undefined;
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: -1, out: "" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: out.trim() });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export default function agenthub(amp) {
  let cwd = process.cwd();
  try {
    const root = amp.system?.workspaceRoot ? String(amp.system.workspaceRoot) : "";
    if (root) cwd = root.startsWith("file:") ? fileURLToPath(root) : root;
  } catch {}
  const started = new Set();
  const waiting = new Map();
  const stopWaiting = (id) => {
    waiting.get(id)?.kill();
    waiting.delete(id);
  };
  const notify = async (event, id, extra) => {
    const { out } = await run(["notify", "--format", "amp", "--event", event], JSON.stringify({ session_id: id, cwd, ...extra }), cwd, TIMEOUT_MS);
    return out;
  };
  const say = async (id, content, steer) => {
    try {
      await amp.threads.get(id).appendUserMessage({ type: "user-message", content }, steer ? { steer: true } : undefined);
    } catch (e) {
      amp.logger?.log?.("agenthub: couldn't add to thread " + id + ": " + e);
    }
  };
  const wake = async (id) => {
    const { code, out } = await run(["wait"], JSON.stringify({ session_id: id, cwd }), cwd, 0, (child) => {
      stopWaiting(id);
      waiting.set(id, child);
    });
    // An agenthub too old to know \`wait\` exits 2 too, but prints nothing on stdout.
    if (code === 2 && out) await say(id, out, false);
  };

  amp.on("agent.start", async (event) => {
    const id = event.thread?.id;
    if (!id) return;
    stopWaiting(id);
    const first = !started.has(id);
    started.add(id);
    const text = await notify(first ? "session-start" : "prompt", id);
    return text ? { message: { content: text, display: false } } : undefined;
  });

  amp.on("tool.result", async (event) => {
    const id = event.thread?.id;
    if (!id) return;
    const text = await notify("post-tool", id);
    if (!text) return;
    if (typeof event.output === "string") return { status: event.status, output: event.output + "\\n\\n" + text };
    await say(id, text, true);
  });

  amp.on("agent.end", async (event) => {
    const id = event.thread?.id;
    if (!id) return;
    // A cancelled turn isn't kept going, and doesn't start a waiter.
    const out = await notify("stop", id, { status: event.status });
    if (out) {
      try {
        const r = JSON.parse(out);
        if (r.decision === "block" && r.reason) return { action: "continue", userMessage: r.reason };
      } catch {}
    }
    if (event.status !== "cancelled") void wake(id);
  });

  amp.onDispose?.(() => {
    for (const child of waiting.values()) child.kill();
    waiting.clear();
  });
}
`;
}
