#!/usr/bin/env node
// Packages the harness plugins in plugins/ for release, at package.json's version:
//
//   node scripts/build-plugins.mjs
//
// dist-plugins/plugins/          the Claude Code marketplace served from get.theagenthub.app, uploaded
//                                by scripts/publish-cli.sh: marketplace.json and claude-code/agenthub-<v>.zip
// dist-plugins/repo/             the public plugin repo, division-software/agenthub-plugins (scripts/publish-plugin-repo.sh):
//                                marketplaces for Claude Code, Copilot CLI and Codex, the plugin, and the
//                                OpenCode and pi packages. MIT (plugins/LICENSE): the plugins, plus the two
//                                self-contained MIT sources src/cli/opencode-plugin.ts and src/cli/amp-plugin.ts,
//                                and none of the hub's or the rest of the CLI's source.
// dist-plugins/npm/<name>/       npm packages, each ready for `npm publish`:
//                                theagenthub-cli (@theagenthub/cli, needs Node 22), theagenthub-opencode, theagenthub-pi
//
// AGENTHUB_DOWNLOAD_URL changes the server the get.theagenthub.app marketplace points at.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { build } from "esbuild";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const base = (process.env.AGENTHUB_DOWNLOAD_URL || "https://get.theagenthub.app").replace(/\/+$/, "");
const out = "dist-plugins";
const REPO = "division-software/agenthub-plugins";
rmSync(out, { recursive: true, force: true });

const json = (v) => JSON.stringify(v, null, 2) + "\n";
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const LICENSE = readFileSync("plugins/LICENSE", "utf8"); // MIT, for the plugins
const SHIELD_LICENSE = readFileSync("LICENSE", "utf8"); // PolyForm Shield, for the CLI package

// The plugin (Claude Code, Codex and Copilot CLI share one directory), with the version stamped in.
const pluginSrc = "plugins/agenthub";
const pluginFiles = walk(pluginSrc).map((f) => {
  const name = relative(pluginSrc, f).split("\\").join("/");
  let data = readFileSync(f);
  if (name === ".claude-plugin/plugin.json" || name === ".codex-plugin/plugin.json") data = Buffer.from(json({ ...JSON.parse(data.toString()), version }));
  return { name, data, mode: statSync(f).mode & 0o111 ? 0o755 : 0o644 };
});
pluginFiles.push({ name: "LICENSE", data: Buffer.from(LICENSE), mode: 0o644 });
const manifest = readJson(join(pluginSrc, ".claude-plugin", "plugin.json"));
const entry = { name: "agenthub", displayName: manifest.displayName, description: manifest.description, version, homepage: manifest.homepage };
const marketplaceMeta = {
  name: "agenthub",
  owner: { name: "Division Software", url: "https://theagenthub.app" },
  description: "Agent Hub's plugin: the hub's MCP server, the hooks that bring teammates' messages into the session, and a skill for handling them.",
};

// 1. get.theagenthub.app: the plugin as a zip, pinned by SHA-256.
const zip = makeZip(pluginFiles.filter((f) => !f.name.startsWith(".codex-plugin/") && !f.name.startsWith("codex.") && f.name !== "hooks/codex.json"));
const zipName = `agenthub-${version}.zip`;
mkdirSync(join(out, "plugins", "claude-code"), { recursive: true });
writeFileSync(join(out, "plugins", "claude-code", zipName), zip);
writeFileSync(
  join(out, "plugins", "marketplace.json"),
  json({ ...marketplaceMeta, plugins: [{ ...entry, source: { source: "archive", url: `${base}/plugins/claude-code/${zipName}`, sha256: createHash("sha256").update(zip).digest("hex") } }] }),
);
console.log(`built ${out}/plugins/ (${version})`);

// 2. npm packages.
// The OpenCode plugin: the same file `agenthub hooks install opencode` writes.
const tmp = join(out, "opencode-plugin.mjs");
await build({ entryPoints: ["src/cli/opencode-plugin.ts"], bundle: true, platform: "node", format: "esm", outfile: tmp, logLevel: "warning" });
const { opencodePlugin } = await import(pathToFileURL(tmp).href);
rmSync(tmp);
const npm = {
  opencode: { dir: join(out, "npm", "theagenthub-opencode"), files: { "index.js": opencodePlugin("agenthub", "package"), "README.md": readFileSync("plugins/opencode/README.md", "utf8") }, pkg: readJson("plugins/opencode/package.json") },
  pi: { dir: join(out, "npm", "theagenthub-pi"), files: { "README.md": readFileSync("plugins/pi/README.md", "utf8") }, copy: { "plugins/pi/extensions": "extensions" }, pkg: readJson("plugins/pi/package.json") },
};
for (const p of Object.values(npm)) {
  mkdirSync(p.dir, { recursive: true });
  for (const [name, text] of Object.entries(p.files)) writeFileSync(join(p.dir, name), text);
  for (const [from, to] of Object.entries(p.copy ?? {})) cpSync(from, join(p.dir, to), { recursive: true });
  writeFileSync(join(p.dir, "LICENSE"), LICENSE);
  writeFileSync(join(p.dir, "package.json"), json({ ...p.pkg, version }));
  console.log(`built ${p.dir} (${p.pkg.name}@${version})`);
}

