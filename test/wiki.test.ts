import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as help from "../src/cli/help.js";
import { HARNESSES } from "../src/cli/hooks.js";
// @ts-ignore: plain JavaScript, shared with the wiki build
import { generateCliReference, spliceCliReference } from "../wiki-site/cli-reference.mjs";

const wiki = (page: string) => readFileSync(join(import.meta.dirname, "..", "docs", "wiki", page), "utf8");

// The wiki at wiki.theagenthub.app is built from docs/wiki. These keep it in step with the CLI.
describe("the wiki", () => {
  it("has the current CLI help in CLI-Reference.md (run `npm run cli-reference` in wiki-site/ to fix)", () => {
    const md = wiki("CLI-Reference.md");
    expect(spliceCliReference(md, generateCliReference(help))).toBe(md);
  });

  it("lists every environment variable from agenthub help in the CLI reference's table", () => {
    const table = wiki("CLI-Reference.md").split("## Environment variables")[1]!;
    const vars = [...help.overview().matchAll(/^ {2}(AGENTHUB_[A-Z_]+)/gm)].map((m) => m[1]!);
    expect(vars.length).toBeGreaterThan(0);
    for (const v of vars) expect(table).toContain(`\`${v}\``);
  });

  it("shows how to set up every harness that `agenthub hooks install` supports", () => {
    const start = wiki("Getting-Started.md");
    for (const h of HARNESSES) expect(start).toContain(`agenthub hooks install ${h}`);
  });
});
