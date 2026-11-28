/**
 * Provider instances: every code host the hub trusts, as configured by the hub operator.
 *
 * Users never add endpoints. github.com, gitlab.com and bitbucket.org are built in;
 * enterprise and self-hosted hosts are added in the operator's config file.
 */

export const PROVIDER_TYPES = ["github", "gitlab", "bitbucket-cloud", "bitbucket-dc"] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export interface OAuthEndpoints {
  clientId: string;
  /** Resolved secret value. Never logged, never sent to clients. */
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
}

/** A remote host alias: `host` alone matches any port, `host:port` matches that port only. */
export interface RemoteAlias {
  host: string;
  port?: number;
}

export interface ProviderInstance {
  /** Stable key used by linked accounts and projects, e.g. `acme-gitlab`. */
  id: string;
  type: ProviderType;
  displayName: string;
  /** Base URL people browse, without a trailing slash. */
  webUrl: string;
  /**
   * Prefix of every project ID on this instance: lowercased host (with a non-default port)
   * plus the web URL's base path, e.g. `github.com` or `acme.com/gitlab`.
   */
  canonicalBase: string;
  /** REST API base, without a trailing slash. */
  apiUrl: string;
  /** Other hosts and ports that git remotes use for this instance. */
  remoteAliases: RemoteAlias[];
  /** Path prefixes stripped from remote paths before owner/repo, e.g. `/scm`, `/gitlab`. */
  pathPrefixes: string[];
  /** PEM CA bundle for instances with a private TLS certificate. */
  caBundlePath?: string;
  /**
   * GitHub only: where people install the hub's GitHub App, so its user tokens can see private repos.
   * Set from the App's URL name (`app_slug`, or AGENTHUB_GITHUB_APP_SLUG for github.com).
   */
  appInstallUrl?: string;
  /** Null when the instance has no OAuth credentials; such an instance is disabled. */
  oauth: OAuthEndpoints | null;
  enabled: boolean;
  builtIn: boolean;
}

/** The public view of an instance, served at `GET /api/providers`. Contains no secrets. */
export interface PublicProviderInstance {
  id: string;
  type: ProviderType;
  displayName: string;
  webUrl: string;
  canonicalBase: string;
  remoteAliases: string[];
  pathPrefixes: string[];
}

export type AccessLevel = "none" | "read" | "write" | "admin";

export const ACCESS_ORDER: Record<AccessLevel, number> = { none: 0, read: 1, write: 2, admin: 3 };

export function atLeast(level: AccessLevel, min: AccessLevel): boolean {
  return ACCESS_ORDER[level] >= ACCESS_ORDER[min];
}

/** What the hub learns about a repo from its code host, for one user. */
export interface RepoInfo {
  /** Immutable repo ID on the code host; projects are keyed by it so renames don't split history. */
  externalId: string;
  /** Current canonical path, e.g. `acme/platform/shop`. */
  path: string;
  isPublic: boolean;
  access: AccessLevel;
  /** Path of the repo this one was forked from, if any. */
  parentPath?: string;
}
