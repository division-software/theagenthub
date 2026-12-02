import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs script, without types
import { BINARIES, NPM_PACKAGES, changelogEntry, releaseNotes } from "../scripts/release-notes.mjs";

const CHANGELOG = "# Changelog\n\nIntro.\n\n## Unreleased\n\n- next\n\n## 1.2.3\n\nSummary.\n\n- **A change.**\n\n### Upgrading\n\n- Hub first.\n\n## 1.2.2\n\n- old\n";

describe("release notes", () => {
  it("take the version's changelog entry, with or without the v", () => {
    expect(changelogEntry(CHANGELOG, "v1.2.3")).toBe("Summary.\n\n- **A change.**\n\n### Upgrading\n\n- Hub first.");
    expect(changelogEntry(CHANGELOG, "1.2.2")).toBe("- old");
    expect(() => changelogEntry(CHANGELOG, "v9.9.9")).toThrow('no "## 9.9.9" entry');
  });

  it("list every binary, npm package, the plugins and the image at that version", () => {
    const notes: string = releaseNotes(CHANGELOG, "v1.2.3");
    expect(notes.startsWith("Summary.")).toBe(true);
    for (const [, file] of BINARIES as Array<[string, string]>) expect(notes).toContain(`releases/download/v1.2.3/${file}`);
    expect(notes).toContain("releases/download/v1.2.3/SHA256SUMS");
    for (const p of NPM_PACKAGES as string[]) expect(notes).toContain(`https://www.npmjs.com/package/${p}/v/1.2.3`);
    expect(notes).toContain("division-software/agenthub-plugins/tree/v1.2.3");
    expect(notes).toContain("ghcr.io/division-software/theagenthub:1.2.3");
    expect(notes).not.toContain("- old");
  });

  it("match the binaries release.yml requires and the packages the build publishes", () => {
    const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    for (const [, file] of BINARIES as Array<[string, string]>) expect(workflow).toContain(file);
    for (const dir of ["cli", "opencode", "pi"]) {
      const pkg = JSON.parse(readFileSync(new URL(`../plugins/${dir}/package.json`, import.meta.url), "utf8")) as { name: string };
      expect(NPM_PACKAGES).toContain(pkg.name);
    }
  });

  it("exist for the version in package.json", () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(() => changelogEntry(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), version)).not.toThrow();
  });
});
