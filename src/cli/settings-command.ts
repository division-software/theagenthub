/**
 * `agenthub settings`: shows and sets the machine's Agent Hub settings in config.json (waking, what a woken agent
 * does, joining at session start, and directives), for every repo or with --project for the repo you're in; and
 * whether this machine's CLI updates itself and its launcher allows folder sessions, which have no --project.
 * `agenthub wake`, `agenthub autojoin` and `agenthub directives` forward here for one more release.
 */
import { commandHelp } from "./help.js";
import { actSetting, wakeSetting } from "./wait.js";
import { autoUpdateSetting, autojoinSetting, directivesSetting, projectKey, readSettings, settingsProblem, writeSettings, type CliSettings, type WakeSetting } from "./settings.js";

export interface SettingsIO {
  env: NodeJS.ProcessEnv;
  /** The origin remote of the repo it runs in, if any. */
  origin?: string | undefined;
  out: (line: string) => void;
  err: (line: string) => void;
}

type Source = "env" | "project" | "user" | "machine" | "default";

interface Setting {
  values: string[];
  /** The environment variable that wins over it, if any. */
  envName?: string;
  /** Its value for every repo, and its per-repo values, in config.json. */
  field?: "wake" | "wake_act" | "autojoin" | "directives";
  projects?: "wake_projects" | "wake_act_projects" | "autojoin_projects" | "directives_projects";
  /** For a setting of this machine's, without --project: writes `value` into the settings. */
  set?: (s: CliSettings, value: string) => CliSettings;
  /** What applies here, and where it comes from. */
  current: (env: NodeJS.ProcessEnv, origin?: string) => { value: string; from: Source };
  describe: (value: string) => string;
  /** What setting `value` does, `where` being "in <repo>" or "in every repo without its own setting". */
  done: (value: string, where: string) => string;
}

const SETTINGS: Record<string, Setting> = {
  wake: {
    values: ["on", "off", "all"],
    envName: "AGENTHUB_WAKE",
    field: "wake",
    projects: "wake_projects",
    current: (env, origin) => {
      const s = wakeSetting(env, origin);
      return { value: s.mode === "requests" ? "on" : s.mode, from: s.from };
    },
    describe: (v) =>
      v === "off" ? "off: idle agents aren't woken" : v === "all" ? "all: idle agents are woken for every message, fyi too" : "on: idle agents are woken for requests and replies, not fyi",
    done: (v, where) =>
      v === "off"
        ? `Idle agents won't be woken for hub messages ${where}. They still see them on their next turn.`
        : `Idle agents will be woken for ${v === "all" ? "every hub message, fyi too" : "requests and replies"} ${where}, in Claude Code, OpenCode, Amp, pi, Roo Code and Kimi Code (kimi web).`,
  },
  "wake-act": {
    values: ["ask", "auto"],
    envName: "AGENTHUB_WAKE_ACT",
    field: "wake_act",
    projects: "wake_act_projects",
    current: (env, origin) => {
      const s = actSetting(env, origin);
      return { value: s.mode, from: s.from };
    },
    describe: (v) => (v === "ask" ? "ask: a woken agent tells you what came in and asks before acting on it" : "auto: a woken agent handles messages by itself, within the Agent Hub rules"),
    done: (v, where) =>
      v === "ask"
        ? `A woken agent will tell you what came in and ask before acting on it, ${where}. This also applies when a Stop hook keeps a turn going for a new message.`
        : `A woken agent will handle hub messages by itself, within the Agent Hub rules, ${where}. Handoffs and anything that runs commands, pushes or merges still wait for you.`,
  },
  autojoin: {
    values: ["on", "off"],
    envName: "AGENTHUB_AUTOJOIN",
    field: "autojoin",
    projects: "autojoin_projects",
    current: (env, origin) => {
      const s = autojoinSetting(env, origin);
      return { value: s.on ? "on" : "off", from: s.from };
    },
    describe: (v) => (v === "on" ? "on: sessions join the project when they start" : "off: the agent joins the project itself when asked to"),
    done: (v, where) =>
      v === "on" ? `Sessions will join the project when they start, ${where}.` : `Sessions won't join the project by themselves ${where}; the agent is asked to call join_project.`,
  },
  directives: {
    values: ["on", "off"],
    envName: "AGENTHUB_DIRECTIVES",
    field: "directives",
    projects: "directives_projects",
    current: (env, origin) => {
      const s = directivesSetting(env, origin);
      return { value: s.on ? "on" : "off", from: s.from };
    },
    describe: (v) => (v === "on" ? "on: your sessions take your own instructions from your orchestrator" : "off: your sessions leave directives queued"),
    done: (v, where) =>
      v === "on"
        ? `Your sessions will take your own instructions from your orchestrator ${where}.`
        : `Your sessions will leave directives queued ${where}; they expire after a day.`,
  },
  "auto-update": {
    values: ["on", "off"],
    envName: "AGENTHUB_AUTO_UPDATE",
    current: (env) => {
      const s = autoUpdateSetting(env);
      return { value: s.on ? "on" : "off", from: s.from };
    },
    set: (s, v) => ({ ...s, auto_update: v as "on" | "off" }),
    describe: (v) =>
      v === "on" ? "on: this CLI updates itself in the background when a newer release is out" : "off: a session-start line says when a newer release is out; agenthub update installs it",
    done: (v) =>
      v === "on"
        ? "This CLI will update itself in the background when a session starts and a newer release is out, in every harness that runs agenthub notify (the default). The log is update.log in ~/.config/agenthub/cache. A CLI installed with npm can't replace itself: update it with npm install -g @theagenthub/cli@latest."
        : "This CLI won't update itself. A session-start line says when a newer release is out; agenthub update installs it.",
  },
  "folder-sessions": {
    values: ["on", "off"],
    current: (env) => {
      const v = readSettings(env).launch?.allow_folders;
      return { value: v === true ? "on" : "off", from: v === undefined ? "default" : "machine" };
    },
    set: (s, v) => ({ ...s, launch: { ...s.launch, allow_folders: v === "on" } }),
    describe: (v) =>
      v === "on" ? "on: your orchestrator can start sessions in any folder on this machine, through agenthub launcher" : "off: your orchestrator starts sessions only in worktrees of your projects here",
    done: (v) =>
      v === "on"
        ? "Your orchestrator can now start sessions in any folder on this machine, through agenthub launcher. Restart agenthub launcher (or run agenthub launcher install again) for it to take effect."
        : "Your orchestrator can no longer start sessions in folders on this machine. Restart agenthub launcher (or run agenthub launcher install again) for it to take effect.",
  },
};

