import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AMP_MARKER, ampPlugin } from "../src/cli/amp-plugin.js";
import { cliHooksFile } from "../src/cli/hooks.js";
import { opencodePlugin } from "../src/cli/opencode-plugin.js";

const tmp = () => mkdtempSync(join(tmpdir(), "agenthub-plugins-"));
const root = join(import.meta.dirname, "..", "plugins", "agenthub");

/** A stand-in agenthub that echoes how it was called. */
function fakeAgenthub(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const f = join(bin, "agenthub");
  writeFileSync(f, '#!/bin/sh\nprintf "%s|%s|%s" "$*" "$AGENTHUB_URL" "$(cat)"\n');
  chmodSync(f, 0o755);
  return bin;
}

function runHook(input: object, env: Record<string, string>, harness = "claude-code"): string {
  return execFileSync("sh", [join(root, "scripts", "hook.sh"), harness], { input: JSON.stringify(input), env: { PATH: "/usr/bin:/bin", ...env } }).toString();
}

describe("Claude Code plugin", () => {
  it("runs the hook script on the same events as `agenthub hooks install claude-code`", () => {
    const { hooks } = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>> };
    expect(Object.keys(hooks)).toEqual(["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"]);
    for (const groups of Object.values(hooks)) expect(groups[0]!.hooks[0]!.command).toBe('sh "${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" claude-code');
    expect(hooks.PostToolUse![0]!.matcher).toBe("*");
    const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
    // A fixed public URL, as the Claude plugin directory asks; VS Code doesn't expand user_config either.
    expect(mcp.mcpServers.agenthub).toEqual({ type: "http", url: "https://hub.theagenthub.app/mcp" });
    const manifest = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest.privacyPolicyUrl).toBe("https://theagenthub.app/privacy");
    expect(Object.keys(manifest.userConfig)).toEqual(["auto_update", "wake_when_idle"]);

    // Codex: its own manifest, hooks (SessionEnd capped at 3 s) and MCP file.
    const codex = JSON.parse(readFileSync(join(root, ".codex-plugin", "plugin.json"), "utf8"));
    expect([codex.skills, codex.mcpServers, codex.hooks]).toEqual(["./skills/", "./codex.mcp.json", "./hooks/codex.json"]);
    const codexHooks = JSON.parse(readFileSync(join(root, "hooks", "codex.json"), "utf8")).hooks;
    expect(Object.keys(codexHooks)).toEqual(Object.keys(hooks));
    expect(codexHooks.SessionStart[0].hooks[0].command).toBe('sh "${PLUGIN_ROOT}/scripts/hook.sh" codex');
    expect(codexHooks.SessionEnd[0].hooks[0].timeout).toBe(3);
  });

  it("formats for Codex", () => {
    const dir = tmp();
    const bin = fakeAgenthub(dir);
    expect(runHook({ hook_event_name: "Stop" }, { HOME: dir, PATH: `${bin}:/usr/bin:/bin` }, "codex")).toMatch(/^notify --format codex --plugin\|/);
  });

  it("passes the hook's JSON to agenthub notify --plugin, and AGENTHUB_URL through", () => {
    const dir = tmp();
    const bin = fakeAgenthub(dir);
    const input = { hook_event_name: "PostToolUse", session_id: "s1" };
    expect(runHook(input, { HOME: dir, PATH: `${bin}:/usr/bin:/bin` })).toBe(`notify --format claude-code --plugin||${JSON.stringify(input)}`);
    expect(runHook(input, { HOME: dir, PATH: `${bin}:/usr/bin:/bin`, AGENTHUB_URL: "https://mine" })).toContain("|https://mine|");
  });

  it("names no harness config file and downloads nothing", () => {
    const script = readFileSync(join(root, "scripts", "hook.sh"), "utf8");
    expect(script).not.toMatch(/settings(\.local)?\.json|hooks\.json|\| *sh\b|curl|wget/);
  });

  it("finds agenthub in ~/.local/bin when it isn't on PATH, and stays quiet without it", () => {
    const dir = tmp();
    const bin = fakeAgenthub(dir);
    mkdirSync(join(dir, ".local"));
    execFileSync("mv", [bin, join(dir, ".local", "bin")]);
    expect(runHook({ hook_event_name: "Stop" }, { HOME: dir })).toMatch(/^notify --format claude-code --plugin\|/);
    expect(runHook({ hook_event_name: "Stop" }, { HOME: tmp() })).toBe("");
    // Without it, the session-start notice says how to get it; the plugin installs nothing.
    const data = tmp();
    expect(runHook({ hook_event_name: "SessionStart" }, { HOME: tmp(), CLAUDE_PLUGIN_DATA: data })).toContain("the agenthub CLI isn't installed");
    expect(readdirSync(data)).toEqual([]);
  });

  it("finds `agenthub hooks install` hooks, so notify --plugin can step aside", () => {
    const home = tmp();
    const project = tmp();
    expect(cliHooksFile("claude-code", project, home, {})).toBeUndefined();
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "agenthub notify --format claude-code" }] }] } }));
    expect(cliHooksFile("claude-code", project, home, {})).toBe(join(home, ".claude", "settings.json"));
    const codexHome = join(home, "codex");
    mkdirSync(codexHome);
    expect(cliHooksFile("codex", project, home, { CODEX_HOME: codexHome })).toBeUndefined();
    writeFileSync(join(codexHome, "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "agenthub notify --format codex" }] }] } }));
    expect(cliHooksFile("codex", project, home, { CODEX_HOME: codexHome })).toBe(join(codexHome, "hooks.json"));
    // Claude Code reads its settings from CLAUDE_CONFIG_DIR when it's set, not from ~/.claude.
    const claudeDir = join(home, "claude");
    mkdirSync(claudeDir);
    expect(cliHooksFile("claude-code", project, home, { CLAUDE_CONFIG_DIR: claudeDir })).toBeUndefined();
  });

  it("doesn't take other mentions of agenthub notify for those hooks", () => {
    const home = tmp();
    mkdirSync(join(home, ".claude"));
    const file = join(home, ".claude", "settings.json");
    const hooks = (command: string) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
    const found = (settings: unknown) => {
      writeFileSync(file, typeof settings === "string" ? settings : JSON.stringify(settings));
      return cliHooksFile("claude-code", tmp(), home, {}) !== undefined;
    };
    // A permission rule, another tool's hook, and a file that isn't JSON.
    expect(found({ permissions: { allow: ["Bash(agenthub notify:*)"] } })).toBe(false);
    expect(found({ permissions: { allow: ["Bash(agenthub notify:*)"] }, ...hooks("say done") })).toBe(false);
    expect(found({ hooks: { Stop: "agenthub notify" } })).toBe(false);
    expect(found("agenthub notify")).toBe(false);
    // Ours, also with a path, quotes, or something in front.
    for (const c of ["agenthub notify --format claude-code", '"C:\\\\Program Files\\\\agenthub.exe" notify --format claude-code', "AGENTHUB_WAKE=0 agenthub notify --format claude-code"]) expect(found(hooks(c))).toBe(true);
  });
});

