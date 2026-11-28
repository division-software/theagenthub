import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Never touches the real keychain: `security` is a mock.
const calls: { cmd: string; args: string[]; input?: string }[] = [];
let stored: string | undefined;
let readOut: (() => string) | undefined;
vi.mock("node:child_process", () => ({
  execFileSync: (cmd: string, args: string[], opts: { input?: string } = {}) => {
    calls.push({ cmd, args, input: opts.input });
    if (cmd === "security" && args[0] === "-i") {
      const m = /-X ([0-9a-f]+)/.exec(opts.input ?? "");
      if (m) stored = Buffer.from(m[1]!, "hex").toString("utf8");
      return Buffer.from("");
    }
    if (cmd === "security" && args[0] === "find-generic-password") {
      if (readOut) return Buffer.from(readOut());
      if (stored === undefined) throw new Error("not found");
      return Buffer.from(stored + "\n");
    }
    return Buffer.from("");
  },
}));

import { credentialStore, FileCredentialStore, type Credentials } from "../src/cli/credentials.js";

const cred: Credentials = { hub: "https://hub.example", login: "ada", accessToken: "ACCESS-SECRET", accessExpiresAt: 1, refreshToken: "REFRESH-SECRET" } as Credentials;
const platform = process.platform;

let home: string;
/** The file store behind the keychain lives in a temp dir, never in the real config dir. */
const mac = () => credentialStore({ AGENTHUB_HOME: home });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agenthub-mac-"));
  calls.length = 0;
  stored = undefined;
  readOut = undefined;
  Object.defineProperty(process, "platform", { value: "darwin" });
});
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  rmSync(home, { recursive: true, force: true });
});

describe("macOS keychain store", () => {
  it("keeps the secret out of argv: it goes to `security -i` on stdin, as hex", () => {
    const store = mac();
    store.set(cred);
    const add = calls.find((c) => c.args[0] === "-i")!;
    expect(add.args).toEqual(["-i"]);
    expect(add.input).toMatch(/^add-generic-password -U -s "[^"]+" -a "https:\/\/hub\.example" -X [0-9a-f]+\n$/);
    for (const c of calls) {
      const argv = c.args.join(" ");
      expect(argv).not.toContain("SECRET");
      expect(argv).not.toContain(Buffer.from(JSON.stringify(cred)).toString("hex"));
    }
    expect(store.get(cred.hub)).toEqual(cred);
  });

  it("won't put a hub URL that could break the command line in the keychain; it goes to the file", () => {
    const store = mac();
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const hub of ['https://a"b', "https://a\nb", "https://a\\b", "https://a\rb"]) {
        store.set({ ...cred, hub });
        expect(new FileCredentialStore(home).get(hub)?.refreshToken).toBe(cred.refreshToken);
      }
    } finally {
      warn.mockRestore();
    }
    expect(calls.filter((c) => c.args[0] === "-i")).toEqual([]);
  });

  it("reads back JSON whether `security` prints it as text or as hex", () => {
    const store = mac();
    readOut = () => JSON.stringify(cred) + "\n";
    expect(store.get(cred.hub)).toEqual(cred);
    readOut = () => Buffer.from(JSON.stringify(cred)).toString("hex") + "\n";
    expect(store.get(cred.hub)).toEqual(cred);
  });

  it("keeps the credentials in the file when the item didn't land in the keychain", () => {
    const store = mac();
    readOut = () => {
      throw new Error("not found");
    };
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      store.set(cred);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("didn't keep the token"));
    } finally {
      warn.mockRestore();
    }
    expect(new FileCredentialStore(home).get(cred.hub)).toEqual(cred);
  });
});
