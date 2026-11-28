import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

/**
 * `agenthub launcher install|uninstall`: runs the launcher in the background, from login, so a machine stays
 * connected without an open terminal. A LaunchAgent on macOS, a `systemd --user` service on Linux.
 *
 * The service runs `agenthub launcher --service`, which never waits for a browser sign-in: the launcher is signed in
 * at install time, with `agenthub login`'s sign-in when there is one, else in the person's terminal. If its sign-in
 * later stops working, it signs in again from `agenthub login`'s; when it can't, the launcher logs why and exits
 * cleanly, and the service doesn't restart it until it's installed again. A crash, or a dropped network, is restarted.
 */

export const LABEL = "app.theagenthub.launcher";
export const UNIT = "agenthub-launcher.service";

/** Environment the service keeps from the shell it was installed from, so it finds the harnesses and the hub. */
const KEPT_ENV = ["PATH", "AGENTHUB_HOME", "AGENTHUB_URL", "AGENTHUB_CREDENTIAL_STORE", "XDG_CONFIG_HOME", "AGENTHUB_DIRECTIVES"] as const;

export interface ServiceSpec {
  /** The command and its arguments; the first is an absolute path. */
  command: string[];
  env: Record<string, string>;
  /** macOS only: where its output goes. */
  logFile: string;
}

export interface ServiceDeps {
  platform?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Runs a command, returning its output; throws when it fails. */
  run?: (cmd: string, args: string[]) => string;
  uid?: number;
}

/**
 * The command that runs this same `agenthub`: the single-file binary itself, or node with this script and the
 * flags node was started with (so a development run through a loader works too).
 */
export function launcherCommand(sea: boolean, execPath = process.execPath, execArgv = process.execArgv, script = process.argv[1]): string[] {
  if (sea) return [execPath, "launcher", "--service"];
  if (!script) throw new Error("can't tell how this agenthub was started; install it with the installer or npm first");
  return [execPath, ...execArgv, script, "launcher", "--service"];
}

export function serviceSpec(command: string[], deps: ServiceDeps = {}): ServiceSpec {
  const env = deps.env ?? process.env;
  const kept: Record<string, string> = {};
  for (const k of KEPT_ENV) if (env[k]) kept[k] = env[k]!;
  return { command, env: kept, logFile: join(deps.home ?? homedir(), "Library", "Logs", "agenthub-launcher.log") };
}

function xml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}

/** A LaunchAgent: starts at login, and again after it fails, but not after a clean exit (a sign-in it can't do). */
export function launchdPlist(spec: ServiceSpec): string {
  const args = spec.command.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const env = Object.entries(spec.env)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(spec.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logFile)}</string>
