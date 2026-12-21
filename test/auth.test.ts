import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discoverOAuthServerInfo, extractResourceMetadataUrl, selectResourceURL, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { HubTokenAuthenticator } from "../src/auth/authenticator.js";
import type { CodeHostAuth } from "../src/auth/codehost.js";
import { CLI_CLIENT_ID, AuthServer, redirectMatches, validRedirect } from "../src/auth/server.js";
import pg from "pg";
import { BOT_CLIENT_PREFIX } from "../src/auth/bots.js";
import { ClientMetadataResolver } from "../src/auth/cimd.js";
import { randomToken, sha256 } from "../src/auth/crypto.js";
import { MemoryAuthStore, type AuthStore } from "../src/auth/store.js";
import { migrate } from "../src/db/migrate.js";
import { PgStore } from "../src/db/pg-store.js";
import { Sealer } from "../src/db/seal.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore, type Store } from "../src/projects/store.js";
import { buildConfig } from "../src/providers/config.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { ENTERPRISE_YAML, ENV } from "./helpers.js";

let clock = new Date("2026-11-11T12:00:00Z");
const now = () => clock;
let base = "";

// Runs against Postgres when AGENTHUB_TEST_DATABASE_URL is set (in its own schema), else in memory.
let store: Store = new MemoryStore();
let authStore: AuthStore = new MemoryAuthStore();
let pool: pg.Pool | undefined;
// Fake code hosts: code "alice-code" signs in as alice, "bob-code" as bob.
const codeHost: CodeHostAuth = {
  async exchange(_i, code) {
    return { accessToken: `${code}-token`, refreshToken: "r", expiresAt: new Date(clock.getTime() + 8 * 3600e3) };
  },
  async refresh() {
    throw new Error("not used here");
  },
  async identify(_i, token) {
    const who = token.split("-")[0]!;
    return { providerUserId: `id-${who}`, username: who === "alice" ? "Alice" : who };
  },
};

// Client ID Metadata Documents the fake web serves.
const APP_ID = "https://app.example/oauth/client.json";
const docs: Record<string, unknown> = {
  [APP_ID]: { client_id: APP_ID, client_name: "Example Harness", redirect_uris: ["http://127.0.0.1/callback"] },
  "https://evil.example/c.json": { client_id: "https://other.example/c.json", client_name: "Claude Code", redirect_uris: ["http://127.0.0.1/cb"] },
};
let docFetches = 0;
const clientMetadata = new ClientMetadataResolver({
  now: () => clock.getTime(),
  fetch: async (url) => {
    docFetches++;
    const doc = docs[url];
    return doc
      ? { status: 200, contentType: "application/json", cacheControl: "max-age=600", body: JSON.stringify(doc) }
      : { status: 404, contentType: "text/html", cacheControl: "", body: "" };
  },
});

// What the fake GitHub says about the App being installed for the person; `checks` counts the questions asked.
let appInstalled: boolean | undefined = undefined;
let appChecks: string[] = [];

let server: ReturnType<typeof createApp>;
let authServer: AuthServer;

beforeAll(async () => {
  const dbUrl = process.env.AGENTHUB_TEST_DATABASE_URL;
  if (dbUrl) {
    const admin = new pg.Pool({ connectionString: dbUrl });
    await admin.query("DROP SCHEMA IF EXISTS auth_e2e CASCADE; CREATE SCHEMA auth_e2e;");
    await admin.end();
    pool = new pg.Pool({ connectionString: dbUrl, options: "-c search_path=auth_e2e" });
    await migrate(pool);
    const pgStore = new PgStore(pool, new Sealer(Buffer.alloc(32, 1).toString("base64")));
    store = pgStore;
    authStore = pgStore;
  }
  server = createApp({} as never); // replaced below once we know the port
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = buildConfig({ ...ENTERPRISE_YAML, hub: undefined }, { env: { ...ENV, AGENTHUB_BASE_URL: base } });
  const registry = new ProviderRegistry(config.instances);
  authServer = new AuthServer({ config, registry, store, auth: authStore, codeHost, sessionSecret: "x".repeat(32), now, clientMetadata,
    clients: () => ({ getRepo: async () => null, hasAppInstallation: async (token) => (appChecks.push(token), appInstalled) }),
  });
  await authServer.init();
  const auth = new HubTokenAuthenticator(authStore, authServer.resource, now, { orchestrator: authServer.orchestratorResource, launcher: authServer.launcherResource });
  const joins = new JoinService({ config, registry, store, clients: () => ({ getRepo: async () => null }), now });
  server.removeAllListeners("request");
  const real = createApp({ config, registry, store, joins, messages: new MessagingService({ store, registry, now }), auth, authServer });
  server.on("request", (req, res) => real.emit("request", req, res));
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await pool?.end();
});

const get = (path: string, cookie?: string) =>
  fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
const postForm = (path: string, form: Record<string, string>, cookie?: string) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(form).toString(),
  });
const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");

/** Walks picker -> code host -> callback, as a browser would. Returns the final response. */
async function signInThroughCodeHost(start: Response, instanceId: string, code: string, cookie = "") {
  let res = start;
  if (res.status === 200) {
    const pickHref = new RegExp(`href="(/oauth/login/${instanceId}\\?txn=[^"]+)"`).exec(await res.text())![1]!;
    res = await get(pickHref.replace(/&amp;/g, "&"), cookie);
  }
  expect(res.status).toBe(302);
  const providerUrl = new URL(res.headers.get("location")!);
  const state = providerUrl.searchParams.get("state")!;
  const txnCookie = cookiesOf(res);
  return { providerUrl, callback: await get(`/oauth/callback/${instanceId}?code=${code}&state=${state}`, [cookie, txnCookie].filter(Boolean).join("; ")) };
}

/** Answers the page a device sign-in ends on ("Connect this device?"), in the browser that signed in. */
async function answerDevice(callback: Response, decision: "allow" | "deny" = "allow", cookie = cookiesOf(callback)) {
  const txn = /name="txn" value="([^"]+)"/.exec(await callback.clone().text())![1]!;
  return postForm("/oauth/consent", { txn, decision }, cookie);
}

describe("discovery", () => {
  it("publishes protected-resource and authorization-server metadata", async () => {
    const pr = await (await get("/.well-known/oauth-protected-resource")).json();
    expect(pr).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base] });
    const as = await (await get("/.well-known/oauth-authorization-server")).json();
    expect(as).toMatchObject({ code_challenge_methods_supported: ["S256"], device_authorization_endpoint: `${base}/oauth/device_authorization` });
  });

  it("points 401s on /mcp at the metadata", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`${base}/.well-known/oauth-protected-resource`);
  });

  it("rejects browser requests from other origins", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}", headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });
});

