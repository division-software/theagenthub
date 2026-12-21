import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "./files.js";
import { configDir } from "./paths.js";

/** What `agenthub login` keeps per hub. The refresh token is the secret that matters. */
export interface Credentials {
  hub: string;
  login?: string | undefined;
  accessToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
  refreshToken: string;
}

export interface CredentialStore {
  readonly kind: string;
  get(hub: string): Credentials | undefined;
  set(c: Credentials): void;
  delete(hub: string): void;
}

const SERVICE = "agenthub";

/**
 * A 0600 JSON file in the config dir. Used where no OS keychain is available, and in tests. It holds every sign-in on
 * the machine (the CLI's and the launcher's), and several processes refresh theirs at once, so a change is made under
 * a lock and the file is replaced in one step.
 */
export class FileCredentialStore implements CredentialStore {
  readonly kind = "file";
  constructor(private readonly dir: string) {}
  private get path() {
    return join(this.dir, "credentials.json");
  }
  private all(): Record<string, Credentials> {
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as Record<string, Credentials>;
    } catch {
      return {};
    }
  }
  private change(fn: (all: Record<string, Credentials>) => void) {
    withFileLock(join(this.dir, "credentials.lock"), () => {
      const all = this.all();
      fn(all);
      if (Object.keys(all).length) writeFileAtomic(this.path, JSON.stringify(all, null, 2), 0o600);
      else rmSync(this.path, { force: true });
    });
  }
  get(hub: string) {
    return this.all()[hub];
  }
  set(c: Credentials) {
    this.change((all) => {
      all[c.hub] = c;
    });
  }
  delete(hub: string) {
    this.change((all) => {
      delete all[hub];
    });
  }
}

/**
 * An OS keychain with the 0600 file behind it. A write the keychain refuses (it timed out, the read-back failed, the
 * hub URL can't go in it) goes to the file instead, with a warning on stderr: callers like the token refresh have just
 * been handed a rotated refresh token, and losing it would force a new sign-in. The keychain entry it replaces is
 * dropped, since its refresh token is no longer good; reads look in the keychain, then the file.
 */
export class FallbackCredentialStore implements CredentialStore {
  constructor(
    private readonly primary: CredentialStore,
    private readonly file: CredentialStore,
    private readonly warn: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
  ) {}
  get kind() {
    return this.primary.kind;
  }
  get(hub: string) {
    return this.primary.get(hub) ?? this.file.get(hub);
  }
  set(c: Credentials) {
    try {
      this.primary.set(c);
    } catch (err) {
      this.file.set(c);
      try {
        this.primary.delete(c.hub);
      } catch {
        /* nothing more to do */
      }
      this.warn(`agenthub: couldn't save your sign-in to the ${this.primary.kind} (${err instanceof Error ? err.message : String(err)}); kept it in the credentials file instead (mode 0600).`);
      return;
    }
    // The keychain works again; don't leave an older copy of the token in the file.
    if (this.file.get(c.hub)) this.file.delete(c.hub);
  }
  delete(hub: string) {
    this.primary.delete(hub);
    this.file.delete(hub);
  }
}

/** macOS Keychain via `security`. */
class MacKeychainStore implements CredentialStore {
  readonly kind = "macos-keychain";
  get(hub: string) {
    try {
      const out = execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", hub, "-w"], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 });
      let text = out.toString("utf8").trim();
      // `security` prints data it can't show as text as hex.
      if (!text.startsWith("{") && /^([0-9a-fA-F]{2})+$/.test(text)) text = Buffer.from(text, "hex").toString("utf8");
      return JSON.parse(text) as Credentials;
    } catch {
      return undefined;
    }
  }
  set(c: Credentials) {
    // Not `-w <secret>`: arguments show up in `ps` for other users. `security -i` reads commands
    // from stdin, and -X takes the secret as hex.
    if (/["\\\x00-\x1f\x7f]/.test(c.hub)) throw new Error("can't store this hub URL in the keychain (it has a quote, backslash or control character)");
    const hex = Buffer.from(JSON.stringify(c), "utf8").toString("hex");
    execFileSync("security", ["-i"], { input: `add-generic-password -U -s "${SERVICE}" -a "${c.hub}" -X ${hex}\n`, stdio: ["pipe", "ignore", "ignore"], timeout: 3000 });
    // In interactive mode `security` may not signal a failed command, so check it landed.
    const back = this.get(c.hub);
    if (back?.refreshToken !== c.refreshToken || back?.accessToken !== c.accessToken) throw new Error("the keychain didn't keep the token");
  }
  delete(hub: string) {
    try {
      execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", hub], { stdio: "ignore", timeout: 3000 });
    } catch {
      /* already gone */
    }
  }
}

/** Linux Secret Service (GNOME Keyring, KWallet) via `secret-tool`. The secret goes over stdin. */
class SecretToolStore implements CredentialStore {
  readonly kind = "secret-service";
  get(hub: string) {
    try {
      const out = execFileSync("secret-tool", ["lookup", "service", SERVICE, "hub", hub], { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 });
      const s = out.toString("utf8").trim();
      return s ? (JSON.parse(s) as Credentials) : undefined;
    } catch {
      return undefined;
    }
  }
  set(c: Credentials) {
    execFileSync("secret-tool", ["store", "--label=Agent Hub", "service", SERVICE, "hub", c.hub], { input: JSON.stringify(c), stdio: ["pipe", "ignore", "ignore"], timeout: 3000 });
  }
  delete(hub: string) {
    try {
      execFileSync("secret-tool", ["clear", "service", SERVICE, "hub", hub], { stdio: "ignore", timeout: 3000 });
    } catch {
      /* already gone */
    }
  }
}

function has(cmd: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore", timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * `AGENTHUB_CREDENTIAL_STORE=file|keychain|auto` (default auto): the OS keychain
 * where there is one, else the 0600 file.
 */
export function credentialStore(env: NodeJS.ProcessEnv = process.env): CredentialStore {
  const want = env.AGENTHUB_CREDENTIAL_STORE ?? "auto";
  if (want !== "file") {
    const file = () => new FileCredentialStore(configDir(env));
    if (process.platform === "darwin") return new FallbackCredentialStore(new MacKeychainStore(), file());
    if (process.platform === "linux" && (env.DBUS_SESSION_BUS_ADDRESS || want === "keychain") && has("secret-tool")) return new FallbackCredentialStore(new SecretToolStore(), file());
    if (want === "keychain") throw new Error("no OS keychain found; set AGENTHUB_CREDENTIAL_STORE=file");
  }
  return new FileCredentialStore(configDir(env));
}
