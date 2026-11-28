// The command part of docs/wiki/CLI-Reference.md, generated from the CLI's own help text
// (src/cli/help.ts), so the wiki never drifts from `agenthub help`.
//
// The generated part sits between the BEGIN and END markers below; everything outside them
// (the intro, the environment and files tables) is written by hand.
//
// - `npm run build` regenerates it in memory, so wiki.theagenthub.app always shows the current help.
// - `npm run cli-reference` (in wiki-site/) rewrites the file in the repo, so GitHub shows it too.
// - test/wiki.test.ts fails when the file in the repo is out of date.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BEGIN = "<!-- BEGIN generated from src/cli/help.ts: run `npm run cli-reference` in wiki-site/ instead of editing -->";
export const END = "<!-- END generated from src/cli/help.ts -->";

/** The Markdown for the overview and every command, from the help module's exports. */
export function generateCliReference({ COMMANDS, overview, commandHelp }) {
  const parts = ["## Overview", "", "```", overview(), "```"];
  for (const name of Object.keys(COMMANDS)) {
    parts.push("", `## \`agenthub ${name}\``, "", "```", commandHelp(name), "```");
  }
  return parts.join("\n");
}

/** Replaces what's between the markers in `md` with `generated`. Throws if the markers are missing. */
export function spliceCliReference(md, generated) {
  const start = md.indexOf(BEGIN);
  const end = md.indexOf(END);
  if (start < 0 || end < start) throw new Error(`CLI-Reference.md needs the markers:\n${BEGIN}\n${END}`);
  return md.slice(0, start + BEGIN.length) + "\n\n" + generated + "\n\n" + md.slice(end);
}

/** Loads src/cli/help.ts. Node 22 runs it with its built-in TypeScript stripping. */
export async function loadHelp(repoRoot) {
  return import(pathToFileURL(path.join(repoRoot, "src", "cli", "help.ts")).href);
}

// `node cli-reference.mjs`: rewrite docs/wiki/CLI-Reference.md in the repo.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const file = path.join(repoRoot, "docs", "wiki", "CLI-Reference.md");
  const before = await readFile(file, "utf8");
  const after = spliceCliReference(before, generateCliReference(await loadHelp(repoRoot)));
  if (after === before) console.log("docs/wiki/CLI-Reference.md is already current.");
  else {
    await writeFile(file, after);
    console.log("Updated docs/wiki/CLI-Reference.md from src/cli/help.ts.");
  }
}
