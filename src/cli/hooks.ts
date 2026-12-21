import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AMP_MARKER, ampPlugin } from "./amp-plugin.js";
import { kimiHome } from "./kimi.js";
import { OPENCODE_MARKER, opencodePlugin } from "./opencode-plugin.js";

/**
 * Writes the hook entries that call `agenthub notify`, keeping everything else in the file.
 *
 * - Claude Code, Codex, Qwen Code and Gemini CLI share one layout:
 *   `hooks.<Event>[] = {matcher?, hooks: [command]}`, in a settings file we merge into.
 *   Factory Droid's `hooks.json` has the same events at the top level, without `hooks`.
 * - Copilot CLI reads every `*.json` in its hooks directory, so we own `agenthub.json` there.
 *   Copilot and Cursor have a flat layout (`hooks.<event>[] = command`) with camelCase events.
 * - Antigravity's `hooks.json` holds named hooks, so we own the `agenthub` entry.
 * - Kimi Code keeps `[[hooks]]` in its TOML config; we own a marked block of them.
 * - Goose loads hooks from plugins, so we write a small `agenthub` plugin.
 * - Crush has only `PreToolUse`, flat under `hooks` in `crush.json`.
 * - OpenCode has plugins instead of command hooks; we write `plugins/agenthub.js`.
 * - So has Amp; we write `plugins/agenthub.ts`, which also wakes an idle thread.
 * - Claude Code also gets a second Stop hook, `agenthub wait`, run in the background with
 *   `asyncRewake`: it wakes the idle session when a hub message arrives.
 *
 * Every harness but Claude Code and Codex passes `--event`, so notify needn't know its event names.
 * A harness gets only the events whose output it reads: an inbox read marks messages as seen.
 */

export const HARNESSES = ["claude-code", "codex", "copilot", "opencode", "droid", "gemini", "qwen", "cursor", "antigravity", "kimi", "goose", "amp", "crush"] as const;
export type Harness = (typeof HARNESSES)[number];
export type Scope = "user" | "project";

/** Harnesses whose hooks can only live in the user's config. */
export const USER_SCOPE_ONLY: ReadonlySet<Harness> = new Set(["kimi"]);

interface HookCommand {
  type?: "command";
  command: string;
  timeout?: number;
  timeoutSec?: number;
  asyncRewake?: boolean;
}
interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}
type GroupMap = Record<string, HookGroup[]>;
type FlatMap = Record<string, HookCommand[]>;

const EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"];

type Pairs = Array<[native: string, notify: string]>;
const CLAUDE_PAIRS: Pairs = [
  ["SessionStart", "session-start"],
  ["UserPromptSubmit", "prompt"],
  ["PostToolUse", "post-tool"],
  ["Stop", "stop"],
  ["SessionEnd", "session-end"],
];

/** Each harness's events, with the notify event each one is. */
const HARNESS_EVENTS: Partial<Record<Harness, Pairs>> = {
  copilot: [
    ["sessionStart", "session-start"],
    ["userPromptSubmitted", "prompt"],
    ["postToolUse", "post-tool"],
    ["agentStop", "stop"],
    ["sessionEnd", "session-end"],
  ],
  droid: CLAUDE_PAIRS,
  qwen: CLAUDE_PAIRS,
  gemini: [
    ["SessionStart", "session-start"],
    ["BeforeAgent", "prompt"],
    ["AfterTool", "post-tool"],
    ["AfterAgent", "stop"],
    ["SessionEnd", "session-end"],
  ],
  // beforeSubmitPrompt can't add context, so prompts are left out.
  cursor: [
    ["sessionStart", "session-start"],
    ["postToolUse", "post-tool"],
    ["stop", "stop"],
    ["sessionEnd", "session-end"],
  ],
  // PostToolUse can't add context; PreInvocation runs before each model call, so it stands in
  // for both prompts and tool calls. There's no session end.
  antigravity: [
    ["SessionStart", "session-start"],
    ["PreInvocation", "post-tool"],
    ["Stop", "stop"],
  ],
  // SessionStart and PostToolUse only observe; the first prompt gets the session-start notice.
  kimi: [
    ["UserPromptSubmit", "prompt"],
    ["Stop", "stop"],
    ["SessionEnd", "session-end"],
  ],
  // Crush has only PreToolUse; its first one in a session gets the session-start notice.
  crush: [["PreToolUse", "post-tool"]],
  // Goose hooks can't add context: Stop keeps a turn going for a request, and presence.
  goose: [
    ["Stop", "stop"],
    ["SessionEnd", "session-end"],
  ],
};