describe("Claude Code plugin's wake hook", () => {
  /** A stand-in agenthub whose `wait` exits with $CODE, printing $OUT. */
  function fakeWait(dir: string): string {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "agenthub"), '#!/bin/sh\ncat >/dev/null\n[ -n "$OUT" ] && printf "%s" "$OUT"\nexit "${CODE:-0}"\n');
    chmodSync(join(bin, "agenthub"), 0o755);
    return bin;
  }
  function runWait(env: Record<string, string>): { status: number; out: string } {
    try {
      const out = execFileSync("sh", [join(root, "scripts", "hook.sh"), "claude-code", "wait"], { input: JSON.stringify({ hook_event_name: "Stop" }), env: { PATH: "/usr/bin:/bin", ...env } });
      return { status: 0, out: out.toString() };
    } catch (err) {
      const e = err as { status: number; stdout: Buffer };
      return { status: e.status, out: e.stdout.toString() };
    }
  }

  it("is a background Stop hook that Claude Code wakes the session on", () => {
    const { hooks } = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8"));
    expect(hooks.Stop[0].hooks[1]).toEqual({ type: "command", command: 'sh "${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" claude-code wait', asyncRewake: true, timeout: 43260 });
    const wakeManifest = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
    expect(wakeManifest.userConfig.wake_when_idle.default).toBe(true);
  });

  it("exits 2 with the summaries only when agenthub wait has something to say", () => {
    const dir = tmp();
    const env = { HOME: dir, PATH: `${fakeWait(dir)}:/usr/bin:/bin`, CLAUDE_PROJECT_DIR: tmp() };
    expect(runWait({ ...env, CODE: "2", OUT: "1 new message" })).toEqual({ status: 2, out: "1 new message\n" });
    // An agenthub too old to know `wait` exits 2 with only usage on stderr: no wake.
    expect(runWait({ ...env, CODE: "2" })).toEqual({ status: 0, out: "" });
    expect(runWait({ ...env, CODE: "0" })).toEqual({ status: 0, out: "" });
    expect(runWait({ ...env, CODE: "2", OUT: "x", CLAUDE_PLUGIN_OPTION_WAKE_WHEN_IDLE: "false" })).toEqual({ status: 0, out: "" });
  });
});

