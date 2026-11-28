import { describe, expect, it } from "vitest";
import { buildConfig, ConfigError } from "../src/providers/config.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { ENTERPRISE_YAML, ENV, enterpriseConfig } from "./helpers.js";

describe("provider config", () => {
  it("accepts metadata-document clients from any host by default, or only listed ones", () => {
    expect(buildConfig({}, { env: {} }).clientMetadata).toEqual({ enabled: true, allowedHosts: [] });
    const cfg = buildConfig({ hub: { client_metadata: { allowed_hosts: ["Claude.ai", "*.openai.com"] } } }, { env: {} });
    expect(cfg.clientMetadata).toEqual({ enabled: true, allowedHosts: ["claude.ai", "*.openai.com"] });
    expect(buildConfig({ hub: { client_metadata: { enabled: false } } }, { env: {} }).clientMetadata.enabled).toBe(false);
    expect(() => buildConfig({ hub: { client_metadata: { allowed_hosts: ["https://x.example"] } } }, { env: {} })).toThrow(ConfigError);
  });

  it("keeps built-in cloud hosts off until they have credentials", () => {
    const cfg = buildConfig({}, { env: {} });
    expect(cfg.instances.map((i) => [i.id, i.enabled])).toEqual([
      ["github", false],
      ["gitlab", false],
      ["bitbucket", false],
    ]);
  });

  it("enables built-ins from env credentials, with derived endpoints", () => {
    const cfg = buildConfig({}, { env: ENV });
    const gh = cfg.instances.find((i) => i.id === "github")!;
    expect(gh.enabled).toBe(true);
    expect(gh.apiUrl).toBe("https://api.github.com");
    expect(gh.oauth?.authorizeUrl).toBe("https://github.com/login/oauth/authorize");
    const bb = cfg.instances.find((i) => i.id === "bitbucket")!;
    expect(bb.apiUrl).toBe("https://api.bitbucket.org/2.0");
  });

  it("builds the GitHub App install link from its URL name", () => {
    const gh = buildConfig({}, { env: { ...ENV, AGENTHUB_GITHUB_APP_SLUG: "theagenthub-app" } }).instances.find((i) => i.id === "github")!;
    expect(gh.appInstallUrl).toBe("https://github.com/apps/theagenthub-app/installations/new");
    expect(buildConfig({}, { env: ENV }).instances.find((i) => i.id === "github")!.appInstallUrl).toBeUndefined();
    const ghes = buildConfig(
      { providers: [{ id: "acme-ghes", type: "github", web_url: "https://github.acme.com", app_slug: "hub", oauth: { client_id: "Iv1.x", client_secret: "env:S" } }] },
      { env: { S: "s" } },
    ).instances.find((i) => i.id === "acme-ghes")!;
    expect(ghes.appInstallUrl).toBe("https://github.acme.com/github-apps/hub/installations/new");
    expect(() => buildConfig({ providers: [{ id: "gitlab", app_slug: "x" }] }, { env: ENV })).toThrow(/only applies to GitHub/);
    expect(() => buildConfig({}, { env: { ...ENV, AGENTHUB_GITHUB_APP_SLUG: "Not A Slug" } })).toThrow(ConfigError);
  });

  it("derives enterprise endpoints per type", () => {
    const cfg = enterpriseConfig();
    const byId = Object.fromEntries(cfg.instances.map((i) => [i.id, i]));
    expect(byId["acme-ghes"]!.apiUrl).toBe("https://github.acme.com/api/v3");
    expect(byId["acme-gitlab"]!.apiUrl).toBe("https://git.acme.internal/api/v4");
    expect(byId["acme-gitlab"]!.oauth?.scopes).toEqual(["read_user", "read_api"]);
    expect(byId["acme-bitbucket"]!.apiUrl).toBe("https://bitbucket.acme.com/rest/api/latest");
    expect(byId["acme-bitbucket"]!.oauth?.authorizeUrl).toBe("https://bitbucket.acme.com/rest/oauth2/latest/authorize");
    expect(byId["acme-bitbucket"]!.pathPrefixes).toContain("/scm");
    expect(byId["acme-ghes"]!.oauth?.clientSecret).toBe("s1");
  });

  it("derives GHE.com data-residency endpoints", () => {
    const cfg = buildConfig(
      { providers: [{ id: "acme-ghe", type: "github", web_url: "https://acme.ghe.com", oauth: { client_id: "x", client_secret: "env:S" } }] },
      { env: { S: "y" } },
    );
    expect(cfg.instances.find((i) => i.id === "acme-ghe")!.apiUrl).toBe("https://api.acme.ghe.com");
  });

  it("refuses literal secrets", () => {
    expect(() =>
      buildConfig(
        { providers: [{ id: "x", type: "gitlab", web_url: "https://g.example", oauth: { client_id: "a", client_secret: "hunter2" } }] },
        { env: {} },
      ),
    ).toThrow(/reference/);
  });

  it("reads file: secrets", () => {
    const cfg = buildConfig(
      { providers: [{ id: "x", type: "gitlab", web_url: "https://g.example", oauth: { client_id: "a", client_secret: "file:/run/secrets/x" } }] },
      { env: {}, readFile: (p) => (p === "/run/secrets/x" ? "from-file\n" : "") },
    );
    expect(cfg.instances.find((i) => i.id === "x")!.oauth?.clientSecret).toBe("from-file");
  });

  it("fails clearly when a referenced env var is missing", () => {
    expect(() => buildConfig(ENTERPRISE_YAML, { env: {} })).toThrow(/ACME_GHES_SECRET is not set/);
  });

  it("rejects http web URLs, unknown keys and duplicate hosts", () => {
    const base = { type: "gitlab", oauth: { client_id: "a", client_secret: "env:S" } };
    const env = { S: "s" };
    expect(() => buildConfig({ providers: [{ id: "x", ...base, web_url: "http://g.example" }] }, { env })).toThrow(/https/);
    expect(() => buildConfig({ providers: [{ id: "x", ...base, web_url: "https://g.example", oops: 1 }] }, { env })).toThrow(ConfigError);
    expect(() =>
      buildConfig(
        {
          providers: [
            { id: "a", ...base, web_url: "https://g.example" },
            { id: "b", ...base, web_url: "https://g.example" },
          ],
        },
        { env },
      ),
    ).toThrow(/claimed by both/);
  });

  it("does not let operators repoint a built-in", () => {
    expect(() => buildConfig({ providers: [{ id: "github", web_url: "https://evil.example" }] }, { env: ENV })).toThrow(/cannot be changed/);
  });

  it("checks the CA bundle at load time", () => {
    const yaml = {
      providers: [{ id: "x", type: "gitlab", web_url: "https://g.example", ca_bundle: "/ca.pem", oauth: { client_id: "a", client_secret: "env:S" } }],
    };
    expect(() => buildConfig(yaml, { env: { S: "s" }, readFile: () => { throw new Error("ENOENT"); } })).toThrow(/ca_bundle: cannot read/);
    expect(() => buildConfig(yaml, { env: { S: "s" }, readFile: () => "nope" })).toThrow(/not a PEM/);
    const ok = buildConfig(yaml, { env: { S: "s" }, readFile: () => "-----BEGIN CERTIFICATE-----\n..." });
    expect(ok.instances.find((i) => i.id === "x")!.caBundlePath).toBe("/ca.pem");
  });

  it("can disable a built-in", () => {
    const cfg = buildConfig({ providers: [{ id: "gitlab", enabled: false }] }, { env: ENV });
    expect(cfg.instances.find((i) => i.id === "gitlab")!.enabled).toBe(false);
  });

  it("serves a public provider list without secrets", () => {
    const list = new ProviderRegistry(enterpriseConfig().instances).publicList();
    const text = JSON.stringify(list);
    expect(text).not.toContain("s1");
    expect(text).not.toContain("clientSecret");
    expect(list.find((p) => p.id === "acme-gitlab")!.remoteAliases).toEqual(["ssh.git.acme.internal:2222"]);
  });
});
