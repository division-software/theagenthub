import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "check-public-ready.sh");
const R = "repos/acme/hub";

// Answers for every `gh api <path>` the script makes, when the settings are right.
function goodApi(): Record<string, unknown> {
  return {
    [`${R}/actions/permissions/fork-pr-contributor-approval`]: { approval_policy: "all_external_contributors" },
    [`${R}/environments/release`]: { name: "release", deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
    [`${R}/environments/release/deployment-branch-policies`]: { branch_policies: [{ name: "v*", type: "tag" }] },
    [`${R}/environments/release/secrets`]: { secrets: [{ name: "PLUGINS_DEPLOY_KEY" }, { name: "VPS_SSH_KEY" }, { name: "VPS_SSH_HOST" }, { name: "VPS_SSH_KNOWN_HOSTS" }] },
    [`${R}/actions/variables`]: { variables: [] },
    [`${R}/actions/secrets`]: { secrets: [] },
    [`${R}/actions/organization-secrets`]: { secrets: [] },
    [`${R}/rulesets`]: [{ id: 7, target: "tag" }],
    [`${R}/rulesets/7`]: { enforcement: "active", conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } }, rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }] },
  };
}

// Runs the script with a fake `gh` first on PATH: it prints the canned answer for the API path, or fails
// like gh does on a 403 when there is none.
function run(api: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "check-public-"));
  for (const [path, body] of Object.entries(api)) writeFileSync(join(dir, path.replaceAll("/", "_") + ".json"), Array.isArray(body) && body.length && typeof body[0] === "object" && "secrets" in body[0] ? body.map((b) => JSON.stringify(b)).join("\n") : JSON.stringify(body));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\n[ "$1" = api ] || exit 2\nshift\nwhile [ "$#" -gt 0 ]; do case "$1" in -*) shift;; *) break;; esac; done\nf="${dir}/$(printf %s "$1" | tr / _).json"\n[ -f "$f" ] && exec cat "$f"\necho "gh: \${GH_ERR:-Resource not accessible (HTTP 403)}" >&2\nexit 1\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const r = spawnSync("sh", [SCRIPT, "acme/hub"], { encoding: "utf8", env: { ...process.env, ...extraEnv, PATH: `${dir}:${process.env.PATH}` } });
  return { code: r.status, lines: r.stdout.trim().split("\n") };
}

describe("scripts/check-public-ready.sh", () => {
  it("passes when every setting is right", () => {
    const r = run(goodApi());
    expect(r.lines.join("\n")).not.toContain("NPM_TOKEN");
    expect(r.lines.length).toBeGreaterThanOrEqual(7);
    expect(r.lines.join("\n")).not.toContain("runner group");
    for (const l of r.lines) expect(l).toMatch(/^ok: /);
    expect(r.code).toBe(0);
  });

  it("fails when fork PRs from outside contributors run without approval", () => {
    const api = goodApi();
    api[`${R}/actions/permissions/fork-pr-contributor-approval`] = { approval_policy: "first_time_contributors" };
    const r = run(api);
    expect(r.lines.some((l) => /^FAIL: .*approval/.test(l))).toBe(true);
    expect(r.code).not.toBe(0);
  });

  it("fails when a release secret is still a repo secret", () => {
    const api = goodApi();
    api[`${R}/actions/secrets`] = { secrets: [{ name: "VPS_SSH_KEY" }] };
    const r = run(api);
    expect(r.lines.some((l) => /^FAIL: .*VPS_SSH_KEY/.test(l))).toBe(true);
    expect(r.code).not.toBe(0);
  });

  it("fails when a release secret is an org secret this repo can read", () => {
    const api = goodApi();
    api[`${R}/actions/organization-secrets`] = { secrets: [{ name: "VPS_SSH_KEY" }] };
    const r = run(api);
    expect(r.lines.some((l) => /^FAIL: .*VPS_SSH_KEY.*org/.test(l))).toBe(true);
    expect(r.code).not.toBe(0);
  });

  it("fails when the tag ruleset isn't enforced", () => {
    const api = goodApi();
    (api[`${R}/rulesets/7`] as { enforcement: string }).enforcement = "evaluate";
    const r = run(api);
    expect(r.lines.some((l) => /^FAIL: .*tag ruleset/.test(l))).toBe(true);
    expect(r.code).not.toBe(0);
  });

  it("says there's no release environment on a 404", () => {
    const api = goodApi();
    delete api[`${R}/environments/release`];
    const r = run(api, { GH_ERR: "Not Found (HTTP 404)" });
    expect(r.lines).toContain("FAIL: there's no release environment");
    expect(r.code).not.toBe(0);
  });

  it("can't tell about the release environment on any other error", () => {
    const api = goodApi();
    delete api[`${R}/environments/release`];
    const r = run(api);
    expect(r.lines.some((l) => /^CANT: .*release environment/.test(l))).toBe(true);
    expect(r.lines.some((l) => /^FAIL: .*release environment/.test(l))).toBe(false);
    expect(r.code).not.toBe(0);
  });

  it("can't tell when a ruleset can't be read", () => {
    const api = goodApi();
    delete api[`${R}/rulesets/7`];
    const r = run(api);
    expect(r.lines.some((l) => /^CANT: .*ruleset/.test(l))).toBe(true);
    expect(r.lines.some((l) => /^FAIL: .*tag ruleset/.test(l))).toBe(false);
    expect(r.code).not.toBe(0);
  });

  it("fails while the server's login or host keys are still repo variables, which public logs show", () => {
    const api = goodApi();
    api[`${R}/actions/variables`] = { variables: [{ name: "VPS_SSH_HOST" }, { name: "OTHER" }] };
    const r = run(api);
    expect(r.lines).toContain("FAIL: VPS_SSH_HOST is a repo variable, which public logs show; delete it (it's a release environment secret now)");
    expect(r.lines).toContain("ok: VPS_SSH_KNOWN_HOSTS isn't a repo variable");
    expect(r.code).not.toBe(0);
  });

  it("combines paginated pages (gh --paginate prints one document per page)", () => {
    const api = goodApi();
    // Page one has some secrets, page two the rest: all of them must be found.
    api[`${R}/environments/release/secrets`] = [{ secrets: [{ name: "PLUGINS_DEPLOY_KEY" }, { name: "VPS_SSH_HOST" }] }, { secrets: [{ name: "VPS_SSH_KEY" }, { name: "VPS_SSH_KNOWN_HOSTS" }] }];
    const r = run(api);
    for (const l of r.lines) expect(l).toMatch(/^ok: /);
    expect(r.code).toBe(0);
  });
});
