import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cacheDir } from "./paths.js";
import type { Fetch } from "./session.js";

/**
 * `agenthub update` and the once-a-day "newer version" notice.
 *
 * Releases live on get.theagenthub.app (docs/cli-downloads.md): `/latest` holds the newest
 * version, like "v0.2.0", and `/releases/<version>/` the binaries and their SHA256SUMS.
 * `AGENTHUB_DOWNLOAD_URL` points both at another server with the same layout (https, or http on
 * localhost). On the default server the checksums are read from the GitHub release instead.
 */

export const DEFAULT_DOWNLOAD_URL = "https://get.theagenthub.app";
const CHECK_TTL_MS = 24 * 3600e3;

/** Where each release is also published, so its checksums can be read from a second origin. */
export const GITHUB_RELEASES_URL = "https://github.com/division-software/theagenthub/releases/download";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The download server, https only (plain http just for a server on this machine). Throws otherwise. */
export function downloadUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.AGENTHUB_DOWNLOAD_URL || DEFAULT_DOWNLOAD_URL;
  let u: URL | undefined;
  try {
    u = new URL(raw);
  } catch {
    /* rejected below */
  }
  const ok = u && !u.username && !u.password && (u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname)));
  if (!ok) throw new Error(`AGENTHUB_DOWNLOAD_URL must start with https:// (http:// is only allowed for localhost), got ${raw}`);
  return raw.replace(/\/+$/, "");
}

/** The release file for a platform, as the installers name it. */
export function assetName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  const os = platform === "win32" ? "windows" : platform === "darwin" || platform === "linux" ? platform : undefined;
  if (!os || (arch !== "x64" && arch !== "arm64")) return undefined;
  // Windows on ARM runs the x64 build, like install.ps1 picks.
  if (os === "windows") return "agenthub-windows-x64.exe";
  return `agenthub-${os}-${arch}`;
}

/** "v0.2.0", "0.2.0" -> [0, 2, 0]; anything after a "-" sorts before the release. */
function parse(v: string): { nums: number[]; pre: string } | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  if (!m) return undefined;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? "" };
}

/** Negative if a < b, positive if a > b, 0 if equal or either isn't a version. */
export function compareVersions(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i]! - y.nums[i]!;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

const withV = (v: string) => (v.startsWith("v") ? v : `v${v}`);

export async function latestVersion(base: string, fetchFn: Fetch, timeoutMs = 3000): Promise<string> {
  const res = await fetchFn(`${base}/latest`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`couldn't read ${base}/latest (HTTP ${res.status})`);
  const v = (await res.text()).trim();
  if (!parse(v)) throw new Error(`${base}/latest doesn't hold a version`);
  return withV(v);
}

export interface CheckDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  now?: () => number;
}

/**
 * The newest version, checked at most once a day (the answer is cached), or undefined when
 * the check is off or fails. Never throws.
 */
export async function cachedLatest(deps: CheckDeps = {}, timeoutMs = 1500): Promise<string | undefined> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? Date.now)();
  if (env.AGENTHUB_NO_UPDATE_CHECK) return undefined;
  let base: string;
  try {
    base = downloadUrl(env);
  } catch {
    return undefined;
  }
  const file = join(cacheDir(env), "update-check.json");
  try {
    const cached = JSON.parse(readFileSync(file, "utf8")) as { at: number; base: string; latest?: string };
    if (cached.base === base && now - cached.at < CHECK_TTL_MS) return cached.latest;
  } catch {
    /* not cached */
  }
  let latest: string | undefined;
  try {
    latest = await latestVersion(base, deps.fetch ?? fetch, timeoutMs);
  } catch {
    latest = undefined;
  }
  // A failed check is cached too, so an offline machine doesn't retry on every session.
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ at: now, base, ...(latest ? { latest } : {}) }));
  } catch {
    /* read-only home: check again next time */
  }
  return latest;
}

/** How long a background update that was started holds off another one for the same release. */
const AUTO_UPDATE_RETRY_MS = 3600e3;