describe("client ID metadata documents", () => {
  const verifier = "m".repeat(50);
  const redirectUri = "http://127.0.0.1:40001/callback";
  const authorize = (clientId: string, redirect = redirectUri) =>
    get(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: s256(verifier), code_challenge_method: "S256", state: "s1" })}`);

  it("is advertised", async () => {
    const as = (await (await get("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(as.client_id_metadata_document_supported).toBe(true);
  });

  it("shows where the app is from before sign-in, then issues tokens to the URL client_id", async () => {
    const page = await authorize(APP_ID);
    expect(page.status).toBe(200);
    const body = await page.clone().text();
    expect(body).toContain("Example Harness");
    expect(body).toContain("<strong>app.example</strong>");
    expect(body).toContain("returns to <strong>127.0.0.1</strong>");
    expect(body).toContain("continue only if you just started it yourself");

    const { callback } = await signInThroughCodeHost(page, "github", "carol-code");
    const back = new URL(callback.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(redirectUri);
    const res = await postForm("/oauth/token", { grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: redirectUri, client_id: APP_ID, code_verifier: verifier });
    expect(res.status).toBe(200);
    const tok = (await res.json()) as { access_token: string; refresh_token: string };

    // Refreshing doesn't fetch the document again.
    const before = docFetches;
    const refreshed = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: APP_ID });
    expect(refreshed.status).toBe(200);
    expect(docFetches).toBe(before);
  });

  it("caches documents", async () => {
    const before = docFetches;
    await authorize(APP_ID);
    await authorize(APP_ID);
    expect(docFetches).toBe(before);
  });

  it("refuses redirects the document doesn't list, mismatched documents and missing ones", async () => {
    const bad = await authorize(APP_ID, "https://attacker.example/cb");
    expect(bad.status).toBe(400);
    expect(bad.headers.get("location")).toBeNull();

    const mismatch = await authorize("https://evil.example/c.json", "http://127.0.0.1/cb");
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).toContain("client_id doesn&#39;t match its URL");

    const missing = await authorize("https://gone.example/c.json");
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("HTTP 404");

    const privateHost = await authorize("https://10.0.0.1/c.json");
    expect(await privateHost.text()).toContain("not an IP address");
  });
});

describe("authorization code flow", () => {
  const verifier = "v".repeat(50);
  const redirectUri = "http://127.0.0.1:33418/callback";
  let clientId = "";
  let refresh = "";

  it("registers a public client", async () => {
    const res = await fetch(`${base}/oauth/register`, {
      method: "POST",
      body: JSON.stringify({ client_name: "Claude Code", redirect_uris: ["http://127.0.0.1/callback"] }),
    });
    expect(res.status).toBe(201);
    clientId = ((await res.json()) as { client_id: string }).client_id;
  });

  it("refuses non-loopback http redirects and confidential clients", async () => {
    const bad = await fetch(`${base}/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: ["http://example.com/cb"] }) });
    expect(bad.status).toBe(400);
    const conf = await fetch(`${base}/oauth/register`, {
      method: "POST",
      body: JSON.stringify({ redirect_uris: ["https://a.example/cb"], token_endpoint_auth_method: "client_secret_basic" }),
    });
    expect(conf.status).toBe(400);
  });

  it("signs in through a code host and issues hub tokens", async () => {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri, // any loopback port matches
      code_challenge: s256(verifier),
      code_challenge_method: "S256",
      state: "xyz",
    });
    const picker = await get(`/oauth/authorize?${q}`);
    expect(picker.status).toBe(200);
    const { providerUrl, callback } = await signInThroughCodeHost(picker, "acme-gitlab", "alice-code");
    expect(providerUrl.origin + providerUrl.pathname).toBe("https://git.acme.internal/oauth/authorize");
    expect(providerUrl.searchParams.get("redirect_uri")).toBe(`${base}/oauth/callback/acme-gitlab`);

    expect(callback.status).toBe(302);
    const back = new URL(callback.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(redirectUri);
    expect(back.searchParams.get("state")).toBe("xyz");

    // The code-host token stays on the hub.
    const user = await authStore.findUserByIdentity("acme-gitlab", "id-alice");
    expect(user?.login).toBe("alice");
    expect((await store.getLinkedAccount(user!.id, "acme-gitlab"))?.accessToken).toBe("alice-code-token");

    const wrongVerifier = await postForm("/oauth/token", {
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: "w".repeat(50),
    });
    expect(wrongVerifier.status).toBe(400);
  });

  it("exchanges a code once, with PKCE, and the token works on /mcp", async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256" });
    const { callback } = await signInThroughCodeHost(await get(`/oauth/authorize?${q}`), "github", "alice-code");
    const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
    const form = { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier };
    const res = await postForm("/oauth/token", form);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const tok = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(tok.expires_in).toBe(3600);
    refresh = tok.refresh_token;

    // Same person on two code hosts? Here alice signed in via github too: a separate identity, so a new user.
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("alice-2");

    expect((await postForm("/oauth/token", form)).status).toBe(400); // single use
  });

  it("rotates refresh tokens, tolerates a parallel refresh, and revokes the family on late reuse", async () => {
    const r1 = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
    expect(r1.status).toBe(200);
    const t1 = (await r1.json()) as { access_token: string; refresh_token: string };

    clock = new Date(clock.getTime() + 10_000); // a second hook process, 10 s later, with the old token
    const r2 = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
    expect(r2.status).toBe(200);

    clock = new Date(clock.getTime() + 60_000); // the old token again, past the grace window
    const r3 = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
    expect(r3.status).toBe(400);
    // The whole family is gone, including the token issued in r1.
    const r4 = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: clientId });
    expect(r4.status).toBe(400);
  });

  it("expires access tokens after an hour", async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256" });
    const { callback } = await signInThroughCodeHost(await get(`/oauth/authorize?${q}`), "github", "alice-code");
    const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
    const tok = (await (await postForm("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier })).json()) as { access_token: string };
    clock = new Date(clock.getTime() + 3601_000);
    const mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}` }, body: "{}" });
    expect(mcp.status).toBe(401);
    // The authenticator can tell such a token from an unknown one (the events stream ends differently for it).
    const auth = new HubTokenAuthenticator(authStore, authServer.resource, () => clock);
    const req = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as Parameters<typeof auth.expired>[0];
    expect(await auth.expired(req(tok.access_token))).toBe(true);
    expect(await auth.expired(req("aha_unknown"))).toBe(false);
    expect(await auth.expired(req(""))).toBe(false);
  });

  it("offers the last used code host first on the next sign-in", async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256" });
    const { callback } = await signInThroughCodeHost(await get(`/oauth/authorize?${q}`), "acme-gitlab", "alice-code");
    const last = callback.headers.getSetCookie().find((c) => c.startsWith("ah_last_host="))!;
    expect(last).toContain("ah_last_host=acme-gitlab");
    expect(last).toContain("HttpOnly");
    const again = await get(`/oauth/authorize?${q}`, last.split(";")[0]!);
    expect(again.status).toBe(200); // still shown: the person sees who is asking
    expect(/class="btn primary" href="\/oauth\/login\/([a-z-]+)/.exec(await again.text())![1]).toBe("acme-gitlab");
  });

  it("refuses a callback opened in another browser", async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256" });
    const picker = await get(`/oauth/authorize?${q}`);
    const href = /href="(\/oauth\/login\/github\?txn=[^"]+)"/.exec(await picker.text())![1]!;
    const toHost = await get(href);
    const state = new URL(toHost.headers.get("location")!).searchParams.get("state")!;
    const res = await get(`/oauth/callback/github?code=bob-code&state=${state}`); // no ah_txn cookie
    expect(res.status).toBe(400);
  });

  it("shows errors instead of redirecting to unregistered URIs, and requires S256", async () => {
    const evil = await get(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb" })}`);
    expect(evil.status).toBe(400);
    expect(evil.headers.get("location")).toBeNull();
    const plain = await get(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: "x".repeat(43), code_challenge_method: "plain" })}`);
    expect(new URL(plain.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });
});

describe("browser sessions", () => {
  const dashboard = (cookie: string) => get("/dashboard", cookie);
  const signedIn = async (cookie: string) => !(await (await dashboard(cookie)).text()).includes("Sign in");
  async function browserSession() {
    const picker = await get("/dashboard/login");
    const { callback } = await signInThroughCodeHost(picker, "github", "frank-code");
    return cookiesOf(callback).split("; ").find((c) => c.startsWith("ah_session="))!;
  }
  const tick = () => (clock = new Date(clock.getTime() + 1000));

  it("sign-out ends every browser session of the person from before it, and not one made after", async () => {
    const laptop = await browserSession();
    tick();
    const phone = await browserSession();
    expect(await signedIn(laptop)).toBe(true);
    expect(await signedIn(phone)).toBe(true);
    tick();
    const out = await fetch(`${base}/dashboard/logout`, { method: "POST", redirect: "manual", headers: { cookie: laptop } });
    expect(out.status).toBe(302);
    expect(await signedIn(laptop)).toBe(false);
    expect(await signedIn(phone)).toBe(false);
    tick();
    expect(await signedIn(await browserSession())).toBe(true);
  });

  it("keeps a cookie from before sessions carried an issue time working until it expires", async () => {
    const { signSession } = await import("../src/auth/crypto.js");
    const user = (await authStore.findUserByIdentity("github", "id-frank"))!;
    const old = `ah_session=${signSession(user.id, new Date(clock.getTime() + 3600e3), "x".repeat(32))}`;
    expect(await signedIn(old)).toBe(true);
    tick();
    await fetch(`${base}/dashboard/logout`, { method: "POST", redirect: "manual", headers: { cookie: await browserSession() } });
    expect(await signedIn(old)).toBe(true); // no issue time: valid until it expires
  });
});

describe("consent for web apps", () => {
  const verifier = "w".repeat(50);
  const webRedirect = "https://webapp.example/cb";
  let webClient = "";
  const authorizeUrl = (clientId: string, redirect: string) =>
    `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: s256(verifier), code_challenge_method: "S256", state: "ws" })}`;
  const signInTo = async (clientId: string, redirect: string) => {
    const { callback } = await signInThroughCodeHost(await get(authorizeUrl(clientId, redirect)), "github", "erin-code");
    return { callback, session: cookiesOf(callback).split("; ").find((c) => c.startsWith("ah_session="))! };
  };
  const txnOf = async (page: Response) => /name="txn" value="([^"]+)"/.exec(await page.text())![1]!;

  it("registers a client with an https redirect", async () => {
    const res = await fetch(`${base}/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: "Web App", redirect_uris: [webRedirect] }) });
    expect(res.status).toBe(201);
    webClient = ((await res.json()) as { client_id: string }).client_id;
  });

  it("shows a refused request here instead of sending the browser to an https redirect", async () => {
    const good = { response_type: "code", client_id: webClient, redirect_uri: webRedirect, code_challenge: s256(verifier), code_challenge_method: "S256" };
    // Anyone can register an app, so an error redirect would let a hub link lead to any site, before anyone signed in.
    for (const wrong of [{ response_type: "token" }, { code_challenge_method: "plain" }, { resource: "https://other.example/mcp" }]) {
      const res = await get(`/oauth/authorize?${new URLSearchParams({ ...good, ...wrong })}`);
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.text()).toContain("Request refused");
    }
  });

  it("asks before issuing a code to an https redirect, and issues it only after Allow", async () => {
    const { callback, session } = await signInTo(webClient, webRedirect);
    expect(callback.status).toBe(200);
    expect(callback.headers.get("location")).toBeNull();
    const body = await callback.clone().text();
    expect(body).toContain("Allow an app?");
    expect(body).not.toContain("orchestrator");
    expect(body).toContain("Sign-in returns to <strong>webapp.example</strong>");
    const res = await postForm("/oauth/consent", { txn: await txnOf(callback), decision: "allow" }, session);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(webRedirect);
    expect(back.searchParams.get("code")).toMatch(/^ahk_/);
    expect(back.searchParams.get("state")).toBe("ws");
  });

  it("sends the app away with access_denied, and no code, on Deny", async () => {
    const { callback, session } = await signInTo(webClient, webRedirect);
    const res = await postForm("/oauth/consent", { txn: await txnOf(callback), decision: "deny" }, session);
    const back = new URL(res.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("error_description")).not.toContain("orchestrator");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("gives a loopback redirect its code directly: it can only reach the person's own machine", async () => {
    const loop = await (await fetch(`${base}/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: "Local", redirect_uris: ["http://localhost/cb"] }) })).json() as { client_id: string };
    for (const redirect of ["http://localhost:5555/cb", "http://localhost/cb"]) {
      const { callback } = await signInTo(loop.client_id, redirect);
      expect(callback.status).toBe(302);
      expect(new URL(callback.headers.get("location")!).searchParams.get("code")).toMatch(/^ahk_/);
    }
  });

  it("still asks for the orchestrator, even on a loopback redirect", async () => {
    const loop = await (await fetch(`${base}/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: "Local", redirect_uris: ["http://127.0.0.1/cb"] }) })).json() as { client_id: string };
    const { callback } = await signInThroughCodeHost(await get(authorizeUrl(loop.client_id, "http://127.0.0.1:1234/cb").replace("/oauth/authorize", "/oauth/orchestrator/authorize")), "github", "erin-code");
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain("Allow an orchestrator?");
  });
});

