import { describe, expect, it, vi } from "vitest";
import { clientFor } from "../src/providers/clients.js";
import type { FetchLike } from "../src/providers/http.js";
import { enterpriseConfig } from "./helpers.js";

const cfg = enterpriseConfig();
const inst = (id: string) => cfg.instances.find((i) => i.id === id)!;

function fakeFetch(routes: Record<string, [number, unknown]>): { fetch: FetchLike; seen: string[]; auth: string[]; headers: Array<Record<string, string>> } {
  const headers: Array<Record<string, string>> = [];
  const seen: string[] = [];
  const auth: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push(url);
    headers.push(init?.headers ?? {});
    auth.push(init?.headers?.Authorization ?? "");
    const hit = routes[url];
    const [status, body] = hit ?? [404, {}];
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return { fetch, seen, auth, headers };
}

describe("GitHub client", () => {
  it("maps push to write and reads the fork parent, against the instance's own API", async () => {
    const { fetch, seen, auth } = fakeFetch({
      "https://github.acme.com/api/v3/repos/alice/shop": [
        200,
        { id: 9, full_name: "Alice/Shop", private: true, fork: true, parent: { full_name: "Acme/Shop" }, permissions: { push: true } },
      ],
    });
    const repo = await clientFor(inst("acme-ghes"), fetch).getRepo("tok", "alice/shop");
    expect(seen).toEqual(["https://github.acme.com/api/v3/repos/alice/shop"]);
    expect(auth[0]).toBe("Bearer tok");
    expect(repo).toEqual({ externalId: "9", path: "alice/shop", isPublic: false, access: "write", parentPath: "acme/shop" });
  });

  it("returns null for repos the user can't see", async () => {
    const { fetch } = fakeFetch({});
    expect(await clientFor(inst("github"), fetch).getRepo("tok", "acme/secret")).toBeNull();
  });

  it("surfaces a revoked token as 401", async () => {
    const { fetch } = fakeFetch({ "https://api.github.com/repos/acme/shop": [401, {}] });
    await expect(clientFor(inst("github"), fetch).getRepo("tok", "acme/shop")).rejects.toMatchObject({ status: 401 });
  });
});

