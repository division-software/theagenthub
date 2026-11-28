import { describe, expect, it } from "vitest";
import { allowlisted, decideJoin } from "../src/projects/policy.js";

const priv = { isPublic: false, membershipMode: "auto" as const, minAccess: "write" as const, projectId: "github.com/acme/shop" };
const pub = { ...priv, isPublic: true };

describe("decideJoin", () => {
  it("needs write access by default", () => {
    expect(decideJoin({ access: "write", project: priv, invited: false })).toEqual({ kind: "allow", role: "member", source: "repo-access" });
    expect(decideJoin({ access: "read", project: priv, invited: false })).toMatchObject({ kind: "deny", code: "INVITE_REQUIRED" });
  });

  it("lets read-only users in with an invite", () => {
    expect(decideJoin({ access: "read", project: priv, invited: true })).toEqual({ kind: "allow", role: "member", source: "invite" });
  });

  it("never lets read access alone into a public repo, even when the project allows read", () => {
    const loose = { ...pub, minAccess: "read" as const };
    expect(decideJoin({ access: "read", project: loose, invited: false })).toMatchObject({ kind: "deny", code: "INVITE_REQUIRED" });
    expect(decideJoin({ access: "write", project: loose, invited: false })).toMatchObject({ kind: "allow" });
  });

  it("allows read on private repos when the admin lowered the bar", () => {
    expect(decideJoin({ access: "read", project: { ...priv, minAccess: "read" }, invited: false })).toMatchObject({ kind: "allow" });
  });

  it("denies users with no access even if invited", () => {
    expect(decideJoin({ access: "none", project: priv, invited: true })).toMatchObject({ kind: "deny", code: "NO_REPO_ACCESS" });
  });

  it("holds new members for approval, but not admins or approved members", () => {
    const approval = { ...priv, membershipMode: "approval" as const };
    expect(decideJoin({ access: "write", project: approval, invited: false })).toEqual({ kind: "pending" });
    expect(decideJoin({ access: "admin", project: approval, invited: false })).toMatchObject({ kind: "allow", role: "admin" });
    const active = { userId: "u", projectKey: "k", role: "member" as const, source: "repo-access" as const, status: "active" as const, checkedAt: new Date() };
    expect(decideJoin({ access: "write", project: approval, invited: false, existing: active })).toMatchObject({ kind: "allow" });
  });
});

describe("allowlisted", () => {
  it("allows everything when empty", () => {
    expect(allowlisted("github.com/acme/shop", [])).toBe(true);
  });
  it("matches owner wildcards and nested GitLab groups", () => {
    expect(allowlisted("github.com/acme/shop", ["github.com/acme/*"])).toBe(true);
    expect(allowlisted("github.com/other/shop", ["github.com/acme/*"])).toBe(false);
    expect(allowlisted("git.acme.internal/a/b/c", ["git.acme.internal/*"])).toBe(true);
    expect(allowlisted("github.com/acme-evil/shop", ["github.com/acme/*"])).toBe(false);
  });
});
