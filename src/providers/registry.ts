import type { ProviderInstance, PublicProviderInstance } from "./types.js";

/**
 * Turns git remote URLs into canonical project IDs, using the operator's provider instances.
 *
 * Canonicalisation happens on the hub, so the CLI and the hub can never disagree.
 * Project ID = `<instance canonicalBase>/<owner>/…/<repo>`, lowercased, without scheme,
 * user, port, path prefix or `.git`.
 */

export type CanonicalizeErrorCode = "INVALID_REMOTE" | "UNKNOWN_CODE_HOST" | "INVALID_REPO_PATH";

export class CanonicalizeError extends Error {
  constructor(
    public readonly code: CanonicalizeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalizeError";
  }
}

export interface CanonicalProject {
  instance: ProviderInstance;
  /** Repo path on the instance, e.g. `acme/platform/shop` or `~alice/tools` (Bitbucket DC). */
  path: string;
  /** Canonical project ID, e.g. `gitlab.com/acme/platform/shop`. */
  projectId: string;
}

interface ParsedRemote {
  host: string;
  port?: number;
  path: string;
}

/** Parses scp-like (`git@host:owner/repo.git`) and URL (`ssh://`, `https://`, `git://`) remotes. */
export function parseRemote(remote: string): ParsedRemote {
  const r = remote.trim();
  if (!r) throw new CanonicalizeError("INVALID_REMOTE", "empty remote");

  // scp-like syntax: [user@]host:path, where the colon comes before any slash and no scheme.
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(r);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(r)) {
    return { host: scp[1]!.toLowerCase(), path: scp[2]! };
  }

  let url: URL;
  try {
    url = new URL(r);
  } catch {
    // Allow a bare project ID like `github.com/acme/shop`.
    try {
      url = new URL("https://" + r);
    } catch {
      throw new CanonicalizeError("INVALID_REMOTE", `cannot parse remote "${remote}"`);
    }
  }
  if (!["https:", "http:", "ssh:", "git:", "git+ssh:", "ssh+git:"].includes(url.protocol)) {
    throw new CanonicalizeError("INVALID_REMOTE", `unsupported remote scheme ${url.protocol}`);
  }
  if (url.search || url.hash) throw new CanonicalizeError("INVALID_REMOTE", "remote must not have a query or fragment");
  const port = url.port ? Number(url.port) : undefined;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    throw new CanonicalizeError("INVALID_REMOTE", "the remote's path has a % that isn't part of a valid escape");
  }
  return {
    host: url.hostname.toLowerCase(),
    ...(port !== undefined ? { port } : {}),
    path,
  };
}

export class ProviderRegistry {
  private readonly byId = new Map<string, ProviderInstance>();

  constructor(instances: ProviderInstance[]) {
    for (const i of instances) this.byId.set(i.id, i);
  }

  get(id: string): ProviderInstance | undefined {
    return this.byId.get(id);
  }

  enabled(): ProviderInstance[] {
    return [...this.byId.values()].filter((i) => i.enabled);
  }

  all(): ProviderInstance[] {
    return [...this.byId.values()];
  }

  /** Public view for `GET /api/providers`: hosts and aliases only, never secrets. */
  publicList(): PublicProviderInstance[] {
    return this.enabled().map((i) => ({
      id: i.id,
      type: i.type,
      displayName: i.displayName,
      webUrl: i.webUrl,
      canonicalBase: i.canonicalBase,
      remoteAliases: i.remoteAliases.map((a) => (a.port ? `${a.host}:${a.port}` : a.host)),
      pathPrefixes: i.pathPrefixes,
    }));
  }

  /** Maps a raw git remote URL (or a project ID) to its instance and canonical project ID. */
  canonicalize(remote: string): CanonicalProject {
    const parsed = parseRemote(remote);
    const instance = this.matchInstance(parsed);
    if (!instance) {
      throw new CanonicalizeError(
        "UNKNOWN_CODE_HOST",
        `${parsed.host}${parsed.port ? ":" + parsed.port : ""} is not a code host this hub is configured for; ask the hub operator to add it`,
      );
    }

    let path = "/" + parsed.path.replace(/^\/+/, "").replace(/\/+$/, "");
    const lower = path.toLowerCase();
    for (const prefix of instance.pathPrefixes) {
      if (prefix && (lower === prefix || lower.startsWith(prefix + "/"))) {
        path = path.slice(prefix.length);
        break;
      }
    }
    path = path.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();

    validateRepoPath(instance, path);
    return { instance, path, projectId: `${instance.canonicalBase}/${path}` };
  }

  private matchInstance(r: ParsedRemote): ProviderInstance | undefined {
    const candidates = this.enabled();
    // 1. An alias with an explicit port beats everything.
    if (r.port !== undefined) {
      const exact = candidates.find((i) => i.remoteAliases.some((a) => a.host === r.host && a.port === r.port));
      if (exact) return exact;
    }
    // 2. Web host. Several instances may share a host under different base paths
    //    (acme.com/gitlab and acme.com/bitbucket): the longest base path that prefixes
    //    the remote path wins, then an instance at the host root. A lone instance on the
    //    host also takes remotes without its base path (SSH remotes never carry it).
    const onHost = candidates.filter((i) => hostOf(i) === r.host);
    if (onHost.length === 1) return onHost[0];
    if (onHost.length > 1) {
      const lowerPath = "/" + r.path.replace(/^\/+/, "").toLowerCase();
      const withBase = onHost
        .filter((i) => {
          const base = basePathOf(i);
          return base && (lowerPath === base || lowerPath.startsWith(base + "/"));
        })
        .sort((a, b) => basePathOf(b).length - basePathOf(a).length);
      return withBase[0] ?? onHost.find((i) => !basePathOf(i));
    }
    // 3. Host-only alias.
    return candidates.find((i) => i.remoteAliases.some((a) => a.host === r.host && a.port === undefined));
  }
}

function hostOf(i: ProviderInstance): string {
  return new URL(i.webUrl).hostname.toLowerCase();
}

function basePathOf(i: ProviderInstance): string {
  const slash = i.canonicalBase.indexOf("/");
  return slash === -1 ? "" : i.canonicalBase.slice(slash);
}

const SEGMENT = /^[a-z0-9_.~-]+$/;

function validateRepoPath(instance: ProviderInstance, path: string): void {
  const segs = path.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || !SEGMENT.test(s))) {
    throw new CanonicalizeError("INVALID_REPO_PATH", `"${path}" is not a valid repo path`);
  }
  const exactlyTwo = instance.type !== "gitlab";
  if (exactlyTwo ? segs.length !== 2 : segs.length < 2) {
    throw new CanonicalizeError(
      "INVALID_REPO_PATH",
      exactlyTwo ? `${instance.displayName} repos are owner/repo, got "${path}"` : `GitLab repos are group/…/repo, got "${path}"`,
    );
  }
}
