import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";

const dir = join(import.meta.dirname, "..", ".github", "workflows");
const text = (f: string) => readFileSync(join(dir, f), "utf8");
type Job = { "runs-on"?: unknown; environment?: unknown; steps?: unknown[] };
const jobs = (f: string) => (parse(text(f)) as { jobs: Record<string, Job> }).jobs;

// The repo is public: every workflow runs on GitHub's own runners (free for public repos), fork pull
// requests get no secrets, and the release secrets live only in the `release` environment, which only v*
// tags can use.
describe("workflows", () => {
  it("ci runs only on GitHub-hosted runners", () => {
    for (const job of Object.values(jobs("ci.yml"))) expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(text("ci.yml")).not.toContain("self-hosted");
    expect((parse(text("ci.yml")) as { permissions?: unknown }).permissions).toEqual({ contents: "read" });
  });

  it("no workflow uses self-hosted runners (GitHub's own are free for a public repo)", () => {
    for (const f of readdirSync(dir)) {
      expect(text(f)).not.toContain("self-hosted");
      for (const job of Object.values(jobs(f))) expect(["ubuntu-latest", "macos-latest"]).toContain(job["runs-on"]);
    }
  });

  it("every job that uses a secret is in the release environment", () => {
    for (const f of ["release.yml"]) {
      for (const [name, job] of Object.entries(jobs(f))) {
        if (stringify(job).includes("secrets.")) expect({ file: f, job: name, environment: job.environment }).toEqual({ file: f, job: name, environment: "release" });
      }
    }
  });

  it("uses no artifacts (the org's artifact storage is shared and full)", () => {
    for (const f of readdirSync(dir)) expect(text(f)).not.toMatch(/(upload|download)-artifact/);
  });

  it("publishes to npm with trusted publishing, not a token", () => {
    const npm = jobs("release.yml")["npm"] as Job & { permissions?: Record<string, string> };
    expect(npm.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(npm.environment).toBe("release");
    for (const f of readdirSync(dir)) expect(text(f)).not.toContain("NPM_TOKEN");
    expect(readdirSync(dir)).not.toContain("npm.yml");
  });

  it("the GitHub release carries the license", () => {
    expect(stringify(jobs("release.yml")["release"]!.steps)).toContain("LICENSE");
  });

  it("every action is pinned by full commit SHA", () => {
    for (const f of readdirSync(dir)) {
      const uses = [...text(f).matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/gm)];
      expect(uses.length).toBeGreaterThan(0);
      for (const [, ref, rest] of uses) {
        expect({ f, ref }).toEqual({ f, ref: expect.stringMatching(/^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/) });
        expect({ f, ref, rest }).toEqual({ f, ref, rest: expect.stringMatching(/^\s+# v\d+\.\d+\.\d+\s*$/) });
      }
    }
  });

  it("release.yml keeps ${{ vars }} out of run scripts", () => {
    for (const f of readdirSync(dir)) {
      for (const [name, job] of Object.entries(jobs(f))) {
        for (const step of (job.steps ?? []) as { run?: string }[]) {
          if (step.run) expect({ f, job: name, run: step.run }).toEqual({ f, job: name, run: expect.not.stringContaining("${{") });
        }
      }
    }
  });

  it("jobs in the release environment don't restore an npm cache", () => {
    for (const f of readdirSync(dir)) {
      for (const [name, job] of Object.entries(jobs(f))) {
        if (job.environment !== "release") continue;
        expect({ f, job: name, steps: stringify(job.steps) }).toEqual({ f, job: name, steps: expect.not.stringContaining("cache: npm") });
      }
    }
  });

  it("cache restores happen only in jobs that run for tags", () => {
    const all = jobs("release.yml") as Record<string, Job & { if?: string }>;
    for (const [name, job] of Object.entries(all)) {
      if (stringify(job.steps).includes("cache/restore")) expect({ name, if: job.if }).toEqual({ name, if: expect.stringContaining("refs/tags/v") });
    }
  });

  it("publish-get also fetches the license and the image job publishes to ghcr", () => {
    const all = jobs("release.yml") as Record<string, Job & { needs?: unknown; permissions?: unknown }>;
    expect(stringify(all["publish-get"]!.steps)).toContain("--pattern LICENSE");
    const image = all["image"]!;
    expect(image.needs).toBe("release");
    expect(image["runs-on"]).toBe("ubuntu-latest");
    expect(image.permissions).toEqual({ contents: "read", packages: "write" });
    const t = stringify(image.steps);
    expect(t).toContain("github.token");
    expect(t).not.toContain("secrets.");
    expect(t).toContain("ghcr.io/division-software/theagenthub");
    expect(t).toContain("linux/amd64,linux/arm64");
    expect(t).toContain("org.opencontainers.image.licenses=PolyForm-Shield-1.0.0");
    expect(t).toContain("org.opencontainers.image.source=https://github.com/division-software/theagenthub");
    expect(all["deploy-hub"]!.needs).toEqual(["release", "image"]);
  });

  it("deploy-hub.sh builds from the checked-out tag when the image can't be pulled (a private package)", () => {
    const script = readFileSync("scripts/deploy-hub.sh", "utf8");
    expect(script).toMatch(/docker compose pull hub \|\| \{[^}]*docker compose build hub; \}/);
    expect(script.indexOf("docker compose build hub")).toBeLessThan(script.indexOf("up -d --no-build"));
  });
});
