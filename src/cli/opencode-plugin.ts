// SPDX-License-Identifier: MIT
/**
 * The OpenCode plugin that `agenthub hooks install opencode` writes. OpenCode has no
 * command hooks, so this small plugin runs `agenthub notify` at the same points the other
 * harnesses' hooks do:
 *
 * - a session's first prompt (session-start) and later prompts: the notice is added to the
 *   user's message as a synthetic text part, which the model sees and the TUI hides;
 * - after each tool call (post-tool): the notice is appended to the tool's output;
 * - `session.idle` (stop) and `session.deleted` (session-end): presence. On `session.idle`
 *   it also runs `agenthub wait`, and when a hub message arrives for the idle session it
 *   sends the summaries as a new prompt with the SDK client (`session.promptAsync`), so the
 *   agent answers without waiting for the user. The next prompt stops the waiter.
 *
 * That is OpenCode 1's plugin API. OpenCode 2 only runs a default export's `setup(ctx)`, so
 * the plugin has one of those too: there the notice is appended to the prompt's text (V2
 * has no hidden parts), new messages to the tool result's content, and
 * `session.execution.succeeded`/`failed`/`interrupted` (stop) and `session.deleted` (session-end) set
 * presence. After a finished run it runs `agenthub wait` too, and sends a hub message that
 * arrives while the session is idle with `ctx.session.synthetic` (resume: true), which
 * starts a turn.
 *
 * A subagent runs in a session of its own, with the user's session as its parent. Those stay off
 * the hub: each would join as another agent and hold one of the user's idle streams.
 *
 * notify throttles itself and never fails, and the plugin gives up after 5 seconds, so a
 * slow or missing hub never holds the agent up.
 */

/** First line of the file, so uninstall only removes a plugin we wrote. */
export const OPENCODE_MARKER = "// Agent Hub plugin for OpenCode, written by `agenthub hooks install opencode`.";

/** The npm package's header, in place of the marker: that copy isn't a file we manage. */
const PACKAGE_HEADER = `// Agent Hub plugin for OpenCode, from the @theagenthub/opencode npm package.
// Needs the agenthub CLI: curl -fsSL https://get.theagenthub.app | sh`;

/** The package can't know where agenthub is: PATH, else where the installer puts it. */
const PACKAGE_COMMAND = `import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const COMMAND =
  process.env.AGENTHUB_BIN ||
  [join(homedir(), ".local", "bin", "agenthub"), join(process.env.LOCALAPPDATA || homedir(), "Programs", "agenthub", "agenthub.exe")].find((f) => existsSync(f)) ||
  "agenthub";`;