describe("OpenCode npm package", () => {
  it("is the same plugin, finding agenthub through AGENTHUB_BIN", async () => {
    const dir = tmp();
    const file = join(dir, "index.js");
    writeFileSync(file, opencodePlugin("agenthub", "package"));
    expect(readFileSync(file, "utf8")).toMatch(/^\/\/ Agent Hub plugin for OpenCode, from the @theagenthub\/opencode npm package\./);
    const fake = join(dir, "fake");
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\necho "from $5"\n');
    chmodSync(fake, 0o755);
    process.env.AGENTHUB_BIN = fake;
    try {
      const mod = (await import(pathToFileURL(file).href)) as { AgentHub: (ctx: { directory: string }) => Promise<Record<string, (...a: unknown[]) => Promise<void>>> };
      const hooks = await mod.AgentHub({ directory: dir });
      const tool = { output: "ok" };
      await hooks["tool.execute.after"]!({ sessionID: "s" }, tool);
      expect(tool.output).toBe("ok\n\n<agenthub>\nfrom post-tool\n</agenthub>");
    } finally {
      delete process.env.AGENTHUB_BIN;
    }
  });
});

describe("OpenCode plugin's wake", () => {
  it("sends what `agenthub wait` prints as a new prompt once the session is idle", async () => {
    const dir = tmp();
    const file = join(dir, "agenthub.js");
    const fake = join(dir, "fake");
    // `wait` reports a message; everything else prints nothing.
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\nif [ "$1" = wait ]; then echo "review_request from alice"; exit 2; fi\n');
    chmodSync(fake, 0o755);
    writeFileSync(file, opencodePlugin(fake));
    const sent: unknown[] = [];
    const client = { session: { promptAsync: async (req: unknown) => void sent.push(req) } };
    const mod = (await import(pathToFileURL(file).href)) as {
      AgentHub: (ctx: { directory: string; client: unknown }) => Promise<{ event: (e: unknown) => Promise<void> }>;
    };
    const hooks = await mod.AgentHub({ directory: dir, client });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_1" } } });
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([{ path: { id: "ses_1" }, body: { parts: [{ type: "text", text: "review_request from alice" }] } }]);
  });
});