describe("GitHub App installation check", () => {
  const url = "https://api.github.com/user/installations?per_page=1";
  const check = (fetch: FetchLike) => clientFor(inst("github"), fetch).hasAppInstallation!("tok");

  it("is true when the person can reach an installation, with their own token", async () => {
    const { fetch, seen, auth, headers } = fakeFetch({ [url]: [200, { total_count: 2, installations: [{ id: 1 }] }] });
    expect(await check(fetch)).toBe(true);
    expect(seen).toEqual([url]);
    expect(auth[0]).toBe("Bearer tok");
    expect(headers[0]).toMatchObject({ Accept: "application/vnd.github+json", "User-Agent": "agenthub", "X-GitHub-Api-Version": "2022-11-28" });
  });

  it("is false when there are none", async () => {
    expect(await check(fakeFetch({ [url]: [200, { total_count: 0, installations: [] }] }).fetch)).toBe(false);
  });

  it("is unknown on a rejected token, a server error, a network error or a bad body", async () => {
    expect(await check(fakeFetch({ [url]: [401, {}] }).fetch)).toBeUndefined();
    expect(await check(fakeFetch({ [url]: [500, {}] }).fetch)).toBeUndefined();
    expect(await check(fakeFetch({ [url]: [200, { nope: 1 }] }).fetch)).toBeUndefined();
    expect(await check(async () => { throw new Error("ECONNRESET"); })).toBeUndefined();
  });

  it("is unknown after 2 seconds", async () => {
    vi.useFakeTimers();
    try {
      const p = check(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(2000);
      expect(await p).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("only GitHub has it", () => {
    expect(clientFor(inst("gitlab"), fakeFetch({}).fetch).hasAppInstallation).toBeUndefined();
  });
});

describe("GitLab client", () => {
  it("uses inherited membership and maps Developer to write", async () => {
    const api = "https://git.acme.internal/api/v4";
    const { fetch } = fakeFetch({
      [`${api}/projects/platform%2Fbilling%2Fapi`]: [200, { id: 55, path_with_namespace: "platform/billing/api", visibility: "private" }],
      [`${api}/user`]: [200, { id: 3 }],
      [`${api}/projects/55/members/all/3`]: [200, { access_level: 30 }],
    });
    const repo = await clientFor(inst("acme-gitlab"), fetch).getRepo("tok", "platform/billing/api");
    expect(repo).toEqual({ externalId: "55", path: "platform/billing/api", isPublic: false, access: "write" });
  });

  it("gives non-members read on internal projects", async () => {
    const api = "https://git.acme.internal/api/v4";
    const { fetch } = fakeFetch({
      [`${api}/projects/a%2Fb`]: [200, { id: 1, path_with_namespace: "a/b", visibility: "internal" }],
      [`${api}/user`]: [200, { id: 3 }],
    });
    expect((await clientFor(inst("acme-gitlab"), fetch).getRepo("tok", "a/b"))?.access).toBe("read");
  });
});

describe("Bitbucket clients", () => {
  it("cloud: reads the permission endpoint", async () => {
    const api = "https://api.bitbucket.org/2.0";
    const q = encodeURIComponent('repository.full_name="acme/shop"');
    const { fetch } = fakeFetch({
      [`${api}/repositories/acme/shop`]: [200, { uuid: "{abc}", full_name: "acme/shop", is_private: true }],
      [`${api}/user/permissions/repositories?q=${q}`]: [200, { values: [{ permission: "admin" }] }],
    });
    expect(await clientFor(inst("bitbucket"), fetch).getRepo("tok", "acme/shop")).toEqual({
      externalId: "{abc}",
      path: "acme/shop",
      isPublic: false,
      access: "admin",
    });
  });

  it("cloud: asks the workspace-scoped permission endpoint first", async () => {
    const api = "https://api.bitbucket.org/2.0";
    const q = encodeURIComponent('repository.full_name="acme/shop"');
    const { fetch, seen } = fakeFetch({
      [`${api}/repositories/acme/shop`]: [200, { uuid: "{abc}", full_name: "acme/shop", is_private: true }],
      [`${api}/user/workspaces/acme/permissions/repositories?q=${q}`]: [200, { values: [{ permission: "write" }] }],
    });
    expect((await clientFor(inst("bitbucket"), fetch).getRepo("tok", "acme/shop"))?.access).toBe("write");
    expect(seen).toEqual([`${api}/repositories/acme/shop`, `${api}/user/workspaces/acme/permissions/repositories?q=${q}`]);
  });

  it("cloud: falls back to the workspace role when the permission endpoints are gone or forbidden", async () => {
    const api = "https://api.bitbucket.org/2.0";
    const q = encodeURIComponent('repository.full_name="acme/shop"');
    const routes: Record<string, [number, unknown]> = {
      [`${api}/repositories/acme/shop`]: [200, { uuid: "{abc}", full_name: "acme/shop", is_private: true }],
      [`${api}/user/workspaces/acme/permissions/repositories?q=${q}`]: [403, {}],
      [`${api}/user/workspaces/acme/permission`]: [200, { permission: "owner" }],
    };
    expect((await clientFor(inst("bitbucket"), fakeFetch(routes).fetch).getRepo("tok", "acme/shop"))?.access).toBe("admin");

    routes[`${api}/user/workspaces/acme/permission`] = [200, { permission: "collaborator" }];
    expect((await clientFor(inst("bitbucket"), fakeFetch(routes).fetch).getRepo("tok", "acme/shop"))?.access).toBe("read");

    // A private repo the user could fetch is readable even when no endpoint answers.
    delete routes[`${api}/user/workspaces/acme/permission`];
    expect((await clientFor(inst("bitbucket"), fakeFetch(routes).fetch).getRepo("tok", "acme/shop"))?.access).toBe("read");
  });

  it("cloud: a revoked token on the permission lookup still surfaces as 401", async () => {
    const api = "https://api.bitbucket.org/2.0";
    const q = encodeURIComponent('repository.full_name="acme/shop"');
    const { fetch } = fakeFetch({
      [`${api}/repositories/acme/shop`]: [200, { uuid: "{abc}", full_name: "acme/shop", is_private: true }],
      [`${api}/user/workspaces/acme/permissions/repositories?q=${q}`]: [401, {}],
    });
    await expect(clientFor(inst("bitbucket"), fetch).getRepo("tok", "acme/shop")).rejects.toMatchObject({ status: 401 });
  });

  it("data center: upper-cases project keys and detects write via the filtered repo search", async () => {
    const api = "https://bitbucket.acme.com/rest/api/latest";
    const repo = { id: 77, slug: "repo", public: false, project: { key: "PROJ" } };
    const { fetch, seen } = fakeFetch({
      [`${api}/projects/PROJ/repos/repo`]: [200, repo],
      [`${api}/repos?name=repo&permission=REPO_ADMIN&limit=100`]: [200, { values: [] }],
      [`${api}/repos?name=repo&permission=REPO_WRITE&limit=100`]: [200, { values: [repo] }],
    });
    const info = await clientFor(inst("acme-bitbucket"), fetch).getRepo("tok", "proj/repo");
    expect(seen[0]).toBe(`${api}/projects/PROJ/repos/repo`);
    expect(info).toEqual({ externalId: "77", path: "proj/repo", isPublic: false, access: "write" });
  });

  it("cloud: finds a renamed repo by its UUID inside the workspace", async () => {
    const api = "https://api.bitbucket.org/2.0";
    const q = encodeURIComponent('repository.full_name="acme/store"');
    const { fetch, seen } = fakeFetch({
      [`${api}/repositories/acme/%7Babc%7D`]: [200, { uuid: "{abc}", full_name: "acme/store", is_private: true }],
      [`${api}/user/permissions/repositories?q=${q}`]: [200, { values: [{ permission: "write" }] }],
    });
    const info = await clientFor(inst("bitbucket"), fetch).getRepoById!("tok", "{abc}", "acme/shop");
    expect(seen[0]).toBe(`${api}/repositories/acme/%7Babc%7D`);
    expect(info).toEqual({ externalId: "{abc}", path: "acme/store", isPublic: false, access: "write" });
  });

  it("cloud: falls back to the last known path when the UUID isn't in that workspace", async () => {
    const api = "https://api.bitbucket.org/2.0";
    const { fetch, seen } = fakeFetch({
      [`${api}/repositories/acme/shop`]: [200, { uuid: "{other}", full_name: "acme/shop", is_private: false }],
    });
    const info = await clientFor(inst("bitbucket"), fetch).getRepoById!("tok", "{abc}", "acme/shop");
    expect(seen.slice(0, 2)).toEqual([`${api}/repositories/acme/%7Babc%7D`, `${api}/repositories/acme/shop`]);
    // A different repo now sits at the old path; the access check sees the ID mismatch.
    expect(info?.externalId).toBe("{other}");
  });

  it("data center: uses the last known path when the ID still matches", async () => {
    const api = "https://bitbucket.acme.com/rest/api/latest";
    const repo = { id: 77, slug: "repo", public: false, project: { key: "PROJ" } };
    const { fetch, seen } = fakeFetch({
      [`${api}/projects/PROJ/repos/repo`]: [200, repo],
      [`${api}/repos?name=repo&permission=REPO_ADMIN&limit=100`]: [200, { values: [repo] }],
    });
    const info = await clientFor(inst("acme-bitbucket"), fetch).getRepoById!("tok", "77", "proj/repo");
    expect(info).toMatchObject({ externalId: "77", access: "admin" });
    expect(seen.some((u) => u.includes("/repos?limit="))).toBe(false);
  });

  it("data center: pages through visible repos to follow a rename or a move", async () => {
    const api = "https://bitbucket.acme.com/rest/api/latest";
    const moved = { id: 77, slug: "renamed", public: false, project: { key: "NEW" } };
    const { fetch, seen } = fakeFetch({
      [`${api}/repos?limit=100&start=0`]: [200, { values: [{ id: 1, slug: "a", project: { key: "X" } }], isLastPage: false, nextPageStart: 100 }],
      [`${api}/repos?limit=100&start=100`]: [200, { values: [moved], isLastPage: true }],
      [`${api}/projects/NEW/repos/renamed`]: [200, moved],
      [`${api}/repos?name=renamed&permission=REPO_ADMIN&limit=100`]: [200, { values: [] }],
      [`${api}/repos?name=renamed&permission=REPO_WRITE&limit=100`]: [200, { values: [moved] }],
    });
    const info = await clientFor(inst("acme-bitbucket"), fetch).getRepoById!("tok", "77", "proj/repo");
    expect(seen[0]).toBe(`${api}/projects/PROJ/repos/repo`);
    expect(info).toEqual({ externalId: "77", path: "new/renamed", isPublic: false, access: "write" });
  });

  it("data center: gives up after a bounded scan", async () => {
    const api = "https://bitbucket.acme.com/rest/api/latest";
    const routes: Record<string, [number, unknown]> = {};
    for (let i = 0; i < 20; i++) routes[`${api}/repos?limit=100&start=${i * 100}`] = [200, { values: [], isLastPage: false, nextPageStart: (i + 1) * 100 }];
    const { fetch, seen } = fakeFetch(routes);
    expect(await clientFor(inst("acme-bitbucket"), fetch).getRepoById!("tok", "77", "proj/repo")).toBeNull();
    expect(seen.filter((u) => u.includes("/repos?limit=")).length).toBe(10);
  });
});