const NAME_WIDTH = Math.max(...Object.keys(SETTINGS).map((n) => n.length)) + 2;

function usage(io: SettingsIO): number {
  io.err(commandHelp("settings")!);
  return 2;
}

/** Says so when config.json can't be read: there's nothing to show, and a change would overwrite it. */
function unreadable(io: SettingsIO): boolean {
  const problem = settingsProblem(io.env);
  if (problem) io.err(problem);
  return problem !== undefined;
}

/** `agenthub settings [<name> [<value>]] [--project]`. Returns the exit code. */
export function settingsCommand(argv: string[], io: SettingsIO): number {
  if (unreadable(io)) return 1;
  const perProject = argv.includes("--project");
  const args = argv.filter((a) => a !== "--project");
  const key = io.origin ? projectKey(io.origin) : undefined;
  const sources = (envName: string | undefined): Record<Source, string> => ({
    env: ` (from ${envName})`,
    project: ` (this repo's setting, ${key})`,
    user: " (your setting for every repo)",
    machine: " (this machine's setting)",
    default: " (the default)",
  });

  const row = (name: string, s: Setting) => {
    const { value, from } = s.current(io.env, io.origin);
    return `${name.padEnd(NAME_WIDTH)}${s.describe(value)}${sources(s.envName)[from]}`;
  };
  if (args.length === 0) {
    for (const [name, s] of Object.entries(SETTINGS)) io.out(row(name, s));
    return 0;
  }

  const [name, value] = args;
  const s = name !== undefined && Object.hasOwn(SETTINGS, name) ? SETTINGS[name] : undefined;
  // Just a name: that setting's row. --project needs a value.
  if (s && args.length === 1 && !perProject && !argv.some((a) => a.startsWith("-"))) {
    io.out(row(name!, s));
    return 0;
  }
  if (!s || args.length !== 2 || value === undefined || argv.some((a) => a.startsWith("-") && a !== "--project")) return usage(io);
  if (!(s.values.includes(value) || (value === "default" && perProject))) return usage(io);

  const settings = readSettings(io.env);
  // This machine's own: no --project.
  if (s.set) {
    if (perProject) return usage(io);
    writeSettings(s.set(settings, value), io.env);
    io.out(s.done(value, ""));
    if (s.envName && io.env[s.envName] !== undefined) io.out(`${s.envName}=${io.env[s.envName]} is set in this shell and wins over this setting.`);
    return 0;
  }
  if (perProject) {
    if (!key) {
      io.err("Not in a git repo with an origin remote; run it in the repo, or leave out --project.");
      return 1;
    }
    const projects: Record<string, string> = { ...settings[s.projects!] };
    if (value === "default") delete projects[key];
    else projects[key] = value;
    writeSettings({ ...settings, [s.projects!]: projects } as CliSettings, io.env);
  } else writeSettings({ ...settings, [s.field!]: value } as CliSettings, io.env);

  if (value === "default") {
    const noEnv = { ...io.env, [s.envName!]: undefined };
    io.out(`${key} now follows your setting for every repo: ${s.describe(s.current(noEnv, io.origin).value)}.`);
    return 0;
  }
  io.out(s.done(value, perProject ? `in ${key}` : "in every repo without its own setting"));
  if (s.envName && io.env[s.envName] !== undefined) io.out(`${s.envName}=${io.env[s.envName]} is set in this shell and wins over this setting.`);
  return 0;
}

