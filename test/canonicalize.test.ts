import { describe, expect, it } from "vitest";
import { buildConfig } from "../src/providers/config.js";
import { CanonicalizeError, ProviderRegistry } from "../src/providers/registry.js";
import { ENTERPRISE_YAML, ENV } from "./helpers.js";

const registry = new ProviderRegistry(buildConfig(ENTERPRISE_YAML, { env: ENV }).instances);

const cases: Array<[string, string, string]> = [
  // cloud
  ["git@github.com:acme/shop.git", "github.com/acme/shop", "github"],
  ["https://github.com/acme/shop", "github.com/acme/shop", "github"],
  ["https://user@github.com/Acme/Shop.git/", "github.com/acme/shop", "github"],
  ["ssh://git@github.com/acme/shop.git", "github.com/acme/shop", "github"],
  ["git@gitlab.com:acme/platform/shop.git", "gitlab.com/acme/platform/shop", "gitlab"],
  ["https://bitbucket.org/acme/shop.git", "bitbucket.org/acme/shop", "bitbucket"],
  ["github.com/acme/shop", "github.com/acme/shop", "github"],
  // GitHub Enterprise Server
  ["git@github.acme.com:team/api.git", "github.acme.com/team/api", "acme-ghes"],
  // self-managed GitLab with an SSH host alias on a custom port
  ["ssh://git@ssh.git.acme.internal:2222/platform/billing/api.git", "git.acme.internal/platform/billing/api", "acme-gitlab"],
  ["https://git.acme.internal/platform/billing/api.git", "git.acme.internal/platform/billing/api", "acme-gitlab"],
  // Bitbucket Data Center: /scm prefix on HTTPS, port 7999 on SSH, personal repos
  ["https://bitbucket.acme.com/scm/proj/repo.git", "bitbucket.acme.com/proj/repo", "acme-bitbucket"],
  ["ssh://git@bitbucket.acme.com:7999/proj/repo.git", "bitbucket.acme.com/proj/repo", "acme-bitbucket"],
  ["https://alice@bitbucket.acme.com/scm/~alice/tools.git", "bitbucket.acme.com/~alice/tools", "acme-bitbucket"],
];

describe("canonicalize", () => {
  it.each(cases)("%s -> %s", (remote, projectId, instance) => {
    const c = registry.canonicalize(remote);
    expect(c.projectId).toBe(projectId);
    expect(c.instance.id).toBe(instance);
  });

  it("rejects hosts nobody configured", () => {
    expect(() => registry.canonicalize("git@git.unknown.example:a/b.git")).toThrow(
      expect.objectContaining({ code: "UNKNOWN_CODE_HOST" }),
    );
  });

  it("rejects an alias port that is not configured", () => {
    // ssh.git.acme.internal is only an alias on port 2222
    expect(() => registry.canonicalize("ssh://git@ssh.git.acme.internal:22/a/b.git")).toThrow(CanonicalizeError);
  });

  it("enforces owner/repo on GitHub and Bitbucket", () => {
    expect(() => registry.canonicalize("https://github.com/acme/shop/tree")).toThrow(
      expect.objectContaining({ code: "INVALID_REPO_PATH" }),
    );
    expect(() => registry.canonicalize("https://github.com/acme")).toThrow(expect.objectContaining({ code: "INVALID_REPO_PATH" }));
  });

  it("rejects path traversal and odd schemes", () => {
    expect(() => registry.canonicalize("https://github.com/acme/../x")).toThrow(CanonicalizeError);
    expect(() => registry.canonicalize("https://github.com/acme/100%shop")).toThrow(expect.objectContaining({ code: "INVALID_REMOTE" }));
    expect(() => registry.canonicalize("file:///tmp/repo")).toThrow(expect.objectContaining({ code: "INVALID_REMOTE" }));
  });

  it("ignores disabled instances", () => {
    const r = new ProviderRegistry(buildConfig({}, { env: {} }).instances);
    expect(() => r.canonicalize("git@github.com:acme/shop.git")).toThrow(expect.objectContaining({ code: "UNKNOWN_CODE_HOST" }));
  });

  it("separates instances that share a host under different base paths", () => {
    const env = { S: "s" };
    const r = new ProviderRegistry(
      buildConfig(
        {
          providers: [
            { id: "gl", type: "gitlab", web_url: "https://code.acme.com/gitlab", oauth: { client_id: "a", client_secret: "env:S" } },
            { id: "bb", type: "bitbucket-dc", web_url: "https://code.acme.com/bitbucket", oauth: { client_id: "a", client_secret: "env:S" } },
          ],
        },
        { env },
      ).instances,
    );
    expect(r.canonicalize("https://code.acme.com/gitlab/grp/app.git").projectId).toBe("code.acme.com/gitlab/grp/app");
    expect(r.canonicalize("https://code.acme.com/bitbucket/scm/proj/app.git").projectId).toBe("code.acme.com/bitbucket/proj/app");
  });

  it("lets SSH remotes without the base path reach a lone instance under a sub-path", () => {
    const r = new ProviderRegistry(
      buildConfig(
        { providers: [{ id: "gl", type: "gitlab", web_url: "https://acme.com/gitlab", oauth: { client_id: "a", client_secret: "env:S" } }] },
        { env: { S: "s" } },
      ).instances,
    );
    expect(r.canonicalize("git@acme.com:grp/app.git").projectId).toBe("acme.com/gitlab/grp/app");
    expect(r.canonicalize("https://acme.com/gitlab/grp/app").projectId).toBe("acme.com/gitlab/grp/app");
  });
});