describe("device flow", () => {
  it("signs in the CLI", async () => {
    const start = await postForm("/oauth/device_authorization", { client_id: CLI_CLIENT_ID });
    const d = (await start.json()) as { device_code: string; user_code: string; verification_uri: string; interval: number };
    expect(d.user_code).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(d.verification_uri).toBe(`${base}/device`);

    const poll = () => postForm("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: CLI_CLIENT_ID });
    expect(((await (await poll()).json()) as { error: string }).error).toBe("authorization_pending");
    expect(((await (await poll()).json()) as { error: string }).error).toBe("slow_down");

    const entered = await postForm("/device", { user_code: d.user_code.toLowerCase().replace("-", " ") });
    const { callback } = await signInThroughCodeHost(entered, "acme-ghes", "bob-code");
    expect(callback.status).toBe(200);
    const allowed = await answerDevice(callback);
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain("Signed in as bob");

    clock = new Date(clock.getTime() + 20_000);
    const ok = await poll();
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { access_token: string }).access_token).toMatch(/^aha_/);
    expect(((await (await poll()).json()) as { error: string }).error).toBe("invalid_grant"); // single use
  });

  describe("the Allow step", () => {
    async function opened(resource?: string, signInAfterMs = 0) {
      const d = (await (await postForm("/oauth/device_authorization", { client_id: CLI_CLIENT_ID, ...(resource ? { resource } : {}) })).json()) as { device_code: string; user_code: string };
      clock = new Date(clock.getTime() + signInAfterMs);
      // Someone else entered the code; the person only opens the sign-in link that came back, in their own browser.
      const { callback } = await signInThroughCodeHost(await postForm("/device", { user_code: d.user_code }), "acme-ghes", "bob-code");
      const poll = async () => {
        clock = new Date(clock.getTime() + 20_000);
        const res = await postForm("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: CLI_CLIENT_ID });
        return { status: res.status, ...((await res.json()) as { error?: string; access_token?: string }) };
      };
      return { d, callback, poll };
    }

    it("gives the terminal nothing until the person presses Allow", async () => {
      const { callback, poll } = await opened();
      expect(await poll()).toMatchObject({ status: 400, error: "authorization_pending" });
      expect((await answerDevice(callback)).status).toBe(200);
      expect((await poll()).access_token).toMatch(/^aha_/);
    });

    it("shows the code to compare, who it signs in as, and what is connecting", async () => {
      const cli = await opened();
      const page = await cli.callback.text();
      expect(page).toContain(cli.d.user_code);
      expect(page).toContain("<strong>bob</strong>");
      expect(page).not.toContain("start agents on");
      const launcher = await opened(authServer.launcherResource);
      expect(await launcher.callback.text()).toContain("start agents on that machine");
    });

    it("takes the answer only from the browser that signed in, once", async () => {
      const { callback, poll } = await opened();
      expect((await answerDevice(callback, "allow", "")).status).toBe(403);
      expect((await answerDevice(callback)).status).toBe(400);
      expect(await poll()).toMatchObject({ error: "authorization_pending" });
    });

    it("tells the terminal when the person doesn't allow it", async () => {
      const { callback, poll } = await opened();
      const res = await answerDevice(callback, "deny");
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Nothing was connected");
      expect(await poll()).toMatchObject({ status: 400, error: "access_denied" });
    });

    it("refuses an answer that comes after the code expired", async () => {
      // The person signs in halfway through the code's 10 minutes, so the Allow page itself is still good when it runs out.
      const { callback, d } = await opened(undefined, 5 * 60_000);
      clock = new Date(clock.getTime() + 5 * 60_000 + 1000);
      const res = await answerDevice(callback);
      expect(res.status).toBe(400);
      expect((await authStore.getDeviceGrantByUserCode(d.user_code))!.status).toBe("pending");
    });

    it("keeps the first answer when two arrive at once", async () => {
      const { callback, d, poll } = await opened();
      const pending = (await authStore.getDeviceGrantByUserCode(d.user_code))!;
      await authStore.answerDeviceGrant(pending.deviceCodeHash, { status: "denied" });
      const spy = vi.spyOn(authStore, "getDeviceGrantByUserCode").mockResolvedValueOnce(pending); // read just before the other answer
      const res = await answerDevice(callback);
      spy.mockRestore();
      expect(res.status).toBe(400);
      expect(await poll()).toMatchObject({ error: "access_denied" });
    });
  });

  it("keeps an approval that arrives while the terminal is asking, and gives out one token for it", async () => {
    const d = (await (await postForm("/oauth/device_authorization", { client_id: CLI_CLIENT_ID })).json()) as { device_code: string; user_code: string };
    const poll = () => postForm("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: CLI_CLIENT_ID });
    const user = await authStore.createUser("device-racer", clock);
    const read = authStore.getDeviceGrantByCode.bind(authStore);
    const spy = vi.spyOn(authStore, "getDeviceGrantByCode").mockImplementationOnce(async (hash) => {
      const g = (await read(hash))!;
      await authStore.putDeviceGrant({ ...g, status: "approved", userId: user.id }); // Allow, just after the poll read the grant
      return g;
    });
    expect(((await (await poll()).json()) as { error: string }).error).toBe("authorization_pending");
    spy.mockRestore();
    clock = new Date(clock.getTime() + 20_000);
    const both = await Promise.all([poll(), poll()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
  });

  describe("the install step on the success page", () => {
    const INSTALL = "Install on your GitHub repos";
    async function signedInPage(instanceId: string): Promise<string> {
      const start = await postForm("/oauth/device_authorization", { client_id: CLI_CLIENT_ID });
      const d = (await start.json()) as { user_code: string };
      const { callback } = await signInThroughCodeHost(await postForm("/device", { user_code: d.user_code }), instanceId, "bob-code");
      expect(callback.status).toBe(200);
      return (await answerDevice(callback)).text();
    }
    const gh = () => authServer["d"].registry.get("acme-ghes")!;
    beforeAll(() => {
      gh().appInstallUrl = "https://github.acme.com/github-apps/hub/installations/new";
    });
    afterAll(() => {
      delete gh().appInstallUrl;
    });

    it("is left out when the app is installed for the person", async () => {
      appInstalled = true;
      appChecks = [];
      const page = await signedInPage("acme-ghes");
      expect(page).toContain("Signed in as bob");
      expect(page).not.toContain(INSTALL);
      expect(appChecks).toEqual(["bob-code-token"]);
    });

    it("is offered when it isn't", async () => {
      appInstalled = false;
      expect(await signedInPage("acme-ghes")).toContain(INSTALL);
    });

    it("is offered when the check fails", async () => {
      appInstalled = undefined;
      expect(await signedInPage("acme-ghes")).toContain(INSTALL);
    });

    it("isn't checked for a code host without an app", async () => {
      appInstalled = true;
      appChecks = [];
      const page = await signedInPage("acme-gitlab");
      expect(page).toContain("Signed in as bob");
      expect(appChecks).toEqual([]);
    });
  });

  it("rejects wrong codes", async () => {
    const res = await postForm("/device", { user_code: "BBBB-CCCC" });
    expect(res.status).toBe(400);
  });
});

describe("launcher token exchange", () => {
  const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
  const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
  const REFRESH_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:refresh_token";
  type Tokens = { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string; issued_token_type?: string };

  /** The CLI's device-flow sign-in: approve in the browser, then one poll. */
  async function deviceSignIn(code: string, resource?: string): Promise<Tokens> {
    const d = (await (await postForm("/oauth/device_authorization", { client_id: CLI_CLIENT_ID, ...(resource ? { resource } : {}) })).json()) as { device_code: string; user_code: string };
    const { callback } = await signInThroughCodeHost(await postForm("/device", { user_code: d.user_code }), "acme-ghes", code);
    expect((await answerDevice(callback)).status).toBe(200);
    const res = await postForm("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: CLI_CLIENT_ID });
    expect(res.status).toBe(200);
    return (await res.json()) as Tokens;
  }
  const exchange = (subject: string, extra: Record<string, string> = {}) =>
    postForm("/oauth/token", {
      grant_type: TOKEN_EXCHANGE,
      client_id: CLI_CLIENT_ID,
      subject_token: subject,
      subject_token_type: REFRESH_TOKEN_TYPE,
      resource: authServer.launcherResource,
      ...extra,
    });
  const refresh = (token: string) => postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id: CLI_CLIENT_ID });
  const tokenRecord = (access: string) => authStore.getAccessToken(sha256(access));
  const bearer = (path: string, token: string) => fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
  const onLauncher = (token: string) => bearer("/api/launcher/register", token).then((r) => r.status);
  const mcp = (token: string) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }).then((r) => r.status);
  async function exchangeAudits(): Promise<Array<{ actorUserId: string; target: string }>> {
    if (pool) {
      const r = await pool.query("SELECT actor_user_id, target FROM audit_log WHERE action = 'launcher.exchange' ORDER BY at, target");
      return r.rows.map((x: { actor_user_id: string; target: string }) => ({ actorUserId: x.actor_user_id, target: x.target }));
    }
    return (store as MemoryStore).auditLog.filter((e) => e.action === "launcher.exchange").map((e) => ({ actorUserId: e.actorUserId, target: e.target }));
  }
  async function tokenCounts(): Promise<[number, number, number]> {
    if (pool) {
      const a = await pool.query("SELECT count(*)::int AS n FROM access_tokens");
      const r = await pool.query("SELECT count(*)::int AS n FROM refresh_tokens");
      const rv = await pool.query("SELECT count(*)::int AS n FROM refresh_tokens WHERE revoked OR rotated_at IS NOT NULL");
      return [a.rows[0].n, r.rows[0].n, rv.rows[0].n];
    }
    const m = authStore as MemoryAuthStore;
    return [m.access.size, m.refresh.size, [...m.refresh.values()].filter((t) => t.revoked || t.rotatedAt).length];
  }

  it("doesn't bring back a sign-in that's revoked while it's being refreshed", async () => {
    const cli = await deviceSignIn("alice-code");
    const { userId, familyId } = (await tokenRecord(cli.access_token))!;
    const read = authStore.getRefreshToken.bind(authStore);
    const spy = vi.spyOn(authStore, "getRefreshToken").mockImplementationOnce(async (hash) => {
      const t = await read(hash);
      const before = t && { ...t };
      await authStore.revokeFamily(familyId); // disconnected just after the refresh request read its token
      return before;
    });
    const res = await refresh(cli.refresh_token);
    spy.mockRestore();
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await authStore.listGrants(userId, authServer.resource, clock)).map((g) => g.familyId)).not.toContain(familyId);
    expect((await refresh(cli.refresh_token)).status).toBe(400);
  });

  it("exchanges a CLI sign-in's refresh token for a launcher credential of the same person, as its own grant", async () => {
    const cli = await deviceSignIn("alice-code");
    const cliRec = (await tokenRecord(cli.access_token))!;
    expect(cliRec).toMatchObject({ clientId: CLI_CLIENT_ID, resource: authServer.resource });
    const before = (await exchangeAudits()).length;

    const res = await exchange(cli.refresh_token);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const launcher = (await res.json()) as Tokens;
    expect(launcher).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "agenthub", issued_token_type: ACCESS_TOKEN_TYPE });
    expect(launcher.access_token).toMatch(/^aha_/);
    expect(launcher.refresh_token).toMatch(/^ahr_/);

    const rec = (await tokenRecord(launcher.access_token))!;
    expect(rec).toMatchObject({ userId: cliRec.userId, clientId: CLI_CLIENT_ID, resource: authServer.launcherResource });
    expect(rec.familyId).not.toBe(cliRec.familyId);
    // It authenticates on the launcher API (404: this test hub runs no launcher service) and nowhere else.
    expect(await onLauncher(launcher.access_token)).toBe(404);
    expect(await onLauncher(cli.access_token)).toBe(401);
    expect(await mcp(launcher.access_token)).toBe(401);
    expect(await mcp(cli.access_token)).toBe(200);

    // The audit row names the new grant and the sign-in it came from.
    const audits = await exchangeAudits();
    expect(audits.slice(before)).toEqual([{ actorUserId: cliRec.userId, target: `${rec.familyId} from ${cliRec.familyId}` }]);
    // The person sees it with their other launcher sign-ins.
    expect((await authServer.launcherGrants(cliRec.userId)).map((g) => g.grant_id)).toContain(rec.familyId);

    // The CLI's refresh token wasn't rotated: it still renews the CLI's sign-in.
    const cliRenewed = await refresh(cli.refresh_token);
    expect(cliRenewed.status).toBe(200);
    const cli2 = (await cliRenewed.json()) as Tokens;

    // Its own refresh token renews it, still for the launcher and in its own family.
    const refreshed = await refresh(launcher.refresh_token);
    expect(refreshed.status).toBe(200);
    const renewed = (await refreshed.json()) as Tokens;
    expect(await tokenRecord(renewed.access_token)).toMatchObject({ resource: authServer.launcherResource, familyId: rec.familyId, userId: cliRec.userId });

    // Revoking the launcher's grant leaves the CLI's sign-in working...
    await authStore.revokeFamily(rec.familyId);
    expect(await onLauncher(renewed.access_token)).toBe(401);
    expect(await mcp(cli2.access_token)).toBe(200);

    // ...and signing the CLI out leaves a launcher credential working.
    const second = (await (await exchange(cli2.refresh_token)).json()) as Tokens;
    expect(await onLauncher(second.access_token)).toBe(404);
    await authStore.revokeFamily(cliRec.familyId);
    expect(await mcp(cli2.access_token)).toBe(401);
    expect(await onLauncher(second.access_token)).toBe(404);
    expect((await refresh(second.refresh_token)).status).toBe(200);
  });

  it("keeps one exchanged launcher grant per CLI sign-in: exchanging again revokes the one before", async () => {
    const cli = await deviceSignIn("alice-code");
    const other = await deviceSignIn("alice-code"); // another sign-in of hers, on another machine
    const first = (await (await exchange(cli.refresh_token)).json()) as Tokens;
    const fromOther = (await (await exchange(other.refresh_token)).json()) as Tokens;
    expect(await onLauncher(first.access_token)).toBe(404);

    const again = await exchange(cli.refresh_token);
    expect(again.status).toBe(200);
    const second = (await again.json()) as Tokens;
    expect(await onLauncher(second.access_token)).toBe(404);
    // The first one's access and refresh tokens are dead; its refresh token can't take the new one down with it.
    expect(await onLauncher(first.access_token)).toBe(401);
    expect((await refresh(first.refresh_token)).status).toBe(400);
    expect(await onLauncher(second.access_token)).toBe(404);
    expect((await refresh(second.refresh_token)).status).toBe(200);
    // Another sign-in's launcher grant is its own.
    expect(await onLauncher(fromOther.access_token)).toBe(404);

    const alice = (await tokenRecord(cli.access_token))!.userId;
    const grants = (await authServer.launcherGrants(alice)).map((g) => g.grant_id);
    const cliFamily = (await tokenRecord(cli.access_token))!.familyId;
    expect(grants.filter((g) => g.startsWith(cliFamily))).toHaveLength(1);
  });

  it("refuses to exchange anything but a live refresh token of an ordinary CLI sign-in", async () => {
    const cli = await deviceSignIn("alice-code");
    const alice = (await tokenRecord(cli.access_token))!.userId;
    const later = new Date(clock.getTime() + 30 * 24 * 3600e3);
    const putRefresh = async (clientId: string, resource: string, extra: { expiresAt?: Date; rotatedAt?: Date; revoked?: boolean } = {}) => {
      const t = randomToken("ahr_", 32);
      await authStore.putRefreshToken({ tokenHash: sha256(t), userId: alice, clientId, scope: "agenthub", resource, familyId: randomToken("fam_", 12), expiresAt: extra.expiresAt ?? later, revoked: extra.revoked ?? false, ...(extra.rotatedAt ? { rotatedAt: extra.rotatedAt } : {}) });
      return t;
    };
    const putAccess = async (clientId: string, resource: string) => {
      const t = randomToken("aha_", 32);
      await authStore.putAccessToken({ tokenHash: sha256(t), userId: alice, clientId, scope: "agenthub", resource, familyId: randomToken("fam_", 12), expiresAt: later });
      return t;
    };
    const otherClient = await putRefresh(APP_ID, authServer.resource);
    const orchestrator = await putRefresh(CLI_CLIENT_ID, authServer.orchestratorResource);
    const expired = await putRefresh(CLI_CLIENT_ID, authServer.resource, { expiresAt: new Date(clock.getTime() - 1000) });
    const launcherByDevice = (await deviceSignIn("alice-code", authServer.launcherResource)).refresh_token;
    const launcherByExchange = ((await (await exchange(cli.refresh_token)).json()) as Tokens).refresh_token;
    const revoked = await deviceSignIn("alice-code");
    await authStore.revokeFamily((await tokenRecord(revoked.access_token))!.familyId);
    // Access tokens, which harnesses see, are never a subject, whatever type they're presented as.
    const worker = (await authServer.issueWorkerToken(alice, "w_exchange", 3600e3)).token;
    const bot = await putAccess(`${BOT_CLIENT_PREFIX}exchange`, authServer.resource);

    const counts = await tokenCounts();
    const audits = (await exchangeAudits()).length;
    const refused = async (res: Response, status: number, error: string) => {
      expect(res.status).toBe(status);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    };

    for (const subject of [otherClient, orchestrator, expired, launcherByDevice, launcherByExchange, revoked.refresh_token, cli.access_token, worker, bot, "garbage", ""]) {
      await refused(await exchange(subject), 400, "invalid_grant");
    }
    for (const subject of [cli.access_token, cli.refresh_token]) {
      await refused(await exchange(subject, { subject_token_type: ACCESS_TOKEN_TYPE }), 400, "invalid_request");
      await refused(await exchange(subject, { subject_token_type: "" }), 400, "invalid_request");
    }
    await refused(await exchange(cli.refresh_token, { resource: authServer.resource }), 400, "invalid_target");
    await refused(await exchange(cli.refresh_token, { resource: authServer.orchestratorResource }), 400, "invalid_target");
    await refused(await exchange(cli.refresh_token, { resource: "" }), 400, "invalid_target");
    await refused(await exchange(cli.refresh_token, { client_id: APP_ID }), 401, "invalid_client");
    await refused(await exchange(cli.refresh_token, { client_id: "nobody" }), 401, "invalid_client");

    // Nothing issued, revoked or rotated, and nothing audited.
    expect(await tokenCounts()).toEqual(counts);
    expect((await exchangeAudits()).length).toBe(audits);
    expect(await mcp(cli.access_token)).toBe(200);
  });

  it("treats a refresh token reused after the grace window as theft, as a refresh does: the CLI sign-in is revoked", async () => {
    const cli = await deviceSignIn("alice-code");
    const renewed = await refresh(cli.refresh_token); // rotates it
    expect(renewed.status).toBe(200);
    const current = (await renewed.json()) as Tokens;
    clock = new Date(clock.getTime() + 31_000);
    const audits = (await exchangeAudits()).length;

    const res = await exchange(cli.refresh_token);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    // The whole sign-in is gone, its current tokens too, and nothing was issued.
    expect(await mcp(current.access_token)).toBe(401);
    expect((await refresh(current.refresh_token)).status).toBe(400);
    expect((await exchange(current.refresh_token)).status).toBe(400);
    expect((await exchangeAudits()).length).toBe(audits);
  });

  it("revokes the launcher exchanged from a CLI sign-in when that sign-in's refresh token is reused, on either path", async () => {
    for (const reuse of [refresh, exchange]) {
      const cli = await deviceSignIn("alice-code");
      const cliFamily = (await tokenRecord(cli.access_token))!.familyId;
      const launcher = (await (await exchange(cli.refresh_token)).json()) as Tokens;
      expect(await onLauncher(launcher.access_token)).toBe(404);
      expect((await refresh(cli.refresh_token)).status).toBe(200); // rotates it
      clock = new Date(clock.getTime() + 31_000);

      expect((await reuse(cli.refresh_token)).status).toBe(400);
      // A thief that got the CLI's refresh token may have exchanged it: that launcher credential goes too, and stays gone.
      expect(await onLauncher(launcher.access_token)).toBe(401);
      expect((await refresh(launcher.refresh_token)).status).toBe(400);
      expect(await authStore.launcherExchangeBlocked(cliFamily)).toBe(true);
    }
  });

  it("refuses an exchange whose launcher is disconnected while it's being issued, and revokes what it issued", async () => {
    const cli = await deviceSignIn("alice-code");
    const rec = (await tokenRecord(cli.access_token))!;
    const audits = (await exchangeAudits()).length;
    // The person disconnects the launcher (Apps, revoke_machine) between the exchange's check and its issuing.
    const getUser = authStore.getUser.bind(authStore);
    const spy = vi.spyOn(authStore, "getUser").mockImplementationOnce(async (id: string) => {
      await authServer.disconnectLauncher(`${rec.familyId}_launcher`);
      return getUser(id);
    });
    try {
      const res = await exchange(cli.refresh_token);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; error_description: string };
      expect(body.error).toBe("invalid_grant");
      expect(body.error_description).toContain("launcher was disconnected");
    } finally {
      spy.mockRestore();
    }
    expect((await authServer.launcherGrants(rec.userId)).map((g) => g.grant_id)).not.toContain(`${rec.familyId}_launcher`);
    expect((await exchangeAudits()).length).toBe(audits);
    expect(await mcp(cli.access_token)).toBe(200);
  });

  it("won't exchange a sign-in again once the person disconnected its launcher; a browser sign-in or a new login still works", async () => {
    const cli = await deviceSignIn("alice-code");
    const alice = (await tokenRecord(cli.access_token))!.userId;
    const first = (await (await exchange(cli.refresh_token)).json()) as Tokens;
    const family = (await tokenRecord(first.access_token))!.familyId;

    // Revoked under Apps on the dashboard.
    expect(await authServer.revokeLauncher(alice, family)).toBe(true);
    expect(await onLauncher(first.access_token)).toBe(401);
    const res = await exchange(cli.refresh_token);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; error_description: string };
    expect(body.error).toBe("invalid_grant");
    expect(body.error_description).toContain("launcher was disconnected");
    expect(body.error_description).toContain("agenthub launcher");
    expect(await authServer.launcherGrants(alice).then((g) => g.map((x) => x.grant_id))).not.toContain(family);
    // The CLI itself stays signed in.
    expect(await mcp(cli.access_token)).toBe(200);
    expect((await refresh(cli.refresh_token)).status).toBe(200);

    // The launcher's own browser sign-in works as before, and so does a new login's exchange.
    const byBrowser = await deviceSignIn("alice-code", authServer.launcherResource);
    expect(await onLauncher(byBrowser.access_token)).toBe(404);
    const relogin = await deviceSignIn("alice-code");
    const again = await exchange(relogin.refresh_token);
    expect(again.status).toBe(200);
    expect(await onLauncher(((await again.json()) as Tokens).access_token)).toBe(404);
  });

  it("accepts a refresh token rotated within the grace window, without rotating it", async () => {
    const cli = await deviceSignIn("alice-code");
    expect((await refresh(cli.refresh_token)).status).toBe(200); // rotated now
    clock = new Date(clock.getTime() + 10_000);
    const res = await exchange(cli.refresh_token);
    expect(res.status).toBe(200);
    expect(await onLauncher(((await res.json()) as Tokens).access_token)).toBe(404);
  });

  it("is advertised in the authorization server metadata", async () => {
    const as = (await (await get("/.well-known/oauth-authorization-server")).json()) as { grant_types_supported: string[] };
    expect(as.grant_types_supported).toContain(TOKEN_EXCHANGE);
  });
});