/** The last background update that was started; `failed` when the one before it, for the same release, didn't take. */
function lastAutoUpdate(env: NodeJS.ProcessEnv): { at: number; version: string; failed?: boolean } | undefined {
  try {
    return JSON.parse(readFileSync(join(cacheDir(env), "auto-update.json"), "utf8")) as { at: number; version: string; failed?: boolean };
  } catch {
    return undefined;
  }
}

/**
 * With auto-update on: when a newer release is out (the once-a-day check), calls `start` to update in the
 * background, at most once an hour for the same release, so sessions starting together don't all download it.
 * Resolves to true when an update is under way, so the caller skips the "newer version" notice. An update that
 * started an hour ago or more and left this version in place failed: it's tried again, but resolves to false from
 * then on, so the user hears about it. Never throws.
 */
export async function autoUpdate(current: string, start: () => void, deps: CheckDeps = {}): Promise<boolean> {
  try {
    const latest = await cachedLatest(deps);
    if (!latest || compareVersions(latest, current) <= 0) return false;
    const env = deps.env ?? process.env;
    const now = (deps.now ?? Date.now)();
    const file = join(cacheDir(env), "auto-update.json");
    const last = lastAutoUpdate(env);
    const again = last?.version === latest;
    if (again && now - last.at < AUTO_UPDATE_RETRY_MS) return !last.failed;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ at: now, version: latest, ...(again ? { failed: true } : {}) }));
    start();
    return !again;
  } catch {
    return false;
  }
}

/** Runs `agenthub update` detached from the hook, logging to update.log in the cache folder. Never throws. */
export function startBackgroundUpdate(env: NodeJS.ProcessEnv = process.env): void {
  try {
    const dir = cacheDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = openSync(join(dir, "update.log"), "w");
    const child = spawn(process.execPath, ["update"], { detached: true, stdio: ["ignore", log, log], windowsHide: true, env });
    child.on("error", () => {});
    child.unref();
    closeSync(log);
  } catch {
    /* stay quiet: the notice comes back next time */
  }
}

/** One line for a session-start notice when a newer CLI is out, else "". `auto`: this CLI updates itself. Never throws. */
export async function updateNotice(current: string, deps: CheckDeps = {}, auto = false): Promise<string> {
  const latest = await cachedLatest(deps);
  if (!latest || compareVersions(latest, current) <= 0) return "";
  const env = deps.env ?? process.env;
  const last = auto ? lastAutoUpdate(env) : undefined;
  const failed = last?.failed && last.version === latest ? ` Updating by itself didn't work; the reason is in ${join(cacheDir(env), "update.log")}.` : "";
  return `Agent Hub: agenthub ${latest} is available (this machine has ${withV(current)}). Tell the user they can update with \`agenthub update\`.${failed}`;
}

export interface UpdateOptions {
  current: string;
  /** Only report whether there's a newer version. */
  check?: boolean;
  /** A specific release instead of the latest, like "v0.2.0". Allows going back. */
  version?: string;
  /** The running binary. Undefined when the CLI runs from Node rather than as a single file. */
  binary?: string | undefined;
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  log?: (line: string) => void;
  /** Runs the downloaded binary with --version before it's swapped in; overridable for tests. */
  probe?: (file: string) => string;
}

/**
 * Where a Windows update moves the running .exe. The ones earlier updates left behind are deleted, except those still
 * running (a waiter or a launcher can be, for days), which Windows won't delete; then the next one gets another name.
 */
