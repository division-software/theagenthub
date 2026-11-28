import { buildConfig } from "../src/providers/config.js";

export const ENV = {
  AGENTHUB_GITHUB_CLIENT_ID: "gh-id",
  AGENTHUB_GITHUB_CLIENT_SECRET: "gh-secret",
  AGENTHUB_GITLAB_CLIENT_ID: "gl-id",
  AGENTHUB_GITLAB_CLIENT_SECRET: "gl-secret",
  AGENTHUB_BITBUCKET_CLIENT_ID: "bb-id",
  AGENTHUB_BITBUCKET_CLIENT_SECRET: "bb-secret",
  ACME_GHES_SECRET: "s1",
  ACME_GITLAB_SECRET: "s2",
  ACME_BB_SECRET: "s3",
};

export const ENTERPRISE_YAML = {
  hub: { base_url: "https://hub.example.com" },
  providers: [
    { id: "acme-ghes", type: "github", web_url: "https://github.acme.com", oauth: { client_id: "Iv1.abc", client_secret: "env:ACME_GHES_SECRET" } },
    {
      id: "acme-gitlab",
      type: "gitlab",
      display_name: "Acme GitLab",
      web_url: "https://git.acme.internal",
      remote_aliases: ["ssh.git.acme.internal:2222"],
      oauth: { client_id: "4f2c", client_secret: "env:ACME_GITLAB_SECRET" },
    },
    {
      id: "acme-bitbucket",
      type: "bitbucket-dc",
      web_url: "https://bitbucket.acme.com",
      remote_aliases: ["bitbucket.acme.com:7999"],
      oauth: { client_id: "agenthub", client_secret: "env:ACME_BB_SECRET" },
    },
  ],
};

export function enterpriseConfig() {
  return buildConfig(ENTERPRISE_YAML, { env: ENV });
}