/**
 * `agenthub wake|autojoin|directives`, the names before `agenthub settings`. For one more release they parse their
 * arguments and print exactly as before (the first argument that isn't --project is the value, the rest is ignored;
 * `directives` has no --project), after a line on stderr naming the `agenthub settings` command to use instead.
 */
export function legacySettings(old: "wake" | "autojoin" | "directives", argv: string[], io: SettingsIO): number {
  const perProject = old !== "directives" && argv.includes("--project");
  const value = old === "directives" ? argv[0] : argv.filter((a) => a !== "--project")[0];
  const valid =
    value === undefined ||
    (old === "wake" ? ["on", "off", "all", "ask", "auto"] : ["on", "off"]).includes(value) ||
    (value === "default" && perProject);
  const project = perProject ? ["--project"] : [];
  const instead =
    !valid || value === undefined ? "agenthub settings"
    : old !== "wake" ? `agenthub settings ${[old, value, ...project].join(" ")}`
    : value === "default" ? "agenthub settings wake default --project and agenthub settings wake-act default --project"
    : `agenthub settings ${[value === "ask" || value === "auto" ? "wake-act" : "wake", value, ...project].join(" ")}`;
  io.err(`agenthub ${old} is now ${instead}; this name goes away in the next release`);
  if (!valid) {
    io.err(commandHelp(old)!);
    return 2;
  }
  if (unreadable(io)) return 1;
  const key = io.origin ? projectKey(io.origin) : undefined;
  if (value !== undefined && perProject && !key) {
    io.err("Not in a git repo with an origin remote; run it in the repo, or leave out --project.");
    return 1;
  }
  return old === "directives" ? legacyDirectives(value as "on" | "off" | undefined, key, io)
    : old === "autojoin" ? legacyAutojoin(value, perProject, key, io)
    : legacyWake(value, perProject, key, io);
}

function legacyDirectives(value: "on" | "off" | undefined, key: string | undefined, io: SettingsIO): number {
  if (value === undefined) {
    const s = directivesSetting(io.env, io.origin);
    const from = { env: " (from AGENTHUB_DIRECTIVES)", project: ` (this repo's setting, ${key})`, user: " (your setting)", default: " (the default)" }[s.from];
    io.out(s.on ? `on: your sessions here take your own instructions from your orchestrator${from}` : `off: your sessions here leave directives queued${from}`);
    return 0;
  }
  writeSettings({ ...readSettings(io.env), directives: value }, io.env);
  io.out(value === "on" ? "Directives on: your sessions on this machine take your own instructions from your orchestrator." : "Directives off: your sessions on this machine leave directives queued; they expire after a day.");
  return 0;
}

