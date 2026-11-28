import { mkdtempSync, rmSync, statSync } from "node:fs";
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