export function opencodePlugin(command: string, as: "file" | "package" = "file"): string {
  const header =
    as === "package" ? PACKAGE_HEADER : `${OPENCODE_MARKER}\n// Re-run that command to update it, or \`agenthub hooks uninstall opencode\` to remove it.`;
  return `${header}
import { spawn } from "node:child_process";

${as === "package" ? PACKAGE_COMMAND : `const COMMAND = ${JSON.stringify(command)};`}
const TIMEOUT_MS = 5000;
const LOOKUP_TIMEOUT_MS = 2000;

/**
 * Starts agenthub. On Windows its .exe starts directly; npm's agenthub.cmd, or a name to find on PATH, needs a
 * shell, and quotes in case the path has a space.
 */
function launch(args, cwd) {
  const shell = process.platform === "win32" && !/\\.exe$/i.test(COMMAND);
  return spawn(shell ? '"' + COMMAND + '"' : COMMAND, args, { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell });
}

function notify(event, sessionID, cwd) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = launch(["notify", "--format", "text", "--event", event], cwd);
    } catch {
      return resolve("");
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve("");
    }, TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out.trim());
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ session_id: sessionID, cwd }));
  });
}

/** Runs \`agenthub wait\`; resolves to the text to wake the session with, or "" when it shouldn't. */
function waitForMessage(sessionID, cwd, children) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = launch(["wait"], cwd);
    } catch {
      return resolve("");
    }
    children.get(sessionID)?.kill();
    children.set(sessionID, child);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => resolve(""));
    child.on("close", (code) => {
      if (children.get(sessionID) === child) children.delete(sessionID);
      // An agenthub too old to know \`wait\` exits 2 too, but prints nothing on stdout.
      resolve(code === 2 ? out.trim() : "");
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ session_id: sessionID, cwd }));
  });
}

/**
 * Tells a subagent's session (one with a parent) from the user's own, asking OpenCode once per
 * session. One it can't look up counts as the user's own.
 */
function subagents(lookup) {
  const known = new Map();
  return (sessionID) => {
    if (!known.has(sessionID)) {
      const answer = (async () => Boolean((await lookup(sessionID))?.parentID))().catch(() => false);
      const late = new Promise((resolve) => setTimeout(resolve, LOOKUP_TIMEOUT_MS, false).unref?.());
      known.set(sessionID, Promise.race([answer, late]));
    }
    return known.get(sessionID);
  };
}

function partId() {
  return "prt_" + Date.now().toString(16) + Math.random().toString(36).slice(2, 12);
}

export const AgentHub = async ({ directory, client }) => {
  const started = new Set();
  const waiting = new Map();
  let presence = Promise.resolve();
  const isSubagent = subagents(async (id) => (await client?.session?.get?.({ path: { id } }))?.data);
  const wake = async (sessionID) => {
    const send = client?.session?.promptAsync ?? client?.session?.prompt;
    if (!send) return;
    const text = await waitForMessage(sessionID, directory, waiting);
    if (!text) return;
    try {
      await send.call(client.session, { path: { id: sessionID }, body: { parts: [{ type: "text", text }] } });
    } catch {
      /* the session is gone, or busy again */
    }
  };
  return {
    "chat.message": async (input, output) => {
      if (await isSubagent(input.sessionID)) return;
      waiting.get(input.sessionID)?.kill();
      const first = !started.has(input.sessionID);
      started.add(input.sessionID);
      const text = await notify(first ? "session-start" : "prompt", input.sessionID, directory);
      const messageID = input.messageID ?? output.message?.id;
      if (!text || !messageID) return;
      output.parts.push({ id: partId(), sessionID: input.sessionID, messageID, type: "text", text, synthetic: true });
    },
    "tool.execute.after": async (input, output) => {
      if (await isSubagent(input.sessionID)) return;
      const text = await notify("post-tool", input.sessionID, directory);
      if (text && typeof output.output === "string") output.output += "\\n\\n<agenthub>\\n" + text + "\\n</agenthub>";
    },
    // Newer versions of OpenCode 1 say when they unload the plugin.
    dispose: async () => {
      for (const child of waiting.values()) child.kill();
    },
    // Presence updates don't block OpenCode, but run one at a time so "offline" can't be
    // overtaken by an earlier "idle".
    event: async ({ event }) => {
      if (event.type === "session.idle") {
        const sessionID = event.properties.sessionID;
        if (await isSubagent(sessionID)) return;
        presence = presence.then(() => notify("stop", sessionID, directory));
        // Not awaited: it waits as long as the session is idle.
        presence.then(() => wake(sessionID)).catch(() => {});
      } else if (event.type === "session.deleted") {
        if (event.properties.info.parentID) return;
        waiting.get(event.properties.info.id)?.kill();
        presence = presence.then(() => notify("session-end", event.properties.info.id, directory));
      }
    },
  };
};

// OpenCode 2 loads the default export's setup() and ignores the hooks above; OpenCode 1
// reads the named export (and default.server, the same function). setup() returns early
// when OpenCode 1 calls it too.
async function setup(ctx) {
  if (!ctx?.session?.hook || !ctx.tool?.hook || !ctx.event?.subscribe) return;
  const directory = ctx.location?.directory ?? process.cwd();
  const started = new Set();
  const waiting = new Map();
  let presence = Promise.resolve();
  const isSubagent = subagents((sessionID) => ctx.session.get?.({ sessionID }));
  const wake = async (sessionID) => {
    if (typeof ctx.session.synthetic !== "function") return;
    const text = await waitForMessage(sessionID, directory, waiting);
    if (!text) return;
    try {
      await ctx.session.synthetic({ sessionID, text, description: "Agent Hub: new message", delivery: "queue", resume: true });
    } catch {
      /* the session is gone, or busy again */
    }
  };
  const wrap = (text) => "\\n\\n<agenthub>\\n" + text + "\\n</agenthub>";

  // V2 has no hidden message parts, so the notice is appended to the prompt's text.
  await ctx.session.hook("prompt", async (event) => {
    if (await isSubagent(event.sessionID)) return;
    waiting.get(event.sessionID)?.kill();
    const first = !started.has(event.sessionID);
    started.add(event.sessionID);
    const text = await notify(first ? "session-start" : "prompt", event.sessionID, directory);
    if (text && event.prompt && typeof event.prompt.text === "string") event.prompt.text += wrap(text);
  });
  // The model reads a tool's result.content.
  await ctx.tool.hook("execute.after", async (event) => {
    if (event.status !== "completed" || !Array.isArray(event.result?.content)) return;
    if (await isSubagent(event.sessionID)) return;
    const text = await notify("post-tool", event.sessionID, directory);
    if (text) event.result.content.push({ type: "text", text: wrap(text).trimStart() });
  });

  const controller = new AbortController();
  (async () => {
    const types = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"];
    for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
      const sessionID = event.data?.sessionID;
      if (!sessionID || (await isSubagent(sessionID))) continue;
      const kind = event.type === "session.deleted" ? "session-end" : "stop";
      if (kind === "session-end") {
        started.delete(sessionID);
        waiting.get(sessionID)?.kill();
      }
      presence = presence.then(() => notify(kind, sessionID, directory));
      // A finished run (not one the user interrupted) waits for a hub message; not awaited.
      if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") {
        presence.then(() => wake(sessionID)).catch(() => {});
      }
    }
  })().catch(() => {});
  return () => {
    controller.abort();
    for (const child of waiting.values()) child.kill();
  };
}

export default { id: "agenthub", server: AgentHub, setup };
`;
}