/** Seconds. `agenthub wait` gives up after 12 hours; Claude Code enforces an asyncRewake hook's timeout. */
export const WAIT_MAX_S = 12 * 3600;
export const WAIT_TIMEOUT_S = WAIT_MAX_S + 60;

/** Seconds. Codex caps SessionEnd hooks at 3; notify's own network timeout is 3 s too. */
const TIMEOUT_S: Record<"claude-code" | "codex", Partial<Record<string, number>>> = { "claude-code": {}, codex: { SessionEnd: 3 } };

export const KIMI_BEGIN = "# >>> agenthub hooks: agenthub hooks uninstall kimi removes this block >>>";
export const KIMI_END = "# <<< agenthub hooks <<<";
const GOOSE_PLUGIN = { name: "agenthub", version: "1.0.0", description: "Agent Hub: handle hub requests that arrive during a turn, and presence" };

export function hookFile(harness: Harness, scope: Scope, cwd: string, home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const user = scope === "user";
  const base = user ? home : cwd;
  switch (harness) {
    case "claude-code":
      return user ? join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json") : join(cwd, ".claude", "settings.local.json");
    case "codex":
      return join(user ? env.CODEX_HOME || join(home, ".codex") : join(cwd, ".codex"), "hooks.json");
    case "copilot":
      return user ? join(env.COPILOT_HOME || join(home, ".copilot"), "hooks", "agenthub.json") : join(cwd, ".github", "hooks", "agenthub.json");
    case "opencode":
      return user ? join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode", "plugins", "agenthub.js") : join(cwd, ".opencode", "plugins", "agenthub.js");
    case "droid":
      return join(base, ".factory", "hooks.json");
    case "gemini":
      return join(base, ".gemini", "settings.json");
    case "qwen":
      return join(base, ".qwen", "settings.json");
    case "cursor":
      return join(base, ".cursor", "hooks.json");
    case "antigravity":
      return user ? join(home, ".gemini", "config", "hooks.json") : join(cwd, ".agents", "hooks.json");
    case "kimi":
      return join(kimiHome(env, home), "config.toml");
    case "goose":
      return join(base, ".agents", "plugins", "agenthub", "hooks", "hooks.json");
    case "crush":
      // A repo's crush.json if it has one, else .crush.json.
      return user ? join(env.XDG_CONFIG_HOME || join(home, ".config"), "crush", "crush.json") : existsSync(join(cwd, "crush.json")) ? join(cwd, "crush.json") : join(cwd, ".crush.json");
    case "amp":
      return user ? join(env.XDG_CONFIG_HOME || join(home, ".config"), "amp", "plugins", "agenthub.ts") : join(cwd, ".amp", "plugins", "agenthub.ts");
  }
}

/**
 * The settings file where `agenthub hooks install` already put our hooks for Claude Code or Codex,
 * if any. The plugin's hooks call `notify --plugin` and `wait --plugin`, which step aside when
 * this finds one, so notices don't show twice. The plugin itself never reads a harness's config.
 */