describe("linking another code host", () => {
  it("needs a hub session, then links to that user", async () => {
    expect((await get("/settings/linked-accounts/github")).status).toBe(401);

    // Sign bob in through the device page to get a session cookie.
    const d = (await (await postForm("/oauth/device_authorization", { client_id: CLI_CLIENT_ID })).json()) as { user_code: string };
    const { callback } = await signInThroughCodeHost(await postForm("/device", { user_code: d.user_code }), "acme-ghes", "bob-code");
    const session = cookiesOf(callback).split("; ").find((c) => c.startsWith("ah_session="))!;

    const start = await get("/settings/linked-accounts/bitbucket", session);
    const linked = await signInThroughCodeHost(start, "bitbucket", "bob-code", session);
    expect(linked.callback.status).toBe(200);
    const bob = await authStore.findUserByIdentity("acme-ghes", "id-bob");
    expect((await authStore.findUserByIdentity("bitbucket", "id-bob"))?.id).toBe(bob!.id);
    expect((await store.listLinkedAccounts(bob!.id)).map((a) => a.instanceId).sort()).toEqual(["acme-ghes", "bitbucket"]);
  });

  describe("the install step on the linked page", () => {
    const INSTALL = "Install on your GitHub repos";
    const ghes = () => authServer["d"].registry.get("acme-ghes")!;
    let session = "";
    beforeAll(async () => {
      ghes().appInstallUrl = "https://github.acme.com/github-apps/hub/installations/new";
      appChecks = [];
      const d = (await (await postForm("/oauth/device_authorization", { client_id: CLI_CLIENT_ID })).json()) as { user_code: string };
      const { callback } = await signInThroughCodeHost(await postForm("/device", { user_code: d.user_code }), "acme-ghes", "bob-code");
      session = cookiesOf(callback).split("; ").find((c) => c.startsWith("ah_session="))!;
    });
    afterAll(() => {
      delete ghes().appInstallUrl;
    });
    async function linkedPage(): Promise<string> {
      const { callback } = await signInThroughCodeHost(await get("/settings/linked-accounts/acme-ghes", session), "acme-ghes", "bob-code", session);
      expect(callback.status).toBe(200);
      return callback.text();
    }

    it("is left out when the app is installed for the person", async () => {
      appInstalled = true;
      appChecks = [];
      const page = await linkedPage();
      expect(page).toContain("Account linked");
      expect(page).not.toContain(INSTALL);
      expect(appChecks).toEqual(["bob-code-token"]);
    });

    it("is offered when it isn't, or the check fails", async () => {
      appInstalled = false;
      expect(await linkedPage()).toContain(INSTALL);
      appInstalled = undefined;
      expect(await linkedPage()).toContain(INSTALL);
    });
  });
});

