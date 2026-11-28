import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileCredentialStore } from "../src/cli/credentials.js";
import { runLauncher } from "../src/cli/launcher.js";
import { LABEL, installService, launchdPlist, launcherCommand, serviceSpec, serviceStatus, systemdUnit, UNIT, uninstallService } from "../src/cli/service.js";

const spec = serviceSpec(["/opt/agent hub/agenthub", "launcher", "--service"], {
  home: "/Users/ann",
  env: { PATH: "/Users/ann/.nvm/bin:/usr/bin", AGENTHUB_URL: "https://hub.example.com", SECRET_TOKEN: "nope", AGENTHUB_HOME: "/tmp/a&b" },
});

describe("launcher background service", () => {
  it("runs this same agenthub: the single-file binary, or node with its script and flags", () => {
    expect(launcherCommand(true, "/usr/local/bin/agenthub", [], "/ignored")).toEqual(["/usr/local/bin/agenthub", "launcher", "--service"]);
    expect(launcherCommand(false, "/usr/bin/node", ["--import", "tsx"], "/app/src/cli/index.ts")).toEqual(["/usr/bin/node", "--import", "tsx", "/app/src/cli/index.ts", "launcher", "--service"]);
  });

  it("keeps only the environment it needs: PATH for the harnesses, and agenthub's own settings", () => {
    expect(spec.env).toEqual({ PATH: "/Users/ann/.nvm/bin:/usr/bin", AGENTHUB_URL: "https://hub.example.com", AGENTHUB_HOME: "/tmp/a&b" });
    expect(spec.logFile).toBe("/Users/ann/Library/Logs/agenthub-launcher.log");
  });

  it("writes a LaunchAgent that restarts after a failure but not after a clean exit", () => {
    const plist = launchdPlist(spec);
    expect(plist).toContain(`<string>${LABEL}</string>`);
    expect(plist).toContain("<string>/opt/agent hub/agenthub</string>\n    <string>launcher</string>\n    <string>--service</string>");
    expect(plist).toContain("<key>AGENTHUB_HOME</key>\n    <string>/tmp/a&amp;b</string>");
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    if (process.platform === "darwin") {
      const f = join(mkdtempSync(join(tmpdir(), "plist-")), "a.plist");
      writeFileSync(f, plist);
      expect(execFileSync("plutil", ["-lint", f]).toString()).toContain("OK");
    }
  });

  it("writes a systemd user unit with each argument quoted", () => {
    const unit = systemdUnit({ ...spec, command: ['/opt/agent hub/agent"hub', "launcher", "--service"], env: { PATH: "/a b:/c%d" } });
    expect(unit).toContain('ExecStart="/opt/agent hub/agent\\"hub" "launcher" "--service"');
    expect(unit).toContain('Environment="PATH=/a b:/c%%d"');
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("WantedBy=default.target");
  });

  it("installs, reports and removes the LaunchAgent with launchctl", () => {
    const home = mkdtempSync(join(tmpdir(), "svc-mac-"));
    const calls: string[] = [];
    let loaded = false;
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(" "));
      if (args[0] === "bootstrap") loaded = true;
      if (args[0] === "bootout") {
        if (!loaded) throw new Error("not loaded");
        loaded = false;
      }
      if (args[0] === "print") {
        if (!loaded) throw new Error("not found");
        return "state = running\n\tpid = 4242\n";
      }
      return "";
    };
    const deps = { platform: "darwin", home, run, uid: 501 };
    expect(serviceStatus(deps)).toContain("not installed");
    const local = { ...spec, logFile: join(home, "Library", "Logs", "agenthub-launcher.log") };
    const lines = installService(local, deps);
    const plist = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    expect(lines[0]).toContain(plist);
    expect(readFileSync(plist, "utf8")).toContain("--service");
    expect(calls).toEqual([`launchctl bootout gui/501/${LABEL}`, `launchctl bootstrap gui/501 ${plist}`]);
    expect(serviceStatus(deps)).toBe("background service: running (pid 4242)");
    // Installing again replaces the loaded one.
    installService(local, deps);
    expect(calls.slice(-2)).toEqual([`launchctl bootout gui/501/${LABEL}`, `launchctl bootstrap gui/501 ${plist}`]);
    uninstallService(deps);
    expect(existsSync(plist)).toBe(false);
    expect(serviceStatus(deps)).toContain("not installed");
  });

  it("installs, reports and removes the systemd user service with systemctl", () => {
    const home = mkdtempSync(join(tmpdir(), "svc-linux-"));
    const calls: string[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(" "));
      return args[1] === "is-active" ? "active\n" : "";
    };
    const deps = { platform: "linux", home, run };
    installService(spec, deps);
    expect(readFileSync(join(home, ".config", "systemd", "user", UNIT), "utf8")).toContain("ExecStart=");
    expect(calls).toEqual(["systemctl --user daemon-reload", `systemctl --user enable --now ${UNIT}`, `systemctl --user restart ${UNIT}`]);
    expect(serviceStatus(deps)).toBe("background service: active");
    uninstallService(deps);
    expect(calls.slice(-2)).toEqual([`systemctl --user disable --now ${UNIT}`, "systemctl --user daemon-reload"]);
    expect(existsSync(join(home, ".config", "systemd", "user", UNIT))).toBe(false);
  });

  it("refuses an OS it can't do yet", () => {
    expect(() => installService(spec, { platform: "win32", run: () => "" })).toThrow(/isn't supported on win32/);
  });

  it("never waits for a browser sign-in as a service: it says so and exits cleanly, so it isn't restarted", async () => {
    const home = mkdtempSync(join(tmpdir(), "svc-run-"));
    let signIns = 0;
    const lines: string[] = [];
    const code = await runLauncher("http://127.0.0.1:1", {
      store: new FileCredentialStore(home),
      env: { AGENTHUB_HOME: home },
      service: true,
      signIn: async () => void signIns++,
      print: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(signIns).toBe(0);
    expect(lines.join("\n")).toContain("run agenthub launcher install to sign in");
  });
});