function legacyAutojoin(value: string | undefined, perProject: boolean, key: string | undefined, io: SettingsIO): number {
  const describe = (on: boolean) => (on ? "on: sessions join the project when they start" : "off: the agent joins the project itself when asked to");
  const sources = { env: " (from AGENTHUB_AUTOJOIN)", project: ` (this repo's setting, ${key})`, user: " (your setting for every repo)", default: " (the default)" };
  if (value === undefined) {
    const s = autojoinSetting(io.env, io.origin);
    io.out(describe(s.on) + sources[s.from]);
    return 0;
  }
  const settings = readSettings(io.env);
  if (perProject) {
    const projects = { ...settings.autojoin_projects };
    if (value === "default") delete projects[key!];
    else projects[key!] = value as "on" | "off";
    writeSettings({ ...settings, autojoin_projects: projects }, io.env);
  } else writeSettings({ ...settings, autojoin: value as "on" | "off" }, io.env);
  const where = perProject ? `in ${key}` : "in every repo without its own setting";
  if (value === "default") io.out(`${key} now follows your setting for every repo: ${describe(autojoinSetting({ ...io.env, AGENTHUB_AUTOJOIN: undefined }, io.origin).on)}.`);
  else io.out(value === "on" ? `Sessions will join the project when they start, ${where}.` : `Sessions won't join the project by themselves ${where}; the agent is asked to call join_project.`);
  if (value !== "default" && io.env.AGENTHUB_AUTOJOIN !== undefined) io.out(`AGENTHUB_AUTOJOIN=${io.env.AGENTHUB_AUTOJOIN} is set in this shell and wins over this setting.`);
  return 0;
}

function legacyWake(value: string | undefined, perProject: boolean, key: string | undefined, io: SettingsIO): number {
  const describe = (mode: string) =>
    mode === "off" ? "off: idle agents aren't woken" : mode === "all" ? "all: idle agents are woken for every message, fyi too" : "on: idle agents are woken for requests and replies, not fyi";
  const describeAct = (mode: string) =>
    mode === "ask" ? "ask: a woken agent tells you what came in and asks before acting on it" : "auto: a woken agent handles messages by itself, within the Agent Hub rules";
  const sources = (name: string) => ({ env: ` (from ${name})`, project: ` (this repo's setting, ${key})`, user: " (your setting for every repo)", default: " (the default)" });
  const noEnv = { ...io.env, AGENTHUB_WAKE: undefined, AGENTHUB_WAKE_ACT: undefined } as NodeJS.ProcessEnv;
  if (value === undefined) {
    const wake = wakeSetting(io.env, io.origin);
    const act = actSetting(io.env, io.origin);
    io.out(describe(wake.mode) + sources("AGENTHUB_WAKE")[wake.from]);
    io.out(describeAct(act.mode) + sources("AGENTHUB_WAKE_ACT")[act.from]);
    return 0;
  }
  const isAct = value === "ask" || value === "auto";
  const settings = readSettings(io.env);
  if (perProject) {
    const projects = { ...settings.wake_projects };
    const actProjects = { ...settings.wake_act_projects };
    if (value === "default") {
      delete projects[key!];
      delete actProjects[key!];
    } else if (isAct) actProjects[key!] = value;
    else projects[key!] = value as WakeSetting;
    writeSettings({ ...settings, wake_projects: projects, wake_act_projects: actProjects }, io.env);
  } else if (isAct) {
    writeSettings({ ...settings, wake_act: value }, io.env);
  } else {
    writeSettings({ ...settings, wake: value as WakeSetting }, io.env);
  }
  const where = perProject ? `in ${key}` : "in every repo without its own setting";
  if (value === "default") {
    io.out(`${key} now follows your settings for every repo:`);
    io.out(`  ${describe(wakeSetting(noEnv, io.origin).mode)}`);
    io.out(`  ${describeAct(actSetting(noEnv, io.origin).mode)}`);
  } else if (value === "ask") io.out(`A woken agent will tell you what came in and ask before acting on it, ${where}. This also applies when a Stop hook keeps a turn going for a new message.`);
  else if (value === "auto") io.out(`A woken agent will handle hub messages by itself, within the Agent Hub rules, ${where}. Handoffs and anything that runs commands, pushes or merges still wait for you.`);
  else if (value === "off") io.out(`Idle agents won't be woken for hub messages ${where}. They still see them on their next turn.`);
  else io.out(`Idle agents will be woken for ${value === "all" ? "every hub message, fyi too" : "requests and replies"} ${where}, in Claude Code, OpenCode, Amp, pi, Roo Code and Kimi Code (kimi web).`);
  const envName = isAct ? "AGENTHUB_WAKE_ACT" : "AGENTHUB_WAKE";
  if (value !== "default" && io.env[envName] !== undefined) io.out(`${envName}=${io.env[envName]} is set in this shell and wins over this setting.`);
  return 0;
}
