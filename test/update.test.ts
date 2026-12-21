import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { notify } from "../src/cli/notify.js";
import { assetName, cachedLatest, compareVersions, selfUpdate, updateNotice } from "../src/cli/update.js";
import type { CredentialStore } from "../src/cli/credentials.js";
import { writeSettings } from "../src/cli/settings.js";

const MIRROR = { AGENTHUB_DOWNLOAD_URL: "https://mirror.example" };
const tmp = () => mkdtempSync(join(tmpdir(), "agenthub-update-"));

/** A stand-in for get.theagenthub.app: path -> body. Counts requests. */
function server(files: Record<string, string>) {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    const body = files[path];
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
  }) as typeof fetch;
  return { fetchFn, calls };
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("agenthub update", () => {
  it("compares versions, with or without the v", () => {
    expect(compareVersions("v0.2.0", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("0.10.0", "v0.9.0")).toBeGreaterThan(0);
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("unknown", "1.0.0")).toBe(0);
  });

  it("names the same release files as the installers", () => {
    expect(assetName("darwin", "arm64")).toBe("agenthub-darwin-arm64");
    expect(assetName("linux", "x64")).toBe("agenthub-linux-x64");
    expect(assetName("win32", "arm64")).toBe("agenthub-windows-x64.exe");
    expect(assetName("freebsd", "x64")).toBeUndefined();
    expect(assetName("linux", "ia32")).toBeUndefined();
  });

  it("checks for a newer version at most once a day, and stays quiet when it can't", async () => {
    const env = { AGENTHUB_HOME: tmp() };
    const { fetchFn, calls } = server({ "/latest": "v0.2.0\n" });
    let now = 1_000_000;
    const deps = { env, fetch: fetchFn, now: () => now };
    expect(await updateNotice("0.1.0", deps)).toBe(
      "Agent Hub: agenthub v0.2.0 is available (this machine has v0.1.0). Tell the user they can update with `agenthub update`.",
    );
    expect(await updateNotice("0.2.0", deps)).toBe("");
    expect(calls).toEqual(["/latest"]);
    now += 25 * 3600e3;
    await cachedLatest(deps);
    expect(calls).toHaveLength(2);

    const down = { env: { AGENTHUB_HOME: tmp() }, fetch: (async () => { throw new Error("offline"); }) as typeof fetch };
    expect(await updateNotice("0.1.0", down)).toBe("");
    expect(await updateNotice("0.1.0", { env: { ...env, AGENTHUB_NO_UPDATE_CHECK: "1" }, fetch: fetchFn, now: () => now + 50 * 3600e3 })).toBe("");
  });

  it("adds the notice to the session-start hook output even when the repo isn't on a hub", async () => {
    const env = { AGENTHUB_HOME: tmp() };
    const { fetchFn } = server({ "/latest": "v9.0.0" });
    const store = { get: () => undefined } as unknown as CredentialStore;
    const out = await notify({ format: "claude-code", event: "session-start" }, { store, env, fetch: fetchFn, version: "0.1.0", remotes: () => ({}) });
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toContain("agenthub v9.0.0 is available");
    // Not on other events.
    expect(await notify({ format: "claude-code", event: "prompt" }, { store, env, fetch: fetchFn, version: "0.1.0", remotes: () => ({}) })).toBe("");
  });

  it("auto-updates in the background instead of the notice by default, once an hour per release", async () => {
    const home = tmp();
    const { fetchFn } = server({ "/latest": "v9.0.0" });
    const store = { get: () => undefined } as unknown as CredentialStore;
    let now = 1_000_000;
    let started = 0;
    const deps = (env: NodeJS.ProcessEnv, startUpdate?: () => void) => ({ store, env, fetch: fetchFn, version: "0.1.0", remotes: () => ({}), now: () => now, startUpdate });
    const start = () => void started++;
    const context = (out: string) => (out ? JSON.parse(out).hookSpecificOutput.additionalContext : "");

    // Off through the setting: the notice, and no update.
    writeSettings({ auto_update: "off" }, { AGENTHUB_HOME: home });
    expect(context(await notify({ format: "claude-code", event: "session-start" }, deps({ AGENTHUB_HOME: home }, start)))).toContain("agenthub v9.0.0 is available");
    expect(started).toBe(0);

    // On by default: an update starts and there's no notice.
    writeSettings({}, { AGENTHUB_HOME: home });
    expect(context(await notify({ format: "claude-code", event: "session-start" }, deps({ AGENTHUB_HOME: home }, start)))).not.toContain("is available");
    expect(started).toBe(1);
    // Another session within the hour doesn't start a second one, and says nothing either.
    now += 10 * 60e3;
    expect(context(await notify({ format: "claude-code", event: "session-start" }, deps({ AGENTHUB_HOME: home }, start)))).not.toContain("is available");
    expect(started).toBe(1);
    // After an hour (the update failed, say) it tries again; a turn's end counts too, for Roo Code.
    now += 60 * 60e3;
    await notify({ format: "roo", event: "stop" }, deps({ AGENTHUB_HOME: home }, start));
    expect(started).toBe(2);
    // Never on other events.
    now += 2 * 3600e3;
    await notify({ format: "claude-code", event: "prompt" }, deps({ AGENTHUB_HOME: home }, start));
    expect(started).toBe(2);

    // The environment wins over the setting.
    expect(context(await notify({ format: "claude-code", event: "session-start" }, deps({ AGENTHUB_HOME: home, AGENTHUB_AUTO_UPDATE: "0" }, start)))).toContain("is available");
    expect(started).toBe(2);
    writeSettings({ auto_update: "off" }, { AGENTHUB_HOME: home });
    expect(context(await notify({ format: "claude-code", event: "session-start" }, deps({ AGENTHUB_HOME: home, AGENTHUB_AUTO_UPDATE: "1" }, start)))).toContain("Updating by itself didn't work"); // the earlier tries left this version in place
    expect(started).toBe(3);
    // A CLI that can't replace itself (installed with npm) keeps the notice.
    expect(context(await notify({ format: "claude-code", event: "session-start" }, deps({ AGENTHUB_HOME: home })))).toContain("is available");

    // Up to date: nothing starts.
    await notify({ format: "claude-code", event: "session-start" }, { ...deps({ AGENTHUB_HOME: tmp() }, start), version: "9.0.0" });
    expect(started).toBe(3);
  });

  it("says a newer version is out once a background update didn't take", async () => {
    const env = { AGENTHUB_HOME: tmp() };
    const { fetchFn } = server({ "/latest": "v9.0.0" });
    const store = { get: () => undefined } as unknown as CredentialStore;
    let now = 1_000_000;
    let started = 0;
    const start = async (version = "0.1.0") => {
      const out = await notify({ format: "text", event: "session-start" }, { store, env, fetch: fetchFn, version, remotes: () => ({}), now: () => now, startUpdate: () => void started++ });
      return out;
    };
    expect(await start()).toBe("");
    // Still the old version after the hour an update is given: it failed. It's tried again, and the user hears.
    now += 61 * 60e3;
    const line = await start();
    expect(line).toContain("agenthub v9.0.0 is available");
    expect(line).toContain(join(env.AGENTHUB_HOME, "cache", "update.log"));
    expect(started).toBe(2);
    // Also in sessions that start before the next try.
    now += 60e3;
    expect(await start()).toContain("didn't work");
    expect(started).toBe(2);
    // It worked in the end.
    expect(await start("9.0.0")).toBe("");
  });

  it("replaces the binary after checking its checksum and version", async () => {
    const dir = tmp();
    const binary = join(dir, "agenthub");
    writeFileSync(binary, "old");
    const asset = "agenthub-linux-x64";
    const { fetchFn } = server({
      "/latest": "v0.2.0",
      "/releases/v0.2.0/SHA256SUMS": `${sha("other")}  agenthub-darwin-arm64\n${sha("new")}  ${asset}\n`,
      [`/releases/v0.2.0/${asset}`]: "new",
    });
    const lines: string[] = [];
    const base = { binary, env: MIRROR, fetch: fetchFn, platform: "linux" as const, arch: "x64", log: (l: string) => lines.push(l), probe: () => "0.2.0\n" };

    expect(await selfUpdate({ ...base, current: "0.1.0", check: true })).toBe(0);
    expect(lines.pop()).toContain("v0.2.0 is available");
    expect(readFileSync(binary, "utf8")).toBe("old");

    expect(await selfUpdate({ ...base, current: "0.1.0" })).toBe(0);
    expect(readFileSync(binary, "utf8")).toBe("new");
    expect(lines.pop()).toBe(`Updated agenthub v0.1.0 -> v0.2.0 in ${binary}`);

    expect(await selfUpdate({ ...base, current: "0.2.0" })).toBe(0);
    expect(lines.pop()).toBe("agenthub v0.2.0 is up to date.");
    // Newer than the latest (a local build) stays put unless a version is asked for.
    expect(await selfUpdate({ ...base, current: "0.3.0" })).toBe(0);
    expect(lines.pop()).toBe("agenthub v0.3.0 is up to date.");
  });

  it("refuses a download that doesn't match SHA256SUMS or reports another version", async () => {
    const dir = tmp();
    const binary = join(dir, "agenthub");
    writeFileSync(binary, "old");
    const asset = "agenthub-darwin-arm64";
    const files = { "/latest": "v0.2.0", "/releases/v0.2.0/SHA256SUMS": `${sha("expected")}  ${asset}\n`, [`/releases/v0.2.0/${asset}`]: "tampered" };
    const base = { binary, current: "0.1.0", env: MIRROR, platform: "darwin" as const, arch: "arm64", log: () => {}, probe: () => "0.2.0" };
    await expect(selfUpdate({ ...base, fetch: server(files).fetchFn })).rejects.toThrow("checksum mismatch");
    expect(readFileSync(binary, "utf8")).toBe("old");

    files["/releases/v0.2.0/SHA256SUMS"] = `${sha("tampered")} *${asset}\n`;
    await expect(selfUpdate({ ...base, fetch: server(files).fetchFn, probe: () => "0.1.5" })).rejects.toThrow("reports 0.1.5");
    expect(readFileSync(binary, "utf8")).toBe("old");
    expect(existsSync(join(dir, `.agenthub.${process.pid}.download`))).toBe(false);
  });

  it("updates on Windows while a process still runs from the .exe an earlier update moved aside", async () => {
    const dir = tmp();
    const binary = join(dir, "agenthub.exe");
    writeFileSync(binary, "old");
    // Windows won't delete a running .exe; here a folder in its place can't be deleted either.
    mkdirSync(`${binary}.old`);
    // One from an update before that, which nothing runs any more.
    writeFileSync(`${binary}.1.old`, "older");
    const asset = "agenthub-windows-x64.exe";
    const { fetchFn } = server({ "/releases/v0.2.0/SHA256SUMS": `${sha("new")}  ${asset}\n`, [`/releases/v0.2.0/${asset}`]: "new" });
    expect(await selfUpdate({ binary, current: "0.1.0", version: "0.2.0", env: MIRROR, fetch: fetchFn, platform: "win32", arch: "x64", log: () => {}, probe: () => "0.2.0" })).toBe(0);
    expect(readFileSync(binary, "utf8")).toBe("new");
    const aside = readdirSync(dir).filter((f) => f.endsWith(".old") && f !== "agenthub.exe.old");
    expect(aside.map((f) => readFileSync(join(dir, f), "utf8"))).toEqual(["old"]);
  });

  it("moves the running .exe aside on Windows, and explains itself when run from Node", async () => {
    const dir = tmp();
    const binary = join(dir, "agenthub.exe");
    writeFileSync(binary, "old");
    const asset = "agenthub-windows-x64.exe";
    const { fetchFn } = server({ "/releases/v0.2.0/SHA256SUMS": `${sha("new")}  ${asset}\n`, [`/releases/v0.2.0/${asset}`]: "new" });
    await selfUpdate({ binary, current: "0.1.0", version: "0.2.0", env: MIRROR, fetch: fetchFn, platform: "win32", arch: "x64", log: () => {}, probe: () => "0.2.0" });
    expect(readFileSync(binary, "utf8")).toBe("new");
    expect(readFileSync(`${binary}.old`, "utf8")).toBe("old");

    const lines: string[] = [];
    expect(await selfUpdate({ current: "0.1.0", env: MIRROR, fetch: server({ "/latest": "v0.2.0" }).fetchFn, log: (l) => lines.push(l) })).toBe(1);
    expect(lines[0]).toContain("runs from Node");
  });
});
