import type { ProviderType } from "./types.js";

export interface DerivedEndpoints {
  apiUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
}

/**
 * Default API and OAuth endpoints for a provider type, derived from its web URL.
 * Operators only override these when their install is unusual.
 */
export function deriveEndpoints(type: ProviderType, webUrl: string): DerivedEndpoints {
  const url = new URL(webUrl);
  const host = url.hostname.toLowerCase();
  const web = stripTrailingSlash(webUrl);

  switch (type) {
    case "github": {
      if (host === "github.com") {
        return {
          apiUrl: "https://api.github.com",
          authorizeUrl: "https://github.com/login/oauth/authorize",
          tokenUrl: "https://github.com/login/oauth/access_token",
          scopes: [],
        };
      }
      // GitHub Enterprise Cloud with data residency: acme.ghe.com -> api.acme.ghe.com
      if (host.endsWith(".ghe.com")) {
        return {
          apiUrl: `https://api.${host}`,
          authorizeUrl: `${web}/login/oauth/authorize`,
          tokenUrl: `${web}/login/oauth/access_token`,
          scopes: [],
        };
      }
      // GitHub Enterprise Server
      return {
        apiUrl: `${web}/api/v3`,
        authorizeUrl: `${web}/login/oauth/authorize`,
        tokenUrl: `${web}/login/oauth/access_token`,
        scopes: [],
      };
    }
    case "gitlab":
      return {
        apiUrl: `${web}/api/v4`,
        authorizeUrl: `${web}/oauth/authorize`,
        tokenUrl: `${web}/oauth/token`,
        scopes: ["read_user", "read_api"],
      };
    case "bitbucket-cloud":
      return {
        apiUrl: "https://api.bitbucket.org/2.0",
        authorizeUrl: "https://bitbucket.org/site/oauth2/authorize",
        tokenUrl: "https://bitbucket.org/site/oauth2/access_token",
        scopes: ["account", "repository"],
      };
    case "bitbucket-dc":
      return {
        apiUrl: `${web}/rest/api/latest`,
        authorizeUrl: `${web}/rest/oauth2/latest/authorize`,
        tokenUrl: `${web}/rest/oauth2/latest/token`,
        scopes: ["PUBLIC_REPOS", "REPO_READ"],
      };
  }
}

export function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

/** Built-in cloud instances. They are enabled once the operator supplies OAuth credentials. */
export const BUILT_IN_INSTANCES: ReadonlyArray<{
  id: string;
  type: ProviderType;
  displayName: string;
  webUrl: string;
  envPrefix: string;
}> = [
  { id: "github", type: "github", displayName: "GitHub", webUrl: "https://github.com", envPrefix: "AGENTHUB_GITHUB" },
  { id: "gitlab", type: "gitlab", displayName: "GitLab", webUrl: "https://gitlab.com", envPrefix: "AGENTHUB_GITLAB" },
  {
    id: "bitbucket",
    type: "bitbucket-cloud",
    displayName: "Bitbucket",
    webUrl: "https://bitbucket.org",
    envPrefix: "AGENTHUB_BITBUCKET",
  },
];
