import { fetchFor, type FetchLike, type HttpResponse } from "./http.js";
import type { AccessLevel, ProviderInstance, RepoInfo } from "./types.js";

/**
 * Per-provider repo lookups, made with the user's own code-host token.
 * `getRepo` returns null when the repo does not exist or the user cannot see it.
 */
export interface CodeHostClient {
  getRepo(token: string, path: string): Promise<RepoInfo | null>;
  /**
   * Lookup by the host's immutable repo ID, so a renamed repo is still found. `lastKnownPath`
   * is where the repo was last seen; hosts that need part of it (Bitbucket) use it.
   */
  getRepoById?(token: string, externalId: string, lastKnownPath: string): Promise<RepoInfo | null>;
  /** Open issues, newest activity first, without pull requests. Only GitHub has it so far. */
  listIssues?(token: string, externalId: string): Promise<Issue[]>;
  /** One issue, with its text. Null when it doesn't exist or is a pull request. */
  getIssue?(token: string, externalId: string, number: number): Promise<(Issue & { body: string }) | null>;
  /** Opens an issue as the token's user. */
  createIssue?(token: string, externalId: string, input: { title: string; body: string; labels: string[]; assignToSelf: boolean }): Promise<Issue>;
  /** Assigns an open issue to the token's user. */
  assignIssueToSelf?(token: string, externalId: string, number: number): Promise<Issue>;
  /** Closes an issue, with a closing comment first when there is one. */
  closeIssue?(token: string, externalId: string, number: number, input: { reason: "completed" | "not_planned"; comment?: string | undefined }): Promise<Issue>;
  /**
   * Whether the hub's GitHub App is installed somewhere the token's user can reach. Undefined when it can't be
   * told (an error or a timeout). Only GitHub has it.
   */
  hasAppInstallation?(token: string): Promise<boolean | undefined>;
}

/** An issue as the code host gives it: everything in it was written by whoever opened or edited it. */
export interface Issue {
  number: number;
  title: string;
  url: string;
  labels: string[];
  assignees: string[];
  author: string;
  comments: number;
  updatedAt: string;
}

/**
 * The code host wouldn't give the issues: `forbidden` (the hub's app lacks the Issues permission, or isn't installed
 * on the repo), `gone` (issues are turned off), `not_found` (the repo isn't visible with this token).
 */
export class IssuesError extends Error {
  constructor(
    public readonly kind: "forbidden" | "gone" | "not_found" | "no_issue" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "IssuesError";
  }
}

export class CodeHostError extends Error {
  constructor(
    public readonly instanceId: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CodeHostError";
  }
}

export function clientFor(instance: ProviderInstance, fetchOverride?: FetchLike): CodeHostClient {
  const f = fetchFor(instance, fetchOverride);
  switch (instance.type) {
    case "github":
      return new GitHubClient(instance, f);
    case "gitlab":
      return new GitLabClient(instance, f);
    case "bitbucket-cloud":
      return new BitbucketCloudClient(instance, f);
    case "bitbucket-dc":
      return new BitbucketDataCenterClient(instance, f);
  }
}

abstract class BaseClient implements CodeHostClient {
  constructor(
    protected readonly instance: ProviderInstance,
    protected readonly fetch: FetchLike,
  ) {}

  abstract getRepo(token: string, path: string): Promise<RepoInfo | null>;

  protected headers(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "agenthub" };
  }

  /** GET JSON; null on 404 (and 403 where the host uses it for "hidden"), throws on other errors. */
  protected async get<T>(url: string, token: string, extraHeaders: Record<string, string> = {}): Promise<T | null> {
    const res: HttpResponse = await this.fetch(url, { headers: { ...this.headers(token), ...extraHeaders } });
    if (res.status === 404) return null;
    if (res.status === 401) throw new CodeHostError(this.instance.id, 401, `${this.instance.displayName} rejected the linked account's token; link it again`);
    if (!res.ok) throw new CodeHostError(this.instance.id, res.status, `${this.instance.displayName} API returned ${res.status}`);
    return (await res.json()) as T;
  }
}

