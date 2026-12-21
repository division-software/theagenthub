#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { credentialStore } from "./credentials.js";
import { HARNESSES, USER_SCOPE_ONLY, hookFile, installHooks, uninstallHooks, type Harness, type Scope } from "./hooks.js";
import { login } from "./login.js";
import { notifyHook, type NotifyEvent, type NotifyFormat } from "./notify.js";
import { commandHelp, overview } from "./help.js";
import { hubUrl, readSettings, settingsProblem, writeSettings } from "./settings.js";

/** Set by the single-binary build; from package.json otherwise. */
declare const AGENTHUB_VERSION: string | undefined;
/** True in the single-file build, which can replace itself; the npm bundle has the version but not this. */
declare const AGENTHUB_SEA: boolean | undefined;

function version(): string {
  if (typeof AGENTHUB_VERSION === "string") return AGENTHUB_VERSION;
  try {
    return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}


function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

/** How long a hook waits for the harness to start sending its payload, and for the rest once some has come. */
const STDIN_START_MS = 500;
const STDIN_REST_MS = 2000;

/**
 * The hook's JSON payload, or undefined when there's none. Rejects when only part of it came in time: without the
 * session's name in it, a hook would act for the person's latest agent, which may be another session's.
 */
async function readStdin(): Promise<Record<string, unknown> | undefined> {
  if (process.stdin.isTTY) return undefined;
  return new Promise((resolve, reject) => {
    let data = "";
    const parsed = () => {
      try {
        return JSON.parse(data) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    };
    const finish = (payload: Record<string, unknown> | undefined) => {
      clearTimeout(timer);
      process.stdin.pause();
      resolve(payload);
    };
    let timer = setTimeout(() => {
      // All of it may be here, from a harness that leaves stdin open.
      const payload = parsed();
      if (payload || !data.trim()) return finish(payload);
      timer = setTimeout(() => {
        const late = parsed();
        if (late) finish(late);
        else reject(new Error("the hook's payload didn't arrive in time"));
      }, STDIN_REST_MS);
    }, STDIN_START_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => finish(parsed()));
    process.stdin.on("error", () => finish(undefined));
  });
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const cmd = args.shift();

  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    const topic = cmd === "help" ? args[0] : undefined;
    if (!topic) {
      console.log(overview());
      return 0;
    }
    const text = commandHelp(topic);
    if (!text) {
      console.error(`agenthub: no command "${topic}". Run agenthub help for the list.`);
      return 2;
    }
    console.log(text);
    return 0;
  }
  if (commandHelp(cmd) && (args.includes("--help") || args.includes("-h"))) {
    console.log(commandHelp(cmd));
    return 0;
  }

  if (cmd === "--version" || cmd === "version") {
    console.log(version());
    return 0;
  }

  if (cmd === "notify") {
    // Hooks must never fail the host agent: exit 0 unless a Stop hook asks to keep going.
    try {
      const format = (flag(args, "--format") ?? "text") as NotifyFormat;
      const event = flag(args, "--event") as NotifyEvent | undefined;
      const payload = await readStdin();
      // From the Claude Code or Codex plugin: step aside for hooks `agenthub hooks install` wrote.
      if (args.includes("--plugin") && (format === "claude-code" || format === "codex")) {
        const { cliHooksFile } = await import("./hooks.js");
        const file = cliHooksFile(format, process.cwd());
        if (file) {
          if (event === "session-start" || payload?.hook_event_name === "SessionStart")
            process.stdout.write(
              `Agent Hub: ${file} also runs agenthub notify, so the agenthub plugin's hooks stay out of the way. To use only the plugin, ask the user to run \`agenthub hooks uninstall ${format}\` (with --scope project for a repo's settings).\n`,
            );
          return 0;
        }
      }
      const { startKeepalive } = await import("./keepalive.js");
      const { startBackgroundUpdate } = await import("./update.js");
      // Only the single-file build can replace itself.
      const startUpdate = typeof AGENTHUB_SEA === "boolean" && AGENTHUB_SEA ? () => startBackgroundUpdate() : undefined;
      const out = await notifyHook({ format, event, payload }, { store: credentialStore(), version: version(), startedAt: Date.now() - process.uptime() * 1000, startKeepalive: (t) => startKeepalive(t), startUpdate });
      if (out.stdout) process.stdout.write(out.stdout + "\n");
      if (out.stderr) process.stderr.write(out.stderr + "\n");
      // Only Kimi Code's Stop hook exits 2, to keep the turn going.
      return out.code ?? 0;
    } catch {
      /* stay silent */
    }
    return 0;
  }

  if (cmd === "keepalive") {
    // Started detached by `agenthub notify`, with its target in the environment.
    try {
      const raw = process.env.AGENTHUB_KEEPALIVE_TARGET;
      if (!raw) {
        console.error("agenthub keepalive is started by the hooks; there's no need to run it yourself.");
        return 0;
      }
      const { keepalive } = await import("./keepalive.js");
      await keepalive(JSON.parse(raw), { store: credentialStore() });
    } catch {
      /* stay quiet */
    }
    return 0;
  }

  // A broken config.json: the hooks above say so at session start, `settings` by itself.
  if (cmd !== "wait" && cmd !== "settings" && commandHelp(cmd)) {
    const problem = settingsProblem();
    if (problem) console.error(problem);
    // Its last step saves the hub there, so don't start a sign-in that can't finish.
    if (problem && cmd === "login") return 1;
  }

  if (cmd === "watch") {
    const json = args.includes("--json");
    const agentName = flag(args, "--agent");
    const { watch } = await import("./watch.js");
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    process.once("SIGTERM", () => ac.abort());
    return watch({ json, agentName, signal: ac.signal }, { store: credentialStore(), write: (l) => console.log(l) });
  }

  if (cmd === "feedback") {
    const issue = args.includes("--issue");
    const message = args.filter((a) => a !== "--issue").join(" ").trim();
    if (!message) {
      console.error(commandHelp("feedback"));
      return 2;
    }
    const hub = hubUrl();
    if (!hub) {
      console.error("No hub configured. Run agenthub login --hub <url> first.");
      return 1;
    }
    console.error(`agenthub feedback moved to ${hub}/dashboard/feedback, on an up-to-date hub with sign-in; this command goes away in the next release`);
    const { accessToken } = await import("./session.js");
    const token = await accessToken(hub, { store: credentialStore() });
    if (!token) {
      console.error(`Not signed in. Run agenthub login --hub ${hub}.`);
      return 1;
    }
    const res = await fetch(`${hub}/api/feedback`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: issue ? "issue" : "feedback", message, details: { version: `agenthub ${version()}`, os: `${process.platform} ${process.arch}` } }),
    });
    const body = (await res.json().catch(() => ({}))) as { feedback_id?: string; message?: string };
    if (!res.ok) {
      console.error(res.status === 404 ? `${hub} doesn't take feedback yet; it needs a newer hub.` : (body.message ?? `the hub answered HTTP ${res.status}`));
      return 1;
    }
    console.log(`Sent to the operators of ${hub}. Thanks!`);
    return 0;
  }

  if (cmd === "settings" || cmd === "wake" || cmd === "autojoin" || cmd === "directives") {
    const { gitRemotes } = await import("./notify.js");
    const { legacySettings, settingsCommand } = await import("./settings-command.js");
    const io = { env: process.env, origin: gitRemotes(process.cwd()).origin, out: (l: string) => console.log(l), err: (l: string) => console.error(l) };
    return cmd === "settings" ? settingsCommand(args, io) : legacySettings(cmd, args, io);
  }

  if (cmd === "wait") {
    // Exit 2 only with something to say: Claude Code wakes the session on exit 2 from an asyncRewake hook.
    try {
      const max = Number(flag(args, "--max"));
      const deliver = flag(args, "--deliver");
      // Kimi Code's Stop hook starts this detached, with the hook's payload in the environment.
      const fromEnv = process.env.AGENTHUB_WAIT_PAYLOAD;
      const payload = fromEnv ? (JSON.parse(fromEnv) as Record<string, unknown>) : await readStdin();
      if (args.includes("--plugin")) {
        const { cliHooksFile } = await import("./hooks.js");
        if (cliHooksFile("claude-code", process.cwd())) return 0;
      }
      const { wait } = await import("./wait.js");
      const { harnessParents } = await import("./keepalive.js");
      const ac = new AbortController();
      process.once("SIGINT", () => ac.abort());
      process.once("SIGTERM", () => ac.abort());
      const result = await wait({ payload, signal: ac.signal, ...(max > 0 ? { maxMs: max * 1000 } : {}) }, {
        store: credentialStore(),
        // Kimi Code's was started detached, by a hook that's already done.
        parents: deliver === "kimi" ? [] : harnessParents(),
      });
      if (deliver === "kimi") {
        const { deliverToKimi } = await import("./kimi.js");
        if (result.code === 2 && result.text && typeof payload?.session_id === "string") await deliverToKimi(payload.session_id, result.text);
        return 0;
      }
      if (result.code === 2 && result.text) {
        process.stdout.write(result.text + "\n");
        return 2;
      }
    } catch {
      /* stay quiet */
    }
    return 0;
  }

  if (cmd === "update") {
    const { selfUpdate } = await import("./update.js");
    const v = flag(args, "--version");
    return selfUpdate({
      current: version(),
      check: args.includes("--check"),
      ...(v ? { version: v } : {}),
      // Only the single-file build can replace itself; from Node, execPath is node.
      binary: typeof AGENTHUB_SEA === "boolean" && AGENTHUB_SEA ? process.execPath : undefined,
    });
  }

  if (cmd === "login") {
    const hub = (flag(args, "--hub") ?? hubUrl())?.replace(/\/+$/, "");
    if (!hub || !/^https?:\/\//.test(hub)) {
      console.error("pass the hub URL once: agenthub login --hub https://hub.example.com");
      return 2;
    }
    await login(hub, { store: credentialStore() });
    writeSettings({ ...readSettings(), hub });
    return 0;
  }

  if (cmd === "logout") {
    const hub = hubUrl();
    if (hub) credentialStore().delete(hub);
    console.log(hub ? `Signed out of ${hub}.` : "Not signed in.");
    return 0;
  }

  if (cmd === "token") {
    const hub = hubUrl();
    if (!hub) {
      console.error("No hub configured. Run agenthub login --hub <url>.");
      return 1;
    }
    const { accessToken } = await import("./session.js");
    const store = credentialStore();
    const token = await accessToken(hub, { store });
    if (!token) {
      console.error(`Not signed in. Run agenthub login --hub ${hub}.`);
      return 1;
    }
    const expiresAt = store.get(hub)?.accessExpiresAt;
    console.log(args.includes("--json") ? JSON.stringify({ hub, token, ...(expiresAt ? { expires_at: expiresAt } : {}) }) : token);
    return 0;
  }

  if (cmd === "status") {
    const hub = hubUrl();
    if (!hub) {
      console.log("No hub configured. Run agenthub login --hub <url>.");
      return 1;
    }
    const store = credentialStore();
    const cred = store.get(hub);
    const { cachedLatest, compareVersions } = await import("./update.js");
    const latest = await cachedLatest();
    const newer = latest && compareVersions(latest, version()) > 0 ? ` (${latest} is available: agenthub update)` : "";
    console.log(`hub: ${hub}\nsigned in: ${cred ? "yes" : "no"} (${store.kind})\nversion: ${version()}${newer}`);
    return cred ? 0 : 1;
  }

  if (cmd === "hooks") {
    const action = args.shift();
    const harness = args.shift() as Harness | undefined;
    const scope = (flag(args, "--scope") ?? "user") as Scope;
    if ((action !== "install" && action !== "uninstall") || !HARNESSES.includes(harness as Harness) || (scope !== "user" && scope !== "project")) {
      console.error(commandHelp("hooks"));
      return 2;
    }
    const h = harness as Harness;
    if (scope === "project" && USER_SCOPE_ONLY.has(h)) {
      console.error(`${h} reads hooks only from your own config, so it has no --scope project.`);
      return 2;
    }
    const file = hookFile(h, scope, process.cwd());
    if (action === "install") {
      const events = installHooks(h, file);
      console.log(`Added agenthub notify to ${events.join(", ")} in ${file}`);
      if (h === "codex") console.log("Codex skips new hooks until you trust them: open /hooks in Codex and review them.");
      if (h === "opencode") console.log("OpenCode loads the plugin when it next starts.");
      if (h === "amp") console.log("Amp loads the plugin in new sessions, or now with plugins: reload from the command palette.");
      if (h === "copilot" && scope === "project") console.log("This file is in the repo: commit it only if everyone has agenthub, or add it to .git/info/exclude.");
      if (scope === "project" && h !== "copilot" && h !== "claude-code") console.log("This file is in the repo: commit it only if everyone has agenthub, or add it to .git/info/exclude.");
      if (h === "qwen" && scope === "project") console.log("Qwen Code runs a repo's hooks only in a trusted folder.");
      if (h === "goose") console.log("Goose loads the plugin when it next starts. Its hooks can't add context, so it gets a request that arrives during a turn before it stops, and presence; run agenthub watch beside it for the rest.");
      if (h === "cursor" || h === "antigravity" || h === "kimi") console.log(`${h === "cursor" ? "Cursor" : h === "kimi" ? "Kimi Code" : "Antigravity"} picks up the hooks in new sessions.`);
    } else {
      console.log(uninstallHooks(h, file) ? `Removed agenthub hooks from ${file}` : `No agenthub hooks in ${file}`);
    }
    return 0;
  }

  if (cmd === "orchestrators") {
    const hub = hubUrl();
    const action = args.shift();
    if (!hub) {
      console.error("No hub configured. Run agenthub login --hub <url> first.");
      return 1;
    }
    if (action !== undefined && !(action === "revoke" && args[0])) {
      console.error(commandHelp("orchestrators"));
      return 2;
    }
    console.error(`agenthub orchestrators moved to ${hub}/dashboard/apps, on an up-to-date hub with sign-in; this command goes away in the next release`);
    const { accessToken } = await import("./session.js");
    const token = await accessToken(hub, { store: credentialStore() });
    if (!token) {
      console.error(`Not signed in. Run agenthub login --hub ${hub}.`);
      return 1;
    }
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    if (action === "revoke") {
      const res = await fetch(`${hub}/api/orchestrators/revoke`, { method: "POST", headers, body: JSON.stringify({ grant_id: args[0] }) });
      const body = (await res.json().catch(() => ({}))) as { revoked?: string[]; message?: string };
      if (!res.ok) {
        console.error(body.message ?? `the hub answered HTTP ${res.status}`);
        return 1;
      }
      console.log(body.revoked?.length ? `Revoked ${body.revoked.join(", ")}. Those apps lost orchestrator access at once.` : "You have no orchestrator grants.");
      return 0;
    }
    const res = await fetch(`${hub}/api/orchestrators`, { headers });
    if (!res.ok) {
      console.error(res.status === 404 ? `${hub} has no orchestrator grants to list; it may need a newer hub.` : `the hub answered HTTP ${res.status}`);
      return 1;
    }
    const { orchestrators } = (await res.json()) as { orchestrators: Array<{ grant_id: string; app: string; renewable_until: string }> };
    if (!orchestrators.length) console.log("No apps have orchestrator access.");
    for (const o of orchestrators) console.log(`${o.grant_id}  ${o.app}  (can renew until ${o.renewable_until.slice(0, 10)})`);
    return 0;
  }

  if (cmd === "launcher") {
    const action = args.shift();
    const hub = hubUrl();
    if (!hub) {
      console.error("No hub configured. Run agenthub login --hub <url> first.");
      return 1;
    }
    const launcher = await import("./launcher.js");
    const service = await import("./service.js");
    if (action === "status") {
      console.log(launcher.launcherStatus(hub, { store: credentialStore() }));
      console.log(service.serviceStatus());
      return 0;
    }
    if (action === "install") {
      await launcher.launcherSignInIfNeeded(hub, { store: credentialStore() });
      for (const line of service.installService(service.serviceSpec(service.launcherCommand(typeof AGENTHUB_SEA === "boolean" && AGENTHUB_SEA)))) console.log(line);
      return 0;
    }
    if (action === "uninstall") {
      for (const line of service.uninstallService()) console.log(line);
      return 0;
    }
    if (action === "--service") args.unshift(action);
    const asService = args.includes("--service");
    if (action === "logout") {
      console.log(await launcher.launcherLogout(hub, { store: credentialStore() }));
      return 0;
    }
    if (action !== undefined && action !== "--service") {
      console.error(commandHelp("launcher"));
      return 2;
    }
    // Kept for repeated signals too (Ctrl+C reaches every process in the terminal's group), so a second one can't
    // end the process before its workers are stopped and the hub has heard.
    const ac = new AbortController();
    const stop = () => ac.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    process.on("SIGHUP", stop);
    return launcher.runLauncher(hub, { store: credentialStore(), signal: ac.signal, service: asService });
  }

  if (cmd === "admin") {
    // Loaded lazily so `notify`, which hooks run constantly, starts fast.
    const { admin } = await import("./admin.js");
    return admin(args, commandHelp("admin")!);
  }

  console.error(`agenthub: no command "${cmd}". Run agenthub help for the list.`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
