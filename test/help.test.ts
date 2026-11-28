import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMANDS, commandHelp, overview } from "../src/cli/help.js";

/** The command names the overview lists, one per row. */
const listed = () => [...overview().split("\nGet started:")[0]!.matchAll(/^ {2}([a-z]+) /gm)].map((m) => m[1]!);

describe("agenthub help", () => {
  it("covers every command the CLI runs, each with examples", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "src", "cli", "index.ts"), "utf8");
    const dispatched = [...source.matchAll(/cmd === "([a-z]+)"/g)].map((m) => m[1]!).filter((c) => !["help", "version"].includes(c));
    expect(new Set(dispatched)).toEqual(new Set(Object.keys(COMMANDS)));
    for (const name of Object.keys(COMMANDS)) {
      const text = commandHelp(name)!;
      expect(text).toMatch(/^usage:\n  agenthub /);
      expect(text).toMatch(/\nexamples:\n  .*agenthub /);
    }
    for (const name of listed()) expect(COMMANDS).toHaveProperty(name);
    expect(commandHelp("nope")).toBeUndefined();
  });

  it("lists only the everyday commands in the overview; the rest keep their own help", () => {
    expect(listed()).toEqual(["login", "hooks", "status", "logout", "settings", "watch", "update", "launcher"]);
    for (const hidden of ["wake", "autojoin", "directives", "notify", "wait", "keepalive", "token", "feedback", "orchestrators", "admin"]) {
      expect(listed()).not.toContain(hidden);
      expect(commandHelp(hidden)).toMatch(new RegExp(`^usage:\\n  agenthub ${hidden}`));
    }
    expect(commandHelp("notify")).toContain("agenthub notify --format");
    // The environment points at agenthub settings, not the old names.
    expect(overview()).toContain("overrides agenthub settings wake\n");
    expect(overview()).not.toMatch(/overrides agenthub (wake|autojoin|directives)/);
  });
});