// ---------------------------------------------------------------- GitHub

interface GitHubRepo {
  id: number;
  full_name: string;
  private: boolean;
  visibility?: string;
  fork?: boolean;
  parent?: { full_name: string };
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; triage?: boolean; pull?: boolean };
}

/** How long a sign-in waits to learn whether the App is installed. */
const INSTALLATION_CHECK_MS = 2000;

class GitHubClient extends BaseClient {
  async hasAppInstallation(token: string): Promise<boolean | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const body = await Promise.race([
        this.get<{ total_count?: unknown }>(`${this.instance.apiUrl}/user/installations?per_page=1`, token, { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), INSTALLATION_CHECK_MS);
        }),
      ]);
      return typeof body?.total_count === "number" ? body.total_count > 0 : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  getRepo(token: string, path: string): Promise<RepoInfo | null> {
    return this.fetchRepo(token, `${this.instance.apiUrl}/repos/${encodePath(path)}`);
  }

  getRepoById(token: string, externalId: string): Promise<RepoInfo | null> {
    return this.fetchRepo(token, `${this.instance.apiUrl}/repositories/${encodeURIComponent(externalId)}`);
  }

  async listIssues(token: string, externalId: string): Promise<Issue[]> {
    const url = `${this.instance.apiUrl}/repositories/${encodeURIComponent(externalId)}/issues?state=open&sort=updated&direction=desc&per_page=50`;
    const list = (await this.issuesGet(url, token)) as GitHubIssue[];
    // GitHub lists pull requests as issues too; they carry `pull_request`.
    return list.filter((i) => !i.pull_request).map(issueOf);
  }

  async getIssue(token: string, externalId: string, number: number): Promise<(Issue & { body: string }) | null> {
    const url = `${this.instance.apiUrl}/repositories/${encodeURIComponent(externalId)}/issues/${number}`;
    let i: GitHubIssue;
    try {
      i = (await this.issuesGet(url, token)) as GitHubIssue;
    } catch (err) {
      if (err instanceof IssuesError && err.kind === "not_found") return null;
      throw err;
    }
    if (i.pull_request) return null;
    return { ...issueOf(i), body: (i.body ?? "").slice(0, 8000) };
  }

  async createIssue(token: string, externalId: string, input: { title: string; body: string; labels: string[]; assignToSelf: boolean }): Promise<Issue> {
    const repo = await this.repoPath(token, externalId);
    const assignees = input.assignToSelf ? [await this.viewer(token)] : [];
    const i = (await this.issuesCall("POST", `${this.instance.apiUrl}/repos/${encodePath(repo)}/issues`, token, { title: input.title, body: input.body, labels: input.labels, assignees })) as GitHubIssue;
    return issueOf(i);
  }

  async assignIssueToSelf(token: string, externalId: string, number: number): Promise<Issue> {
    const repo = await this.repoPath(token, externalId);
    await this.openIssue(token, externalId, number);
    const i = (await this.issuesCall("POST", `${this.instance.apiUrl}/repos/${encodePath(repo)}/issues/${number}/assignees`, token, { assignees: [await this.viewer(token)] })) as GitHubIssue;
    return issueOf(i);
  }

  async closeIssue(token: string, externalId: string, number: number, input: { reason: "completed" | "not_planned"; comment?: string | undefined }): Promise<Issue> {
    const repo = await this.repoPath(token, externalId);
    await this.openIssue(token, externalId, number);
    const base = `${this.instance.apiUrl}/repos/${encodePath(repo)}/issues/${number}`;
    if (input.comment) await this.issuesCall("POST", `${base}/comments`, token, { body: input.comment });
    const i = (await this.issuesCall("PATCH", base, token, { state: "closed", state_reason: input.reason })) as GitHubIssue;
    return issueOf(i);
  }

  /** The issue, open and not a pull request; otherwise not found. */
  private async openIssue(token: string, externalId: string, number: number): Promise<void> {
    const i = await this.getIssue(token, externalId, number);
    if (!i) throw new IssuesError("no_issue", `there's no issue #${number} (pull requests aren't tasks)`);
  }

  /** The repo's current owner/name, found by its ID, so a renamed repo still works. */
  private async repoPath(token: string, externalId: string): Promise<string> {
    const repo = await this.getRepoById(token, externalId);
    if (!repo) throw new IssuesError("not_found", `${this.instance.displayName} didn't find this repo with your account.`);
    return repo.path;
  }

  /** The token's user, as the code host names them. */
  private async viewer(token: string): Promise<string> {
    const me = (await this.issuesCall("GET", `${this.instance.apiUrl}/user`, token)) as { login?: string };
    if (!me.login) throw new CodeHostError(this.instance.id, 500, `${this.instance.displayName} didn't say who you are`);
    return me.login;
  }

  /** GET for issues, telling a missing permission or installation apart from other failures. */
  private issuesGet(url: string, token: string): Promise<unknown> {
    return this.issuesCall("GET", url, token);
  }

  private async issuesCall(method: string, url: string, token: string, body?: unknown): Promise<unknown> {
    const res = await this.fetch(url, {
      method,
      headers: { ...this.headers(token), Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const host = this.instance.displayName;
    if (res.status === 403 && method !== "GET") {
      throw new IssuesError("forbidden", `${host} didn't let the hub change this repo's issues as you. The hub's ${host} app needs the Issues: Read and write permission, accepted by the repo's owner, and you need write access to the repo. Until then, do it on ${host} directly.`);
    }
    if (res.status === 403) {
      throw new IssuesError("forbidden", `${host} didn't let the hub read this repo's issues. The hub's ${host} app needs the Issues (read) permission and must be installed on the repo's owner; the hub's operator sets the permission, and the owner approves it. Until then, open issues on ${host} directly.`);
    }
    if (res.status === 422) {
      const detail = await res.json().catch(() => undefined) as { message?: string; errors?: Array<{ field?: string; code?: string; message?: string }> } | undefined;
      const why = detail?.errors?.map((e) => e.message ?? [e.field, e.code].filter(Boolean).join(" ")).filter(Boolean).join("; ") || detail?.message || "it refused the change";
      throw new IssuesError("invalid", `${host} refused it: ${why.slice(0, 300)}`);
    }
    if (res.status === 410) throw new IssuesError("gone", `Issues are turned off for this repo on ${host}.`);
    if (res.status === 404) throw new IssuesError("not_found", `${host} didn't find this repo's issues with your account: it may have been deleted, or the hub's app isn't installed on its owner.`);
    if (res.status === 401) throw new CodeHostError(this.instance.id, 401, `${host} rejected the linked account's token; link it again`);
    if (!res.ok) throw new CodeHostError(this.instance.id, res.status, `${host} API returned ${res.status}`);
    return res.json();
  }

  private async fetchRepo(token: string, url: string): Promise<RepoInfo | null> {
    const repo = await this.get<GitHubRepo>(url, token, {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    });
    if (!repo) return null;
    const p = repo.permissions ?? {};
    const access: AccessLevel = p.admin ? "admin" : p.maintain || p.push ? "write" : p.triage || p.pull ? "read" : "none";
    return {
      externalId: String(repo.id),
      path: repo.full_name.toLowerCase(),
      isPublic: repo.visibility ? repo.visibility === "public" : !repo.private,
      access,
      ...(repo.fork && repo.parent ? { parentPath: repo.parent.full_name.toLowerCase() } : {}),
    };
  }
}

interface GitHubIssue {
  number: number;
  title: string;
  html_url: string;
  body?: string | null;
  labels?: Array<{ name?: string } | string>;
  assignees?: Array<{ login: string }>;
  user?: { login: string } | null;
  comments?: number;
  updated_at: string;
  pull_request?: unknown;
}

function issueOf(i: GitHubIssue): Issue {
  return {
    number: i.number,
    title: i.title,
    url: i.html_url,
    labels: (i.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
    assignees: (i.assignees ?? []).map((a) => a.login),
    author: i.user?.login ?? "",
    comments: i.comments ?? 0,
    updatedAt: i.updated_at,
  };
}

// ---------------------------------------------------------------- GitLab

interface GitLabProject {
  id: number;
  path_with_namespace: string;
  visibility: "public" | "internal" | "private";
  forked_from_project?: { path_with_namespace: string };
}

class GitLabClient extends BaseClient {
  /** GitLab's project endpoint takes a numeric ID wherever it takes a path. */
  getRepoById(token: string, externalId: string): Promise<RepoInfo | null> {
    return this.getRepo(token, externalId);
  }

  async getRepo(token: string, path: string): Promise<RepoInfo | null> {
    const project = await this.get<GitLabProject>(`${this.instance.apiUrl}/projects/${encodeURIComponent(path)}`, token);
    if (!project) return null;
    const me = await this.get<{ id: number }>(`${this.instance.apiUrl}/user`, token);
    if (!me) throw new CodeHostError(this.instance.id, 404, "GitLab /user not found");
    // members/all includes access inherited from parent groups.
    const member = await this.get<{ access_level: number }>(
      `${this.instance.apiUrl}/projects/${project.id}/members/all/${me.id}`,
      token,
    );
    const level = member?.access_level ?? 0;
    // 50 owner, 40 maintainer, 30 developer, 20 reporter, 10 guest.
    let access: AccessLevel = level >= 40 ? "admin" : level >= 30 ? "write" : level >= 20 ? "read" : "none";
    // Anyone who can see a public or internal project can read its code.
    if (access === "none" && project.visibility !== "private") access = "read";
    return {
      externalId: String(project.id),
      path: project.path_with_namespace.toLowerCase(),
      isPublic: project.visibility === "public",
      access,
      ...(project.forked_from_project
        ? { parentPath: project.forked_from_project.path_with_namespace.toLowerCase() }
        : {}),
    };
  }
}

// ---------------------------------------------------------------- Bitbucket Cloud

interface BitbucketCloudRepo {
  uuid: string;
  full_name: string;
  is_private: boolean;
  parent?: { full_name: string };
}

class BitbucketCloudClient extends BaseClient {
  getRepo(token: string, path: string): Promise<RepoInfo | null> {
    return this.fetchRepo(token, `${this.instance.apiUrl}/repositories/${encodePath(path)}`);
  }

  /**
   * Bitbucket Cloud has no global lookup by repo UUID, but takes the UUID (braces
   * included, percent-encoded) in place of the slug. That follows a rename inside the
   * workspace; a repo moved to another workspace is looked up by its old path instead.
   */
  async getRepoById(token: string, externalId: string, lastKnownPath: string): Promise<RepoInfo | null> {
    const [workspace] = splitTwo(lastKnownPath);
    const byId = await this.fetchRepo(token, `${this.instance.apiUrl}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(externalId)}`);
    return byId ?? this.getRepo(token, lastKnownPath);
  }

  private async fetchRepo(token: string, url: string): Promise<RepoInfo | null> {
    const repo = await this.get<BitbucketCloudRepo>(url, token);
    if (!repo) return null;
    const access = await this.repoAccess(token, repo);
    return {
      externalId: repo.uuid,
      path: repo.full_name.toLowerCase(),
      isPublic: !repo.is_private,
      access,
      ...(repo.parent ? { parentPath: repo.parent.full_name.toLowerCase() } : {}),
    };
  }

  /**
   * The user's permission on a repo. Atlassian removed GET /user/permissions/repositories, so this asks the
   * workspace-scoped endpoint first, keeps the old one as a fallback, and last falls back to the user's role in the
   * workspace. A repo the user could fetch is at least readable, so a private repo never comes back as "none".
   */
  private async repoAccess(token: string, repo: BitbucketCloudRepo): Promise<AccessLevel> {
    const api = this.instance.apiUrl;
    const workspace = encodeURIComponent(repo.full_name.split("/")[0]!);
    const q = encodeURIComponent(`repository.full_name="${repo.full_name}"`);
    for (const url of [`${api}/user/workspaces/${workspace}/permissions/repositories?q=${q}`, `${api}/user/permissions/repositories?q=${q}`]) {
      const perm = (await this.optional<{ values?: Array<{ permission: string }> }>(url, token))?.values?.[0]?.permission;
      if (perm === "admin" || perm === "write" || perm === "read") return perm;
    }
    const role = (await this.optional<{ permission?: string }>(`${api}/user/workspaces/${workspace}/permission`, token))?.permission;
    return role === "owner" ? "admin" : "read";
  }

  /** Like get, but a 403 or 404 means "no answer here" instead of an error; a revoked token still throws. */
  private async optional<T>(url: string, token: string): Promise<T | null> {
    try {
      return await this.get<T>(url, token);
    } catch (e) {
      if (e instanceof CodeHostError && e.status === 403) return null;
      throw e;
    }
  }
}

// ---------------------------------------------------------------- Bitbucket Data Center

interface BitbucketDcRepo {
  id: number;
  slug: string;
  public: boolean;
  project: { key: string };
  origin?: { slug: string; project: { key: string } };
}

/** How far a Data Center ID lookup pages through the user's repos before giving up. */
export const DC_SCAN_PAGES = 10;

class BitbucketDataCenterClient extends BaseClient {
  /**
   * Data Center has no REST lookup by repo ID. Try the last known path first, which is
   * one request in the usual case. When it's gone or now a different repo, page through
   * the repos the user can see (at most DC_SCAN_PAGES pages) to follow a rename or a move
   * to another project.
   */
  async getRepoById(token: string, externalId: string, lastKnownPath: string): Promise<RepoInfo | null> {
    const atPath = await this.getRepo(token, lastKnownPath);
    if (atPath?.externalId === externalId) return atPath;
    let start = 0;
    for (let i = 0; i < DC_SCAN_PAGES; i++) {
      const page = await this.get<{ values: BitbucketDcRepo[]; isLastPage?: boolean; nextPageStart?: number }>(
        `${this.instance.apiUrl}/repos?limit=100&start=${start}`,
        token,
      );
      const hit = page?.values.find((r) => String(r.id) === externalId);
      if (hit) return this.getRepo(token, `${hit.project.key}/${hit.slug}`);
      if (!page || page.isLastPage !== false || page.nextPageStart === undefined) break;
      start = page.nextPageStart;
    }
    return null;
  }

  async getRepo(token: string, path: string): Promise<RepoInfo | null> {
    const [projectKey, slug] = splitTwo(path);
    const repo = await this.get<BitbucketDcRepo>(
      `${this.instance.apiUrl}/projects/${encodeURIComponent(dcKey(projectKey))}/repos/${encodeURIComponent(slug)}`,
      token,
    );
    if (!repo) return null;
    // Bitbucket DC has no "my permission on this repo" endpoint; ask the repo search to
    // filter by permission and look for this exact repo in the results.
    const has = async (permission: "REPO_ADMIN" | "REPO_WRITE"): Promise<boolean> => {
      const url = `${this.instance.apiUrl}/repos?name=${encodeURIComponent(repo.slug)}&permission=${permission}&limit=100`;
      const page = await this.get<{ values: BitbucketDcRepo[] }>(url, token);
      return (page?.values ?? []).some((r) => r.id === repo.id);
    };
    // Being able to fetch the repo at all means at least read.
    const access: AccessLevel = (await has("REPO_ADMIN")) ? "admin" : (await has("REPO_WRITE")) ? "write" : "read";
    return {
      externalId: String(repo.id),
      path: `${repo.project.key}/${repo.slug}`.toLowerCase(),
      isPublic: repo.public,
      access,
      ...(repo.origin ? { parentPath: `${repo.origin.project.key}/${repo.origin.slug}`.toLowerCase() } : {}),
    };
  }
}

function dcKey(key: string): string {
  // Personal projects are `~username`; project keys are upper case.
  return key.startsWith("~") ? key : key.toUpperCase();
}

function splitTwo(path: string): [string, string] {
  const [a, b] = path.split("/");
  if (!a || !b) throw new Error(`expected owner/repo, got ${path}`);
  return [a, b];
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}