describe("plugins on Windows", () => {
  // Not real Windows: Node picks a shell by process.platform and %ComSpec%, and sh reads a quoted path as cmd does.
  const realPlatform = process.platform;
  const env = { AGENTHUB_BIN: process.env.AGENTHUB_BIN, ComSpec: process.env.ComSpec, comspec: process.env.comspec };
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform });
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  /** Pretends to be on Windows, with the CLI in a folder whose name has a space, as in C:\\Users\\John Doe. */
  function windows(name: string) {
    const dir = join(tmp(), "John Doe");
    mkdirSync(dir);
    const bin = join(dir, name);
    writeFileSync(bin, '#!/bin/sh\ncat >/dev/null\n[ "$1" = wait ] && { echo "wake $(ps -o comm= -p $PPID)"; exit 2; }\necho "ran $1"\n');
    chmodSync(bin, 0o755);
    process.env.AGENTHUB_BIN = bin;
    process.env.ComSpec = process.env.comspec = "/bin/sh";
    Object.defineProperty(process, "platform", { value: "win32" });
    return { dir, bin };
  }

  // The installer's .exe runs directly; npm's agenthub.cmd needs a shell.
  for (const name of ["agenthub.exe", "agenthub.cmd"]) {
    it(`runs ${name} from a path with a space, in OpenCode, Amp and Roo Code`, async () => {
      const { dir, bin } = windows(name);
      const oc = join(dir, `oc-${name}.mjs`);
      writeFileSync(oc, opencodePlugin("agenthub", "package"));
      const hooks = await (await import(pathToFileURL(oc).href)).AgentHub({ directory: dir });
      const tool = { output: "ok" };
      await hooks["tool.execute.after"]({ sessionID: "s" }, tool);
      expect(tool.output).toContain("ran notify");

      const amp = join(dir, `amp-${name}.mjs`);
      writeFileSync(amp, ampPlugin("agenthub", "package"));
      const handlers: Record<string, (e: unknown) => Promise<unknown>> = {};
      (await import(pathToFileURL(amp).href)).default({ on: (n: string, h: (e: unknown) => Promise<unknown>) => (handlers[n] = h) });
      expect(await handlers["tool.result"]!({ thread: { id: "T" }, status: "done", output: "ok" })).toEqual({ status: "done", output: "ok\n\nran notify" });

      const { connectRoo } = await import("../plugins/roo/src/bridge.js");
      const listeners: Record<string, (...a: unknown[]) => Promise<void>> = {};
      const sent: string[] = [];
      connectRoo({ on: (e, fn) => (listeners[e] = fn as never), sendMessage: async (m) => void sent.push(m ?? ""), getCurrentTaskStack: () => ["t"] }, { command: bin, cwd: () => dir });
      await listeners.taskCompleted!("t");
      expect(sent[0]).toMatch(/^wake/);
    });
  }

  it("runs it the same way in pi", async () => {
    const { bin } = windows("agenthub.exe");
    // The extension imports pi's own packages, which aren't installed here: just its launch helper is run.
    const source = readFileSync(join(root, "..", "pi", "extensions", "agenthub.ts"), "utf8");
    expect(source.match(/\bspawn\(/g)).toHaveLength(1);
    const { transformSync } = await import("esbuild");
    const fn = /function launch\([\s\S]*?\n}\n/.exec(source)![0];
    const { spawn } = await import("node:child_process");
    const launch = new Function("spawn", "command", `${transformSync(fn, { loader: "ts" }).code}; return launch;`)(spawn, () => bin);
    const child = launch(["token"], tmp());
    child.stdin.end();
    let out = "";
    for await (const c of child.stdout) out += c;
    expect(out).toBe("ran token\n");
  });
});

describe("OpenCode subagents", () => {
  /** The plugin, with a stand-in agenthub that logs each call and answers every one. */
  async function load(name: string) {
    const dir = tmp();
    const fake = join(dir, "fake");
    writeFileSync(fake, `#!/bin/sh\nread -r input\necho "$1 $5 $input" >> "${dir}/calls"\necho notice\n`);
    chmodSync(fake, 0o755);
    const file = join(dir, name);
    writeFileSync(file, opencodePlugin(fake));
    const calls = () => {
      try {
        return readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map((l) => l.replace(/ \{.*"session_id":"(\w+)".*/, " $1"));
      } catch {
        return [];
      }
    };
    return { dir, calls, mod: await import(pathToFileURL(file).href) };
  }
  const settle = () => new Promise((r) => setTimeout(r, 300));

  it("leaves them off the hub in OpenCode 1: no notices, no presence, no waiter", async () => {
    const { dir, calls, mod } = await load("one.js");
    let lookups = 0;
    const get = async ({ path }: { path: { id: string } }) => {
      lookups++;
      // As the SDK does for a session it can't find: an error, no data.
      if (path.id === "gone") return { error: { name: "NotFoundError" } };
      return { data: { id: path.id, ...(path.id === "child" ? { parentID: "main" } : {}) } };
    };
    const hooks = await mod.AgentHub({ directory: dir, client: { session: { get, promptAsync: async () => {} } } });
    const output = { message: { id: "m" }, parts: [] as unknown[] };
    await hooks["chat.message"]({ sessionID: "child", messageID: "m" }, output);
    const tool = { output: "ok" };
    await hooks["tool.execute.after"]({ sessionID: "child" }, tool);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "child" } } });
    await hooks.event({ event: { type: "session.deleted", properties: { info: { id: "child", parentID: "main" } } } });
    await settle();
    expect(output.parts).toEqual([]);
    expect(tool.output).toBe("ok");
    expect(calls()).toEqual([]);
    expect(lookups).toBe(1);

    // The user's own sessions, and one it can't look up, work as before.
    for (const id of ["main", "gone"]) {
      const own = { message: { id: "m" }, parts: [] as unknown[] };
      await hooks["chat.message"]({ sessionID: id, messageID: "m" }, own);
      expect(own.parts).toHaveLength(1);
    }
    expect(calls()).toEqual(["notify session-start main", "notify session-start gone"]);
  });

  it("leaves them off the hub in OpenCode 2 too", async () => {
    const { dir, calls, mod } = await load("two.js");
    const hooks: Record<string, (e: Record<string, unknown>) => Promise<void>> = {};
    const ctx = {
      location: { directory: dir },
      session: {
        hook: async (n: string, fn: (e: Record<string, unknown>) => Promise<void>) => void (hooks[n] = fn),
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, ...(sessionID === "child" ? { parentID: "main" } : {}) }),
        synthetic: async () => {},
      },
      tool: { hook: async (n: string, fn: (e: Record<string, unknown>) => Promise<void>) => void (hooks[n] = fn) },
      event: {
        subscribe: async function* ({ signal }: { signal: AbortSignal }) {
          yield { type: "session.execution.succeeded", data: { sessionID: "child" } };
          await new Promise((r) => signal.addEventListener("abort", r));
        },
      },
    };
    const cleanup = await mod.default.setup(ctx);
    const event = { sessionID: "child", prompt: { text: "hi" } };
    await hooks.prompt!(event);
    const result = { content: [] as unknown[] };
    await hooks["execute.after"]!({ sessionID: "child", status: "completed", result });
    await settle();
    expect(event.prompt.text).toBe("hi");
    expect(result.content).toEqual([]);
    expect(calls()).toEqual([]);
    const own = { sessionID: "main", prompt: { text: "hi" } };
    await hooks.prompt!(own);
    expect(own.prompt.text).toContain("notice");
    cleanup();
  });
});

