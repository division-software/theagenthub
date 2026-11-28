import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = join(import.meta.dirname, "..");
const read = (f: string) => readFileSync(join(root, f), "utf8");
const json = (f: string) => JSON.parse(read(f)) as { license?: string };

// The main repo is under PolyForm Shield; what ships in the public plugin repo and its npm packages is MIT.
describe("licensing", () => {
  it("puts the main repo under PolyForm Shield, licensed by Division Software", () => {
    const l = read("LICENSE");
    expect(l.startsWith("# PolyForm Shield License 1.0.0")).toBe(true);
    expect(l).toContain("Required Notice: Copyright 2026 Division Software");
    expect(json("package.json").license).toBe("PolyForm-Shield-1.0.0");
    expect(json("plugins/cli/package.json").license).toBe("PolyForm-Shield-1.0.0");
    expect(read("plugins/cli/LICENSE")).toContain("PolyForm Shield");
  });

  it("keeps the plugins MIT", () => {
    expect(read("plugins/LICENSE")).toMatch(/^MIT License\n\nCopyright \(c\) 2026 Division Software/);
    for (const p of ["opencode", "pi", "roo"]) expect(json(`plugins/${p}/package.json`).license).toBe("MIT");
    for (const f of ["src/cli/opencode-plugin.ts", "src/cli/amp-plugin.ts"]) expect(read(f).split("\n")[0]).toBe("// SPDX-License-Identifier: MIT");
  });

  it("points people at issues and private security reports", () => {
    const contributing = read("CONTRIBUTING.md");
    expect(contributing).toContain("issues");
    expect(contributing).toContain("pull requests");
    const security = read("SECURITY.md");
    expect(security).toContain("security@theagenthub.app");
    expect(security).toContain("/security/advisories/new");
    const forms = readdirSync(join(root, ".github", "ISSUE_TEMPLATE"));
    expect(forms.sort()).toEqual(["bug.yml", "config.yml", "idea.yml"]);
    for (const f of forms) expect(parse(read(`.github/ISSUE_TEMPLATE/${f}`))).toBeTypeOf("object");
  });

  it("lets the MIT plugin sources import only Node built-ins", () => {
    for (const f of ["src/cli/opencode-plugin.ts", "src/cli/amp-plugin.ts"]) {
      for (const m of read(f).matchAll(/^import[^;]*from "([^"]+)"/gm)) expect(m[1]).toMatch(/^node:/);
    }
  });
});