</dict>
</plist>
`;
}

/** systemd quotes: each argument in double quotes, with `"`, `\` and `%` escaped. */
function sd(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

/** A `systemd --user` service: started at login (or boot, with lingering), restarted after it fails. */
export function systemdUnit(spec: ServiceSpec): string {
  const env = Object.entries(spec.env)
    .map(([k, v]) => `Environment=${sd(`${k}=${v}`)}`)
    .join("\n");
  return `[Unit]
Description=Agent Hub launcher: connects this machine to your orchestrator
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${spec.command.map(sd).join(" ")}
${env}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
}

function files(deps: ServiceDeps) {
  const home = deps.home ?? homedir();
  return {
    plist: join(home, "Library", "LaunchAgents", `${LABEL}.plist`),
    unit: join(home, ".config", "systemd", "user", UNIT),
  };
}

function runner(deps: ServiceDeps): (cmd: string, args: string[]) => string {
  return deps.run ?? ((cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 }).toString("utf8"));
}

/** Installs (or reinstalls) the service and starts it. Returns lines to show the person. */
export function installService(spec: ServiceSpec, deps: ServiceDeps = {}): string[] {
  const platform = deps.platform ?? process.platform;
  const run = runner(deps);
  const f = files(deps);
  if (platform === "darwin") {
    const domain = `gui/${deps.uid ?? userInfo().uid}`;
    mkdirSync(dirname(f.plist), { recursive: true });
    mkdirSync(dirname(spec.logFile), { recursive: true });
    try {
      run("launchctl", ["bootout", `${domain}/${LABEL}`]); // an older install, if any
    } catch {
      /* not loaded */
    }
    writeFileSync(f.plist, launchdPlist(spec));
    run("launchctl", ["bootstrap", domain, f.plist]);
    return [
      `Installed ${f.plist}: agenthub launcher now runs in the background, and starts again when you log in.`,
      `Its output goes to ${spec.logFile}. agenthub launcher status shows whether it runs; agenthub launcher uninstall removes it.`,
    ];
  }
  if (platform === "linux") {
    mkdirSync(dirname(f.unit), { recursive: true });
    writeFileSync(f.unit, systemdUnit(spec));
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", "--now", UNIT]);
    // Restarts it if it was already running, so a reinstall picks up the new command and environment.
    run("systemctl", ["--user", "restart", UNIT]);
    return [
      `Installed ${f.unit}: agenthub launcher now runs in the background, and starts again when you log in.`,
      `Its output goes to the journal: journalctl --user -u ${UNIT}. agenthub launcher status shows whether it runs; agenthub launcher uninstall removes it.`,
      `On a server you don't stay logged in to, run loginctl enable-linger ${userInfo().username} once, so it also runs while you're logged out and starts at boot.`,
    ];
  }
  throw new Error(`running the launcher in the background isn't supported on ${platform} yet; run agenthub launcher in a terminal instead`);
}

/** Stops and removes the service. The machine stays connected on the hub until `agenthub launcher logout`. */
export function uninstallService(deps: ServiceDeps = {}): string[] {
  const platform = deps.platform ?? process.platform;
  const run = runner(deps);
  const f = files(deps);
  if (platform === "darwin") {
    if (!existsSync(f.plist)) return ["The launcher isn't installed as a background service."];
    try {
      run("launchctl", ["bootout", `gui/${deps.uid ?? userInfo().uid}/${LABEL}`]);
    } catch {
      /* not loaded */
    }
    rmSync(f.plist, { force: true });
    return [`Removed ${f.plist}; the launcher no longer runs in the background. agenthub launcher logout also disconnects this machine on the hub.`];
  }
  if (platform === "linux") {
    if (!existsSync(f.unit)) return ["The launcher isn't installed as a background service."];
    try {
      run("systemctl", ["--user", "disable", "--now", UNIT]);
    } catch {
      /* not enabled */
    }
    rmSync(f.unit, { force: true });
    run("systemctl", ["--user", "daemon-reload"]);
    return [`Removed ${f.unit}; the launcher no longer runs in the background. agenthub launcher logout also disconnects this machine on the hub.`];
  }
  return ["The launcher isn't installed as a background service."];
}

/** One line about the background service, for `agenthub launcher status`. */
export function serviceStatus(deps: ServiceDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  const run = runner(deps);
  const f = files(deps);
  if (platform === "darwin") {
    if (!existsSync(f.plist)) return "background service: not installed (agenthub launcher install)";
    try {
      const out = run("launchctl", ["print", `gui/${deps.uid ?? userInfo().uid}/${LABEL}`]);
      const pid = /\bpid = (\d+)/.exec(out)?.[1];
      return pid ? `background service: running (pid ${pid})` : "background service: installed, not running (see ~/Library/Logs/agenthub-launcher.log)";
    } catch {
      return "background service: installed, not loaded (agenthub launcher install loads it again)";
    }
  }
  if (platform === "linux") {
    if (!existsSync(f.unit)) return "background service: not installed (agenthub launcher install)";
    try {
      return `background service: ${run("systemctl", ["--user", "is-active", UNIT]).trim()}`;
    } catch (err) {
      const out = (err as { stdout?: Buffer }).stdout?.toString().trim();
      return `background service: ${out || "not running"} (journalctl --user -u ${UNIT})`;
    }
  }
  return "background service: not supported on this OS";
}