// The CLI for people with Node 22: the same bundle the single-file build embeds. It can't
// replace itself (`agenthub update` says to use npm), so it's built without AGENTHUB_SEA.
const cliDir = join(out, "npm", "theagenthub-cli");
mkdirSync(join(cliDir, "bin"), { recursive: true });
await build({
  entryPoints: ["src/cli/index.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: join(cliDir, "bin", "agenthub.cjs"),
  define: { AGENTHUB_VERSION: JSON.stringify(version) },
  legalComments: "none",
  logLevel: "warning",
});
chmodSync(join(cliDir, "bin", "agenthub.cjs"), 0o755);
writeFileSync(join(cliDir, "README.md"), readFileSync("plugins/cli/README.md", "utf8"));
writeFileSync(join(cliDir, "LICENSE"), SHIELD_LICENSE);
writeFileSync(join(cliDir, "package.json"), json({ ...readJson("plugins/cli/package.json"), version }));
console.log(`built ${cliDir} (@theagenthub/cli@${version})`);

// 3. The public plugin repo.
const repo = join(out, "repo");
for (const f of pluginFiles) {
  const dest = join(repo, "plugins", "agenthub", f.name);
  mkdirSync(join(dest, ".."), { recursive: true });
  writeFileSync(dest, f.data, { mode: f.mode });
}
// Claude Code reads .claude-plugin/marketplace.json, and so does Copilot CLI.
mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
writeFileSync(join(repo, ".claude-plugin", "marketplace.json"), json({ ...marketplaceMeta, plugins: [{ ...entry, source: "./plugins/agenthub" }] }));
// Codex reads .agents/plugins/marketplace.json.
mkdirSync(join(repo, ".agents", "plugins"), { recursive: true });
writeFileSync(
  join(repo, ".agents", "plugins", "marketplace.json"),
  json({
    name: "agenthub",
    interface: { displayName: "Agent Hub" },
    plugins: [{ name: "agenthub", source: { source: "local", path: "./plugins/agenthub" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Coding" }],
  }),
);
for (const [name, p] of Object.entries(npm)) cpSync(p.dir, join(repo, "packages", name), { recursive: true });
// Amp: one file to copy into ~/.config/amp/plugins/, the same one `agenthub hooks install amp` writes.
const ampTmp = join(out, "amp-plugin.mjs");
await build({ entryPoints: ["src/cli/amp-plugin.ts"], bundle: true, platform: "node", format: "esm", outfile: ampTmp, logLevel: "warning" });
const { ampPlugin } = await import(pathToFileURL(ampTmp).href);
rmSync(ampTmp);
mkdirSync(join(repo, "amp"), { recursive: true });
writeFileSync(join(repo, "amp", "agenthub.ts"), ampPlugin("agenthub", "package"));
// Roo Code: a VS Code extension that uses Roo's API. `npx @vscode/vsce package` in roo/ makes the .vsix.
const rooDir = join(repo, "roo");
await build({ entryPoints: ["plugins/roo/src/extension.ts"], bundle: true, platform: "node", target: "node20", format: "cjs", external: ["vscode"], outfile: join(rooDir, "extension.js"), logLevel: "warning" });
writeFileSync(join(rooDir, "package.json"), json({ ...readJson("plugins/roo/package.json"), version }));
writeFileSync(join(rooDir, "README.md"), readFileSync("plugins/roo/README.md", "utf8"));
writeFileSync(join(rooDir, "LICENSE"), LICENSE);
writeFileSync(join(repo, "LICENSE"), LICENSE);
writeFileSync(join(repo, "README.md"), readFileSync("plugins/README.md", "utf8").replaceAll("{{version}}", version).replaceAll("{{repo-encoded}}", encodeURIComponent(REPO)).replaceAll("{{repo}}", REPO));
console.log(`built ${repo} (${REPO} at ${version})`);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    .sort();
}

/** A plain zip: deflated entries, Unix modes (so scripts stay executable), a fixed timestamp. */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = (1 << 5) | 1 | ((2020 - 1980) << 9);
  for (const { name, data, mode } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the external attributes hold a mode
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