function freeOldName(binary: string): string {
  const dir = dirname(binary);
  const name = basename(binary);
  const leftBehind = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\.\\d+)?\\.old$`);
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => leftBehind.test(f));
  } catch {
    /* can't be listed: nothing to clean up */
  }
  for (const f of files) {
    try {
      rmSync(join(dir, f), { force: true });
    } catch {
      /* still running */
    }
  }
  return existsSync(`${binary}.old`) ? `${binary}.${Date.now()}.old` : `${binary}.old`;
}

/** Returns the exit code. */
export async function selfUpdate(o: UpdateOptions): Promise<number> {
  const env = o.env ?? process.env;
  const fetchFn = o.fetch ?? fetch;
  const log = o.log ?? ((l: string) => console.log(l));
  const base = downloadUrl(env);
  const platform = o.platform ?? process.platform;

  const target = withV(o.version ?? (await latestVersion(base, fetchFn, 10_000)));
  if (!parse(target)) throw new Error(`${o.version} isn't a version, expected one like v0.2.0`);
  const current = withV(o.current);
  const cmp = compareVersions(target, current);

  if (o.check) {
    log(cmp > 0 ? `agenthub ${target} is available (you have ${current}). Run \`agenthub update\`.` : `agenthub ${current} is up to date.`);
    return 0;
  }
  if (cmp === 0 || (cmp < 0 && !o.version)) {
    log(`agenthub ${current} is up to date.`);
    return 0;
  }
  if (!o.binary) {
    log(
      `This agenthub runs from Node, so it can't replace itself. Update it the way you installed it, for example\n` +
        `  npm install -g @theagenthub/cli@latest\n` +
        `or switch to the single-file CLI:\n` +
        `  curl -fsSL ${base} | sh`,
    );
    return 1;
  }

  const asset = assetName(platform, o.arch ?? process.arch);
  if (!asset) throw new Error(`there's no agenthub build for ${platform}-${o.arch ?? process.arch}`);
  const dir = dirname(o.binary);
  const tmp = join(dir, `.${basename(o.binary)}.${process.pid}.download`);
  const old = freeOldName(o.binary);

  log(`Downloading agenthub ${target} (${asset.replace(/^agenthub-|\.exe$/g, "")})...`);
  // On the default server the checksums come from the GitHub release of the same tag, so a
  // compromised download server can't vouch for its own binary. A custom server has no second
  // origin, so its own SHA256SUMS is used.
  const sumsUrl = base === DEFAULT_DOWNLOAD_URL ? `${GITHUB_RELEASES_URL}/${target}/SHA256SUMS` : `${base}/releases/${target}/SHA256SUMS`;
  let sumsRes: Response;
  try {
    sumsRes = await fetchFn(sumsUrl, { signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new Error(`couldn't download ${sumsUrl} (${err instanceof Error ? err.message : err}); not installing without a checksum`);
  }
  if (!sumsRes.ok) throw new Error(`couldn't download ${sumsUrl} (HTTP ${sumsRes.status}); not installing without a checksum`);
  const expected = (await sumsRes.text())
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find(([, f]) => f === asset || f === `*${asset}`)?.[0]
    ?.toLowerCase();
  if (!expected) throw new Error(`${asset} isn't listed in ${sumsUrl}`);

  const res = await fetchFn(`${base}/releases/${target}/${asset}`, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok || !res.body) throw new Error(`couldn't download ${base}/releases/${target}/${asset} (HTTP ${res.status})`);
  const hash = createHash("sha256");
  try {
    const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
    body.on("data", (c: Buffer) => hash.update(c));
    await pipeline(body, createWriteStream(tmp, { mode: 0o755 }));
  } catch (err) {
    rmSync(tmp, { force: true });
    const e = err as NodeJS.ErrnoException;
    if (e.code === "EACCES" || e.code === "EPERM") throw new Error(`can't write to ${dir}: run it with sudo, or reinstall with AGENTHUB_INSTALL_DIR set to a folder you own`);
    throw err;
  }
  if (hash.digest("hex") !== expected) {
    rmSync(tmp, { force: true });
    throw new Error(`checksum mismatch for ${asset}, not installing`);
  }

  try {
    chmodSync(tmp, 0o755);
    const probe = o.probe ?? ((f: string) => execFileSync(f, ["--version"], { timeout: 30_000 }).toString());
    const reported = probe(tmp).trim();
    if (withV(reported) !== target) throw new Error(`the downloaded binary reports ${reported}, expected ${target}`);
    // Renaming over the running file is fine on macOS and Linux. Windows won't replace a
    // running .exe but lets it be renamed, so it moves aside first.
    if (platform === "win32") renameSync(o.binary, old);
    try {
      renameSync(tmp, o.binary);
    } catch (err) {
      if (platform === "win32") renameSync(old, o.binary);
      throw err;
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  log(`Updated agenthub ${current} -> ${target} in ${o.binary}`);
  return 0;
}
