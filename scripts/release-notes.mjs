#!/usr/bin/env node
// The GitHub release's notes for a version: its CHANGELOG.md entry, then everything the release publishes
// (binaries, npm packages, plugins), so one page says where each part of it is. The hub's Docker image is private,
// so it isn't listed: self-hosters build it from the tag.
//
//   node scripts/release-notes.mjs v0.5.7 > notes.md
import { readFileSync } from "node:fs";

const REPO = "division-software/theagenthub";
const PLUGINS_REPO = "division-software/agenthub-plugins";
export const NPM_PACKAGES = ["@theagenthub/cli", "@theagenthub/opencode", "@theagenthub/pi"];
export const BINARIES = [
  ["macOS (Apple silicon)", "agenthub-darwin-arm64"],
  ["macOS (Intel)", "agenthub-darwin-x64"],
  ["Linux (x64)", "agenthub-linux-x64"],
  ["Linux (arm64)", "agenthub-linux-arm64"],
  ["Windows (x64, also on ARM)", "agenthub-windows-x64.exe"],
];

/** The body of `## <version>` in the changelog, without its heading; throws if there's none. */
export function changelogEntry(changelog, version) {
  const v = version.replace(/^v/, "");
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${v}`);
  if (start < 0) throw new Error(`CHANGELOG.md has no "## ${v}" entry`);
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim();
}

export function releaseNotes(changelog, version) {
  const tag = version.startsWith("v") ? version : `v${version}`;
  const v = tag.slice(1);
  const download = (file) => `https://github.com/${REPO}/releases/download/${tag}/${file}`;
  return [
    changelogEntry(changelog, tag),
    "",
    "## What this release publishes",
    "",
    "**The `agenthub` CLI**, one file with Node built in. Install or update it with:",
    "",
    "```sh",
    "curl -fsSL https://get.theagenthub.app | sh          # macOS and Linux",
    "irm https://get.theagenthub.app/install.ps1 | iex     # Windows PowerShell",
    "agenthub update                                      # an installed CLI (it also updates itself)",
    "```",
    "",
    "| Platform | Binary |",
    "| --- | --- |",
    ...BINARIES.map(([label, file]) => `| ${label} | [\`${file}\`](${download(file)}) |`),
    "",
    `Each is listed in [\`SHA256SUMS\`](${download("SHA256SUMS")}), which the installer and \`agenthub update\` check.`,
    "",
    "**npm packages**",
    "",
    ...NPM_PACKAGES.map((p) => `- [\`${p}@${v}\`](https://www.npmjs.com/package/${p}/v/${v})`),
    "",
    `**Plugins** for Claude Code, Codex, Copilot (CLI and VS Code) and Amp: [\`${PLUGINS_REPO}@${tag}\`](https://github.com/${PLUGINS_REPO}/tree/${tag}). OpenCode and pi use the npm packages above.`,
    "",
    `**The hub**: to run your own, build its image from this tag ([deploy.md](https://github.com/${REPO}/blob/${tag}/docs/deploy.md)). The hosted hub at https://hub.theagenthub.app runs this release.`,
    "",
    "Setup and upgrade steps are in the [wiki](https://wiki.theagenthub.app).",
    "",
  ].join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const version = process.argv[2];
  if (!version) {
    console.error("usage: node scripts/release-notes.mjs <version>");
    process.exit(2);
  }
  process.stdout.write(releaseNotes(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), version));
}