describe("OpenCode 2 plugin's wake", () => {
  it("sends what `agenthub wait` prints with ctx.session.synthetic after a finished run", async () => {
    const dir = tmp();
    const file = join(dir, "agenthub2.js");
    const fake = join(dir, "fake");
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\nif [ "$1" = wait ]; then echo "question from alice"; exit 2; fi\n');
    chmodSync(fake, 0o755);
    writeFileSync(file, opencodePlugin(fake));
    const sent: unknown[] = [];
    // An event stream that yields one finished run, one interrupted run, then waits.
    const events = [
      { type: "session.execution.succeeded", data: { sessionID: "ses_2" } },
      { type: "session.execution.interrupted", data: { sessionID: "ses_3" } },
    ];
    const ctx = {
      location: { directory: dir },
      session: { hook: async () => {}, synthetic: async (req: unknown) => void sent.push(req) },
      tool: { hook: async () => {} },
      event: {
        subscribe: async function* ({ signal }: { signal: AbortSignal }) {
          yield* events;
          await new Promise((r) => signal.addEventListener("abort", r));
        },
      },
    };
    const mod = (await import(pathToFileURL(file).href)) as { default: { setup: (c: unknown) => Promise<() => void> } };
    const cleanup = await mod.default.setup(ctx);
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    cleanup();
    expect(sent).toEqual([{ sessionID: "ses_2", text: "question from alice", description: "Agent Hub: new message", delivery: "queue", resume: true }]);
  });
});

