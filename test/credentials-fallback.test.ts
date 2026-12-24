import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FallbackCredentialStore, FileCredentialStore, type CredentialStore, type Credentials } from "../src/cli/credentials.js";
import { accessToken } from "../src/cli/session.js";

const hub = "https://hub.example";
const old: Credentials = { hub, login: "ada", accessToken: "OLD-A", accessExpiresAt: 0, refreshToken: "OLD-R" };

/** A keychain stand-in: holds one entry, and can be told to fail writes. */
class FakeKeychain implements CredentialStore {
  readonly kind = "fake-keychain";
  entry: Credentials | undefined = old;
  failSet = true;
  get() {
    return this.entry;
  }
  set(c: Credentials) {
    if (this.failSet) throw new Error("the keychain didn't keep the token");
    this.entry = c;
  }
  delete() {
    this.entry = undefined;
  }
}

let dir: string;
let keychain: FakeKeychain;
let warnings: string[];
let store: FallbackCredentialStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agenthub-cred-"));
  keychain = new FakeKeychain();
  warnings = [];
  store = new FallbackCredentialStore(keychain, new FileCredentialStore(dir), (m) => warnings.push(m));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const next: Credentials = { hub, login: "ada", accessToken: "NEW-A", accessExpiresAt: 9e15, refreshToken: "NEW-R" };

describe("a keychain that can't keep a token", () => {
  it("falls back to the 0600 file, warns once on stderr, and reads the file afterwards", () => {
    store.set(next);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("credentials file");
    expect(warnings[0]).not.toContain("NEW-R");
    expect(statSync(join(dir, "credentials.json")).mode & 0o777).toBe(0o600);
    expect(store.get(hub)?.refreshToken).toBe("NEW-R");
    // The stale entry in the keychain must not shadow it (its refresh token has been rotated).
    expect(keychain.entry).toBeUndefined();
  });

  it("uses the keychain again once it works, and drops the file copy", () => {
    store.set(next);
    keychain.failSet = false;
    store.set({ ...next, refreshToken: "NEWER-R" });
    expect(keychain.entry?.refreshToken).toBe("NEWER-R");
    expect(new FileCredentialStore(dir).get(hub)).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  it("delete clears both", () => {
    store.set(next);
    store.delete(hub);
    expect(store.get(hub)).toBeUndefined();
  });

  it("the refresh path keeps the rotated refresh token", async () => {
    const fetchFn = (async () => new Response(JSON.stringify({ access_token: "NEW-A", refresh_token: "NEW-R", expires_in: 3600 }), { status: 200 })) as typeof fetch;
    const env = { AGENTHUB_HOME: dir } as NodeJS.ProcessEnv;
    const token = await accessToken(hub, { store, fetch: fetchFn, env, now: () => 1_000_000 });
    expect(token).toBe("NEW-A");
    expect(store.get(hub)?.refreshToken).toBe("NEW-R");
    expect(new FileCredentialStore(dir).get(hub)?.refreshToken).toBe("NEW-R");
    expect(warnings).toHaveLength(1);
  });
});

describe("the credentials file, shared by the CLI's sign-in and the launcher's", () => {
  it("keeps every sign-in whole while two processes write and read it", async () => {
    const files = new FileCredentialStore(dir);
    for (const h of ["a", "b"]) files.set({ ...old, hub: h, refreshToken: "0" });
    // Each process rewrites its own sign-in and must always find what it wrote last.
    const script = `
      const { FileCredentialStore } = await import(${JSON.stringify(new URL("../src/cli/credentials.ts", import.meta.url).href)});
      const store = new FileCredentialStore(${JSON.stringify(dir)});
      const hub = process.env.KEY;
      let bad = 0;
      for (let i = 1; i <= 300; i++) {
        store.set({ hub, accessToken: "x", accessExpiresAt: 0, refreshToken: String(i) });
        if (store.get(hub)?.refreshToken !== String(i)) bad++;
      }
      process.stdout.write(String(bad));`;
    const run = (key: string) =>
      new Promise<string>((resolve, reject) => {
        let out = "";
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env: { ...process.env, KEY: key }, stdio: ["ignore", "pipe", "inherit"] });
        child.stdout.on("data", (c) => (out += c));
        child.on("error", reject);
        child.on("close", () => resolve(out));
      });
    expect(await Promise.all([run("a"), run("b")])).toEqual(["0", "0"]);
    // Nothing is left behind.
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
  }, 30_000);

  it("takes over a lock a crashed process left, and follows a symlinked file", () => {
    const real = join(dir, "real.json");
    writeFileSync(real, "{}");
    symlinkSync(real, join(dir, "credentials.json"));
    const lock = join(dir, "credentials.lock");
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    new FileCredentialStore(dir).set(next);
    expect(existsSync(lock)).toBe(false);
    expect(lstatSync(join(dir, "credentials.json")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))[hub].refreshToken).toBe("NEW-R");
    expect(statSync(real).mode & 0o777).toBe(0o600);
  });
});