export function cliHooksFile(harness: "claude-code" | "codex", cwd: string, home = homedir(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  const project = (harness === "claude-code" ? env.CLAUDE_PROJECT_DIR : undefined) || cwd;
  const files = [hookFile(harness, "user", project, home, env), hookFile(harness, "project", project, home, env)];
  if (harness === "claude-code") files.push(join(project, ".claude", "settings.json"));
  for (const f of files) {
    try {
      if (runsNotify(JSON.parse(readFileSync(f, "utf8")))) return f;
    } catch {
      /* not there, or not JSON, which the harness can't read either */
    }
  }
  return undefined;
}

/** Whether a settings file has a hook that runs `agenthub notify`; a mention elsewhere (a permission rule) isn't one. */
function runsNotify(config: { hooks?: unknown } | null): boolean {
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  return Object.values(config?.hooks ?? {})
    .flatMap(list)
    .flatMap((g) => list((g as HookGroup | null)?.hooks))
    .some((h) => /\bagenthub(?:\.js|\.exe)?"?\s+notify\b/i.test(String((h as HookCommand | null)?.command)));
}

// Matches `agenthub`, a path to it, `agenthub.js` and the Windows binary `agenthub.exe`, quoted or not.
const OURS = [/^(?:\S*[\\/])?agenthub(?:\.js|\.exe)?\s+(?:notify|wait)\b/i, /^"(?:[^"]*[\\/])?agenthub(?:\.js|\.exe)?"\s+(?:notify|wait)\b/i];
const isOurs = (h: HookCommand) => typeof h?.command === "string" && OURS.some((r) => r.test(h.command));

/** Returns the events (or, for OpenCode, the plugin hooks) that now call notify. */
export function installHooks(harness: Harness, file: string, command = "agenthub"): string[] {
  mkdirSync(dirname(file), { recursive: true });
  const notify = (event: string) => `${command} notify --format ${harness} --event ${event}`;
  const pairs = HARNESS_EVENTS[harness] ?? [];
  switch (harness) {
    case "opencode":
      writeFileSync(file, opencodePlugin(command));
      return ["chat.message", "tool.execute.after", "session.idle", "session.deleted"];
    case "amp":
      writeFileSync(file, ampPlugin(command));
      return ["agent.start", "tool.result", "agent.end"];
    case "copilot":
    case "cursor":
    case "crush": {
      const config = readJson<{ version?: number; hooks?: FlatMap }>(file);
      if (harness !== "crush") config.version = 1;
      const hooks = (config.hooks ??= {});
      for (const [event, notifyEvent] of pairs) {
        const kept = (hooks[event] ?? []).filter((h) => !isOurs(h));
        const entry: HookCommand = harness === "copilot" ? { type: "command", command: notify(notifyEvent), timeoutSec: 10 } : { command: notify(notifyEvent), timeout: 10 };
        hooks[event] = [...kept, entry];
      }
      writeJson(file, config);
      return pairs.map(([e]) => e);
    }
    case "antigravity": {
      const config = readJson<Record<string, unknown>>(file);
      config.agenthub = Object.fromEntries(pairs.map(([event, n]) => [event, [{ hooks: [{ type: "command", command: notify(n), timeout: 10 }] }]]));
      writeJson(file, config);
      return pairs.map(([e]) => e);
    }
    case "kimi": {
      const before = existsSync(file) ? stripKimi(readFileSync(file, "utf8")) : "";
      const block = [KIMI_BEGIN, ...pairs.flatMap(([event, n]) => ["[[hooks]]", `event = "${event}"`, `command = ${JSON.stringify(notify(n))}`, "timeout = 10", ""]), KIMI_END, ""].join("\n");
      writeFileSync(file, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${before ? "\n" : ""}${block}`);
      return pairs.map(([e]) => e);
    }
    case "goose": {
      const root = dirname(dirname(file));
      writeJson(join(root, "plugin.json"), GOOSE_PLUGIN);
      writeJson(file, { hooks: Object.fromEntries(pairs.map(([event, n]) => [event, [{ hooks: [{ type: "command", command: notify(n), timeout: 10 }] }]])) });
      return pairs.map(([e]) => e);
    }
    case "droid":
    case "gemini":
    case "qwen": {
      const config = readJson<Record<string, unknown>>(file);
      // Droid's hooks.json has the events at the top level; the others nest them under `hooks`.
      const hooks = (harness === "droid" ? config : ((config.hooks ??= {}) as Record<string, unknown>)) as GroupMap;
      // Gemini CLI and Qwen Code take timeouts in milliseconds.
      const timeout = harness === "droid" ? 10 : 10_000;
      for (const [event, n] of pairs) {
        hooks[event] = [...keepOthers(hooks[event]), { hooks: [{ type: "command", command: notify(n), timeout }] }];
      }
      writeJson(file, config);
      return pairs.map(([e]) => e);
    }
    case "claude-code":
    case "codex": {
      const config = readJson<{ hooks?: GroupMap }>(file);
      const hooks = (config.hooks ??= {});
      for (const event of EVENTS) {
        const entry: HookGroup = { hooks: [{ type: "command", command: `${command} notify --format ${harness}`, timeout: TIMEOUT_S[harness][event] ?? 10 }] };
        if (event === "PostToolUse" && harness === "claude-code") entry.matcher = "*";
        if (event === "Stop" && harness === "claude-code") {
          entry.hooks.push({ type: "command", command: `${command} wait --max ${WAIT_MAX_S}`, asyncRewake: true, timeout: WAIT_TIMEOUT_S });
        }
        hooks[event] = [...keepOthers(hooks[event]), entry];
      }
      writeJson(file, config);
      return EVENTS;
    }
  }
}

export function uninstallHooks(harness: Harness, file: string): boolean {
  if (!existsSync(file)) return false;
  switch (harness) {
    case "opencode":
      if (!readFileSync(file, "utf8").startsWith(OPENCODE_MARKER)) return false;
      rmSync(file);
      return true;
    case "amp":
      if (!readFileSync(file, "utf8").startsWith(AMP_MARKER)) return false;
      rmSync(file);
      return true;
    case "kimi": {
      const text = readFileSync(file, "utf8");
      const kept = stripKimi(text);
      if (kept === text) return false;
      writeFileSync(file, kept);
      return true;
    }
    case "goose": {
      const root = dirname(dirname(file));
      if (readJson<{ name?: string }>(join(root, "plugin.json")).name !== GOOSE_PLUGIN.name) return false;
      rmSync(root, { recursive: true, force: true });
      return true;
    }
    case "antigravity": {
      const config = readJson<Record<string, unknown>>(file);
      if (!("agenthub" in config)) return false;
      delete config.agenthub;
      writeJson(file, config);
      return true;
    }
    case "copilot":
    case "cursor":
    case "crush": {
      const config = readJson<{ version?: number; hooks?: FlatMap }>(file);
      if (!config.hooks) return false;
      let changed = false;
      for (const [event, entries] of Object.entries(config.hooks)) {
        const kept = entries.filter((h) => !isOurs(h));
        if (kept.length !== entries.length) changed = true;
        if (kept.length) config.hooks[event] = kept;
        else delete config.hooks[event];
      }
      if (!changed) return false;
      // Copilot's file is ours; if nothing else was added to it, remove it.
      const empty = !Object.keys(config.hooks).length && Object.keys(config).every((k) => k === "version" || k === "hooks");
      if (harness === "copilot" && empty) rmSync(file);
      else writeJson(file, config);
      return true;
    }
    default: {
      const config = readJson<Record<string, unknown>>(file);
      const hooks = (harness === "droid" ? config : config.hooks) as GroupMap | undefined;
      if (!hooks || typeof hooks !== "object") return false;
      let changed = false;
      for (const [event, groups] of Object.entries(hooks)) {
        if (!Array.isArray(groups)) continue;
        const kept = keepOthers(groups);
        if (kept.length !== groups.length || kept.some((g, i) => g.hooks.length !== groups[i]!.hooks.length)) changed = true;
        if (kept.length) hooks[event] = kept;
        else delete hooks[event];
      }
      if (changed) writeJson(file, config);
      return changed;
    }
  }
}

/** A matcher group list without our commands, dropping groups left empty. */
function keepOthers(groups: HookGroup[] | undefined): HookGroup[] {
  return (groups ?? []).map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length);
}

/** Kimi Code's config without our block. */
function stripKimi(text: string): string {
  const start = text.indexOf(KIMI_BEGIN);
  if (start < 0) return text;
  const end = text.indexOf(KIMI_END, start);
  const after = end < 0 ? "" : text.slice(end + KIMI_END.length).replace(/^\n/, "");
  return (text.slice(0, start).replace(/\n+$/, "\n") + after).replace(/^\n+$/, "");
}

function readJson<T>(file: string): T {
  return (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as T;
}
function writeJson(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