describe("orchestrator endpoint", () => {
  const verifier = "o".repeat(50);
  const redirectUri = "http://127.0.0.1:41234/callback";
  let clientId = "";
  const mcpCall = (path: string, token: string, method = "tools/list", params: Record<string, unknown> = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  /** Authorize -> code host -> callback. Returns the callback response and the hub session it set. */
  async function signIn(path = "/oauth/orchestrator/authorize", extra: Record<string, string> = {}) {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256", state: "st", ...extra });
    const { callback } = await signInThroughCodeHost(await get(`${path}?${q}`), "github", "dana-code");
    const session = cookiesOf(callback).split("; ").find((c) => c.startsWith("ah_session="))!;
    return { callback, session };
  }
  const txnOf = async (page: Response) => /name="txn" value="([^"]+)"/.exec(await page.text())![1]!;
  const exchange = async (code: string) =>
    (await (await postForm("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier })).json()) as {
      access_token: string;
      refresh_token: string;
    };

  it("has its own resource and authorization server metadata", async () => {
    clientId = ((await (await fetch(`${base}/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: "Claude", redirect_uris: ["http://127.0.0.1/callback"] }) })).json()) as { client_id: string }).client_id;
    const pr = await (await get("/.well-known/oauth-protected-resource/mcp/orchestrator")).json();
    expect(pr).toMatchObject({ resource: `${base}/mcp/orchestrator`, authorization_servers: [`${base}/orchestrator`] });
    for (const path of ["/.well-known/oauth-authorization-server/orchestrator", "/orchestrator/.well-known/oauth-authorization-server"]) {
      const as = (await (await get(path)).json()) as Record<string, unknown>;
      expect(as).toMatchObject({ issuer: `${base}/orchestrator`, authorization_endpoint: `${base}/oauth/orchestrator/authorize`, token_endpoint: `${base}/oauth/token` });
      expect(as.device_authorization_endpoint).toBeUndefined();
    }
    const res = await fetch(`${base}/mcp/orchestrator`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`${base}/.well-known/oauth-protected-resource/mcp/orchestrator`);
  });

  it("is found by the MCP SDK's own client discovery, starting from the endpoint URL alone", async () => {
    const server = `${base}/mcp/orchestrator`;
    const unauthorized = await fetch(server, { method: "POST", body: "{}" });
    for (const resourceMetadataUrl of [extractResourceMetadataUrl(unauthorized), undefined]) {
      const info = await discoverOAuthServerInfo(server, resourceMetadataUrl ? { resourceMetadataUrl } : undefined);
      expect(info.authorizationServerUrl).toBe(`${base}/orchestrator`);
      expect(info.authorizationServerMetadata?.authorization_endpoint).toBe(`${base}/oauth/orchestrator/authorize`);
      const resource = await selectResourceURL(server, {} as never, info.resourceMetadata);
      const { authorizationUrl } = await startAuthorization(info.authorizationServerUrl, {
        metadata: info.authorizationServerMetadata,
        clientInformation: { client_id: clientId },
        redirectUrl: redirectUri,
        ...(resource ? { resource } : {}),
      });
      // The SDK's own URL leads through sign-in to the consent page.
      const { callback } = await signInThroughCodeHost(await get(authorizationUrl.pathname + authorizationUrl.search), "github", "dana-code");
      expect(await callback.text()).toContain("Allow an orchestrator?");
    }
  });

  it("never issues a code without the consent page, even when the code host signs in without a click", async () => {
    const { callback } = await signIn();
    expect(callback.status).toBe(200);
    expect(callback.headers.get("location")).toBeNull();
    expect(callback.headers.get("content-security-policy")).toContain("form-action 'self' http://127.0.0.1:41234");
    const body = await callback.text();
    expect(body).toContain("Allow an orchestrator?");
    expect(body).toContain("Sign-in returns to <strong>127.0.0.1</strong>");
    expect(body).toContain("allow it only if you just started it yourself");
  });

  it("asks for consent when the main authorization endpoint is given the orchestrator resource too", async () => {
    const { callback } = await signIn("/oauth/authorize", { resource: `${base}/mcp/orchestrator` });
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain("Allow an orchestrator?");
  });

  it("refuses an answer from another browser, and each page answers once", async () => {
    const { callback, session } = await signIn();
    const txn = await txnOf(callback);
    expect((await postForm("/oauth/consent", { txn, decision: "allow" })).status).toBe(403);
    expect((await postForm("/oauth/consent", { txn, decision: "allow" }, session)).status).toBe(400); // already used
  });

  it("sends the app away with access_denied when the person doesn't allow it", async () => {
    const { callback, session } = await signIn();
    const res = await postForm("/oauth/consent", { txn: await txnOf(callback), decision: "deny" }, session);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("issues an orchestrator token on Allow; it works only on the orchestrator endpoint, and has the owner tools", async () => {
    const { callback, session } = await signIn();
    const res = await postForm("/oauth/consent", { txn: await txnOf(callback), decision: "allow" }, session);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location")!);
    expect(back.searchParams.get("state")).toBe("st");
    const tok = await exchange(back.searchParams.get("code")!);

    const list = await mcpCall("/mcp/orchestrator", tok.access_token);
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).toContain('"my_agents"');
    expect(text).not.toContain('"join_project"'); // an observer: no project tools

    const onMcp = await mcpCall("/mcp", tok.access_token);
    expect(onMcp.status).toBe(401);
    expect(onMcp.headers.get("www-authenticate")).toContain(`${base}/.well-known/oauth-protected-resource"`);
    expect((await fetch(`${base}/api/inbox?project=github.com/acme/shop`, { headers: { authorization: `Bearer ${tok.access_token}` } })).status).toBe(401);

    // A refreshed token is still bound to the orchestrator.
    const refreshed = (await (await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: clientId })).json()) as { access_token: string };
    expect((await mcpCall("/mcp/orchestrator", refreshed.access_token)).status).toBe(200);
    expect((await mcpCall("/mcp", refreshed.access_token)).status).toBe(401);
  });

  it("refuses ordinary /mcp tokens", async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256" });
    const { callback } = await signInThroughCodeHost(await get(`/oauth/authorize?${q}`), "github", "dana-code");
    expect(callback.status).toBe(302); // no consent step for /mcp
    const tok = await exchange(new URL(callback.headers.get("location")!).searchParams.get("code")!);
    expect((await mcpCall("/mcp", tok.access_token)).status).toBe(200);
    const res = await mcpCall("/mcp/orchestrator", tok.access_token);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp/orchestrator");
  });

  it("lists and revokes orchestrator grants with an ordinary sign-in; revoked access dies at once", async () => {
    const { callback, session } = await signIn();
    const allowed = await postForm("/oauth/consent", { txn: await txnOf(callback), decision: "allow" }, session);
    const orch = await exchange(new URL(allowed.headers.get("location")!).searchParams.get("code")!);
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256" });
    const plain = await exchange(new URL((await signInThroughCodeHost(await get(`/oauth/authorize?${q}`), "github", "dana-code")).callback.headers.get("location")!).searchParams.get("code")!);
    const api = (path: string, token: string, body?: unknown) =>
      fetch(base + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });

    const listed = (await (await api("/api/orchestrators", plain.access_token)).json()) as { orchestrators: Array<{ grant_id: string; app: string }> };
    expect(listed.orchestrators.length).toBeGreaterThan(0);
    expect(listed.orchestrators[0]!.app).toBe("Claude");
    // Orchestrator tokens can't manage grants: that's for the person's own sign-ins.
    expect((await api("/api/orchestrators", orch.access_token)).status).toBe(401);
    // Someone else's grant id is unknown to them.
    const bobQ = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256" });
    const bob = await exchange(new URL((await signInThroughCodeHost(await get(`/oauth/authorize?${bobQ}`), "github", "bob-code")).callback.headers.get("location")!).searchParams.get("code")!);
    expect((await api("/api/orchestrators/revoke", bob.access_token, { grant_id: listed.orchestrators[0]!.grant_id })).status).toBe(404);

    expect((await mcpCall("/mcp/orchestrator", orch.access_token)).status).toBe(200);
    const revoked = (await (await api("/api/orchestrators/revoke", plain.access_token, { grant_id: "all" })).json()) as { revoked: string[] };
    expect(revoked.revoked.length).toBe(listed.orchestrators.length);
    expect((await mcpCall("/mcp/orchestrator", orch.access_token)).status).toBe(401);
    expect((await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: orch.refresh_token, client_id: clientId })).status).toBe(400);
    expect(((await (await api("/api/orchestrators", plain.access_token)).json()) as { orchestrators: unknown[] }).orchestrators).toEqual([]);
    expect((await mcpCall("/mcp", plain.access_token)).status).toBe(200); // the person's own sign-in is untouched
  });

  it("won't put the orchestrator resource on the /mcp endpoint's codes, or another resource on its own", async () => {
    const q = (extra: Record<string, string>) =>
      new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: s256(verifier), code_challenge_method: "S256", ...extra });
    const wrong = await get(`/oauth/orchestrator/authorize?${q({ resource: `${base}/mcp` })}`);
    expect(new URL(wrong.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
  });
});

describe("redirect URI rules", () => {
  it("accepts https and loopback http only", () => {
    expect(validRedirect("https://app.example/cb")).toBe(true);
    expect(validRedirect("http://localhost:3000/cb")).toBe(true);
    expect(validRedirect("http://192.168.1.2/cb")).toBe(false);
    expect(validRedirect("javascript:alert(1)")).toBe(false);
  });
  it("matches loopback on any port but nothing else loosely", () => {
    expect(redirectMatches(["http://127.0.0.1/cb"], "http://127.0.0.1:5555/cb")).toBe(true);
    expect(redirectMatches(["http://127.0.0.1/cb"], "http://127.0.0.1:5555/other")).toBe(false);
    expect(redirectMatches(["https://a.example/cb"], "https://a.example/cb?x=1")).toBe(false);
  });
});
