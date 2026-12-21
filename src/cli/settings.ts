import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRemote } from "../providers/registry.js";
import { writeFileAtomic } from "./files.js";
import { configDir } from "./paths.js";

export interface CliSettings {
  hub?: string;
  /** Whether idle agents are woken for hub messages (`agenthub settings wake`). */
  wake?: WakeSetting;
  /** Per-project overrides of `wake`, by `projectKey(origin)` (`agenthub settings wake … --project`). */
  wake_projects?: Record<string, WakeSetting>;
  /** Whether a woken or continued agent acts on hub messages by itself or asks the user first (`agenthub settings wake-act`). */
  wake_act?: ActSetting;
  /** Per-project overrides of `wake_act`, by `projectKey(origin)` (`agenthub settings wake-act … --project`). */
  wake_act_projects?: Record<string, ActSetting>;
  /** Whether a session's hooks join the project for it when it starts (`agenthub settings autojoin`). */
  autojoin?: "on" | "off";
  /** Per-project overrides of `autojoin`, by `projectKey(origin)` (`agenthub settings autojoin … --project`). */
  autojoin_projects?: Record<string, "on" | "off">;
  /** Whether this machine's sessions take directives, your own instructions sent through your orchestrator (`agenthub settings directives`). */
  directives?: "on" | "off";
  /** Per-project overrides of `directives`, by `projectKey(origin)` (`agenthub settings directives … --project`). */
  directives_projects?: Record<string, "on" | "off">;
  /** Whether this machine's CLI updates itself in the background when a newer release is out (`agenthub settings auto-update`). */
  auto_update?: "on" | "off";
  /**
   * This machine's limits for `agenthub launcher` workers. `allow_folders`: workers may run in any folder the
   * orchestrator names, not only in a worktree (`agenthub settings folder-sessions`).
   */
  launch?: { allow_edit?: boolean; max_workers?: number; workspace?: string; share_activity?: boolean; allow_folders?: boolean; remote_control?: boolean };
}

export type WakeSetting = "on" | "off" | "all";
export type ActSetting = "auto" | "ask";

/**
 * What applies while config.json can't be read: it may have turned any of these off, so nothing acts by itself until
 * it's fixed (`settingsProblem` tells the user).
 */
const UNREADABLE: CliSettings = {
  wake: "off",
  wake_act: "ask",
  autojoin: "off",
  directives: "off",
  auto_update: "off",
  launch: { allow_edit: false, share_activity: false, allow_folders: false, remote_control: false },
};

function loadSettings(env: NodeJS.ProcessEnv): { settings: CliSettings; problem?: string } {
  const file = join(configDir(env), "config.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { settings: {} };
    return { settings: UNREADABLE, problem: `${file} can't be read (${(err as Error).message})` };
  }
  try {
    // Some Windows editors start a file with a byte-order mark.
    const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { settings: parsed as CliSettings };
    return { settings: UNREADABLE, problem: `${file} isn't valid JSON: it should hold one object, { ... }` };
  } catch (err) {
    return { settings: UNREADABLE, problem: `${file} isn't valid JSON (${(err as Error).message})` };
  }
}

export function readSettings(env: NodeJS.ProcessEnv = process.env): CliSettings {
  return loadSettings(env).settings;
}

/** What's wrong with config.json, or undefined when it's fine or not there. */
export function settingsProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { problem } = loadSettings(env);
  return problem && `${problem}. Fix the file, or delete it to start over; until then waking, directives, auto-join and auto-update are off.`;
}

/** Throws, and leaves the file alone, when the one there can't be read: writing would lose what it holds. */
export function writeSettings(s: CliSettings, env: NodeJS.ProcessEnv = process.env): void {
  const problem = settingsProblem(env);
  if (problem) throw new Error(problem);
  const dir = configDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(dir, "config.json"), JSON.stringify(s, null, 2) + "\n");
}

/**
 * Whether a session's hooks join the project for it when it starts, and where that comes from: AGENTHUB_AUTOJOIN
 * (0/off/false turns it off), else this repo's setting, else your setting for every repo, else on.
 */
export function autojoinSetting(env: NodeJS.ProcessEnv, origin?: string): { on: boolean; from: "env" | "project" | "user" | "default" } {
  const settings = readSettings(env);
  const key = origin ? projectKey(origin) : undefined;
  const project = key ? settings.autojoin_projects?.[key] : undefined;
  const [raw, from] =
    env.AGENTHUB_AUTOJOIN !== undefined ? [env.AGENTHUB_AUTOJOIN, "env" as const]
    : project ? [project, "project" as const]
    : settings.autojoin ? [settings.autojoin, "user" as const]
    : ["on", "default" as const];
  return { on: !["0", "false", "off", "no"].includes(raw.trim().toLowerCase()), from };
}

/**
 * Whether this machine's sessions take directives, and where that comes from: AGENTHUB_DIRECTIVES (0/off/false turns
 * them off), else this repo's setting, else your setting for every repo, else on.
 */
export function directivesSetting(env: NodeJS.ProcessEnv, origin?: string): { on: boolean; from: "env" | "project" | "user" | "default" } {
  const settings = readSettings(env);
  const key = origin ? projectKey(origin) : undefined;
  const project = key ? settings.directives_projects?.[key] : undefined;
  const [raw, from] =
    env.AGENTHUB_DIRECTIVES !== undefined ? [env.AGENTHUB_DIRECTIVES, "env" as const]
    : project ? [project, "project" as const]
    : settings.directives ? [settings.directives, "user" as const]
    : ["on", "default" as const];
  return { on: !["0", "false", "off", "no"].includes(raw.trim().toLowerCase()), from };
}

/**
 * Whether this machine's CLI updates itself in the background, and where that comes from: AGENTHUB_AUTO_UPDATE
 * (0/off/false/no turns it off, anything else on), else this machine's setting, else on. It's this machine's, never a repo's.
 */
export function autoUpdateSetting(env: NodeJS.ProcessEnv): { on: boolean; from: "env" | "machine" | "default" } {
  const raw = env.AGENTHUB_AUTO_UPDATE?.trim().toLowerCase();
  if (raw) return { on: !["0", "off", "false", "no"].includes(raw), from: "env" };
  const s = readSettings(env).auto_update;
  return s ? { on: s === "on", from: "machine" } : { on: true, from: "default" };
}

/** A repo's remote as `host/owner/repo`, the same for its SSH and HTTPS URLs. */
export function projectKey(origin: string): string | undefined {
  try {
    const { host, path } = parseRemote(origin);
    const p = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
    return p ? `${host}/${p}` : undefined;
  } catch {
    return undefined;
  }
}

/** `$AGENTHUB_URL`, else the hub from `agenthub login`. */
export function hubUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.AGENTHUB_URL ?? readSettings(env).hub;
  return raw?.replace(/\/+$/, "");
}
