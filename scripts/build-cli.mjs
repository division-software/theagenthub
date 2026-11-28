#!/usr/bin/env node
// Builds the `agenthub` CLI as one executable with Node's single executable applications
// (https://nodejs.org/api/single-executable-applications.html), so users don't need Node.
//
//   node scripts/build-cli.mjs                          -> dist-bin/agenthub-<os>-<arch>[.exe] for this machine
//   node scripts/build-cli.mjs --target linux-arm64     -> another platform (repeat it, or pass a comma list)
//   node scripts/build-cli.mjs --target all             -> all five
//
// For another platform the script downloads that platform's build of this same Node version
// from nodejs.org (checked against its SHASUMS256.txt) and injects the CLI into it. Node allows
// that because the blob has no code cache or snapshot. macOS targets need codesign, so they
// build only on a Mac; a Mac can therefore build all five. Only a binary for this machine can
// be smoke-tested.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const ALL = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64"];
const out = "dist-bin";
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const host = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;

const args = process.argv.slice(2);
let targets = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--target") targets.push(...(args[++i] ?? "").split(","));
  else if (args[i].startsWith("--target=")) targets.push(...args[i].slice(9).split(","));
  else throw new Error(`unknown argument ${args[i]}`);
}
if (targets.length === 0) targets = [host];
if (targets.includes("all")) targets = ALL;
for (const t of targets) {
  if (!ALL.includes(t)) throw new Error(`unknown target ${t}, expected one of: ${ALL.join(", ")}`);
  if (t.startsWith("darwin") && process.platform !== "darwin") throw new Error(`${t} has to be built on a Mac (it needs codesign)`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// 1. One CommonJS file: a SEA's main script can only require Node's built-in modules.
const bundle = join(out, "agenthub.cjs");
await build({
  entryPoints: ["src/cli/index.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: bundle,
  define: { AGENTHUB_VERSION: JSON.stringify(version), AGENTHUB_SEA: "true" },
  legalComments: "none",
  logLevel: "warning",
});

// 2. The SEA blob. Without useCodeCache or useSnapshot it works with any platform's Node.
const blob = join(out, "sea-prep.blob");
writeFileSync(join(out, "sea-config.json"), JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false }));
execFileSync(process.execPath, ["--experimental-sea-config", join(out, "sea-config.json")], { stdio: "inherit" });

// 3. A copy of the target's Node binary with the blob injected.
for (const target of targets) {
  const [os] = target.split("-");
  const exe = join(out, `agenthub-${target}${os === "windows" ? ".exe" : ""}`);
  if (target === host) copyFileSync(process.execPath, exe);
  else await downloadNode(target, exe);
  chmodSync(exe, 0o755);
  if (os === "darwin") execFileSync("codesign", ["--remove-signature", exe]);
  const postject = ["node_modules/postject/dist/cli.js", exe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"];
  if (os === "darwin") postject.push("--macho-segment-name", "NODE_SEA");
  execFileSync(process.execPath, postject, { stdio: "inherit" });
  // macOS refuses to run an unsigned arm64 binary; an ad-hoc signature is enough.
  if (os === "darwin") execFileSync("codesign", ["--sign", "-", exe]);

  // 4. Smoke test, where it can run: the binary starts and reports its version.
  if (target === host) {
    const reported = execFileSync(exe, ["--version"]).toString().trim();
    if (reported !== version) throw new Error(`built binary reports ${reported}, expected ${version}`);
  }
  console.log(`built ${exe} (${version})${target === host ? "" : ", not run here"}`);
}

// The official Node binary of this same version for another platform, from nodejs.org.
async function downloadNode(target, dest) {
  const v = process.version;
  const [os, arch] = target.split("-");
  const file = os === "windows" ? `win-${arch}/node.exe` : `node-${v}-${os}-${arch}.tar.gz`;
  const base = `https://nodejs.org/dist/${v}/`;
  const sums = await fetchBytes(base + "SHASUMS256.txt");
  const expected = sums.toString().split("\n").find((l) => l.trim().endsWith("  " + file))?.split(/\s+/)[0];
  if (!expected) throw new Error(`${file} isn't in ${base}SHASUMS256.txt`);
  const data = await fetchBytes(base + file);
  if (createHash("sha256").update(data).digest("hex") !== expected) throw new Error(`checksum mismatch for ${base}${file}`);
  if (os === "windows") return writeFileSync(dest, data);
  const tarball = join(out, `node-${target}.tar.gz`);
  writeFileSync(tarball, data);
  const inner = `node-${v}-${os}-${arch}/bin/node`;
  writeFileSync(dest, execFileSync("tar", ["-xzOf", tarball, inner], { maxBuffer: 512 * 1024 * 1024 }));
  rmSync(tarball);
}

async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