describe("Amp plugin", () => {
  it("adds notices to prompts and tool results, keeps a turn going for a request, and wakes an idle thread", async () => {
    const dir = tmp();
    const fake = join(dir, "fake");
    // notify prints what each event would; the stop check blocks once; wait reports a message.
    writeFileSync(
      fake,
      `#!/bin/sh
input=$(cat)
case "$1 $5" in
  "notify session-start") echo "join with s-1" ;;
  "notify post-tool") echo "1 new message" ;;
  "notify stop") case "$input" in *'"status":"done"'*) [ -f "${dir}/blocked" ] || { touch "${dir}/blocked"; echo '{"decision":"block","reason":"question from alice"}'; } ;; esac ;;
  "wait "*) echo "review_request from bob"; exit 2 ;;
esac
`,
    );
    chmodSync(fake, 0o755);
    const file = join(dir, "agenthub.mjs");
    writeFileSync(file, ampPlugin(fake));
    expect(readFileSync(file, "utf8").startsWith(AMP_MARKER)).toBe(true);
    const handlers: Record<string, (e: unknown) => Promise<unknown>> = {};
    const appended: Array<{ id: string; msg: unknown; opts: unknown }> = [];
    const amp = {
      system: { workspaceRoot: pathToFileURL(dir).href },
      on: (name: string, h: (e: unknown) => Promise<unknown>) => (handlers[name] = h),
      threads: { get: (id: string) => ({ appendUserMessage: async (msg: unknown, opts: unknown) => void appended.push({ id, msg, opts }) }) },
      onDispose: () => {},
    };
    const mod = (await import(pathToFileURL(file).href)) as { default: (a: typeof amp) => void };
    mod.default(amp);
    const thread = { id: "T-1" };

    expect(await handlers["agent.start"]!({ thread })).toEqual({ message: { content: "join with s-1", display: false } });
    expect(await handlers["agent.start"]!({ thread })).toBeUndefined();
    expect(await handlers["tool.result"]!({ thread, status: "done", output: "ok" })).toEqual({ status: "done", output: "ok\n\n1 new message" });
    // A result that isn't text: the notice goes in as a steering message.
    expect(await handlers["tool.result"]!({ thread, status: "done", output: { files: [] } })).toBeUndefined();
    expect(appended.shift()).toEqual({ id: "T-1", msg: { type: "user-message", content: "1 new message" }, opts: { steer: true } });

    // A cancelled turn neither continues nor waits.
    expect(await handlers["agent.end"]!({ thread, status: "cancelled" })).toBeUndefined();
    // A request came in during the turn: keep going.
    expect(await handlers["agent.end"]!({ thread, status: "done" })).toEqual({ action: "continue", userMessage: "question from alice" });
    // Nothing waiting: go idle, and wake the thread when `agenthub wait` reports a message.
    expect(await handlers["agent.end"]!({ thread, status: "done" })).toBeUndefined();
    await expect.poll(() => appended.length).toBe(1);
    expect(appended[0]).toEqual({ id: "T-1", msg: { type: "user-message", content: "review_request from bob" }, opts: undefined });
  });
});

describe("Roo Code extension", () => {
  it("takes the command to run from the person's own settings, never from a repo's", () => {
    const { contributes } = JSON.parse(readFileSync(join(root, "..", "roo", "package.json"), "utf8")) as { contributes: { configuration: { properties: Record<string, { scope?: string }> } } };
    // VS Code ignores a machine setting in a workspace's .vscode/settings.json.
    expect(contributes.configuration.properties["agenthub.command"]?.scope).toBe("machine");
  });

  it("keeps a finished task going for a request, else wakes it when one arrives", async () => {
    const { connectRoo } = await import("../plugins/roo/src/bridge.js");
    const dir = tmp();
    const fake = join(dir, "fake");
    writeFileSync(
      fake,
      `#!/bin/sh
input=$(cat)
echo "$* $input" >> "${dir}/calls"
case "$1 $5" in
  "notify stop") case "$input" in *aborted*) ;; *) [ -f "${dir}/blocked" ] || { touch "${dir}/blocked"; echo '{"decision":"block","reason":"question from alice"}'; } ;; esac ;;
  "wait "*) echo "review_request from bob"; exit 2 ;;
esac
`,
    );
    chmodSync(fake, 0o755);
    const listeners: Record<string, (...a: unknown[]) => Promise<void> | void> = {};
    const sent: string[] = [];
    let stack = ["t1"];
    const api = {
      on: (e: string, fn: (...a: unknown[]) => void) => void (listeners[e] = fn),
      off: (e: string) => void delete listeners[e],
      sendMessage: async (m?: string) => void sent.push(m ?? ""),
      getCurrentTaskStack: () => stack,
    };
    const disconnect = connectRoo(api, { command: fake, cwd: () => dir });
    listeners.taskStarted!("t1");
    await listeners.taskCompleted!("t1");
    expect(sent).toEqual(["question from alice"]);
    await listeners.taskCompleted!("t1");
    expect(sent).toEqual(["question from alice", "review_request from bob"]);
    // A task that's no longer on top isn't sent anything.
    stack = ["t2"];
    await listeners.taskCompleted!("t1");
    expect(sent.length).toBe(2);
    await listeners.taskAborted!("t2");
    await disconnect();
    const calls = readFileSync(join(dir, "calls"), "utf8");
    expect(calls).toContain("notify --format roo --event stop");
    expect(calls).toContain("notify --format roo --event session-end");
    expect(calls).not.toContain("session_id");
    expect(listeners.taskCompleted).toBeUndefined();
  });
});
