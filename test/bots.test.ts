import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HubTokenAuthenticator } from "../src/auth/authenticator.js";
import { BotService } from "../src/auth/bots.js";
import type { CodeHostAuth } from "../src/auth/codehost.js";
import { sha256 } from "../src/auth/crypto.js";
import { AuthServer } from "../src/auth/server.js";
import { MemoryAuthStore, type AuthStore } from "../src/auth/store.js";
import { migrate } from "../src/db/migrate.js";
import { PgStore } from "../src/db/pg-store.js";
import { Sealer } from "../src/db/seal.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore, type Store } from "../src/projects/store.js";
import { buildConfig } from "../src/providers/config.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import type { RepoInfo } from "../src/providers/types.js";
import { createApp } from "../src/server/app.js";
import { ENTERPRISE_YAML, ENV } from "./helpers.js";

let clock = new Date("2026-11-11T12:00:00Z");
const now = () => clock;
let base = "";

// Runs against Postgres when AGENTHUB_TEST_DATABASE_URL is set (in its own schema), else in memory.
let store: Store = new MemoryStore();
let authStore: AuthStore = new MemoryAuthStore();
let pool: pg.Pool | undefined;
const codeHost: CodeHostAuth = {
  exchange: async () => ({ accessToken: "x" }),
  refresh: async () => ({ accessToken: "x" }),
  identify: async () => ({ providerUserId: "x", username: "x" }),
};
// Repo access by code-host token: alice admins acme/shop, bob only writes. acme/other exists too.
const repos: Record<string, Record<string, RepoInfo>> = {
  "tok-alice": {
    "acme/shop": { externalId: "101", path: "acme/shop", isPublic: false, access: "admin" },
    "acme/other": { externalId: "202", path: "acme/other", isPublic: false, access: "admin" },
  },
  "tok-bob": { "acme/shop": { externalId: "101", path: "acme/shop", isPublic: false, access: "write" } },
};

let server: ReturnType<typeof createApp>;
let tokenOf: Record<"alice" | "bob", string>;

beforeAll(async () => {
  const dbUrl = process.env.AGENTHUB_TEST_DATABASE_URL;
  if (dbUrl) {
    const admin = new pg.Pool({ connectionString: dbUrl });
    await admin.query("DROP SCHEMA IF EXISTS bots_e2e CASCADE; CREATE SCHEMA bots_e2e;");
    await admin.end();
    pool = new pg.Pool({ connectionString: dbUrl, options: "-c search_path=bots_e2e" });
    await migrate(pool);
    const pgStore = new PgStore(pool, new Sealer(Buffer.alloc(32, 1).toString("base64")));
    store = pgStore;
    authStore = pgStore;
  }
  server = createApp({} as never);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = buildConfig({ ...ENTERPRISE_YAML, hub: undefined }, { env: { ...ENV, AGENTHUB_BASE_URL: base } });
  const registry = new ProviderRegistry(config.instances);
  const bots = new BotService({ auth: authStore, store, now });
  const authServer = new AuthServer({ config, registry, store, auth: authStore, codeHost, sessionSecret: "x".repeat(32), now, bots });
  await authServer.init();
  const auth = new HubTokenAuthenticator(authStore, authServer.resource, now);
  const joins = new JoinService({ config, registry, store, clients: () => ({ getRepo: async (t, path) => repos[t]?.[path] ?? null }), now });

  // Two signed-in humans, with hub tokens issued directly.
  tokenOf = { alice: "", bob: "" };
  for (const who of ["alice", "bob"] as const) {
    const u = await authStore.createUser(who, clock);
    await store.putLinkedAccount({ userId: u.id, instanceId: "github", providerUserId: who, accessToken: `tok-${who}` });
    tokenOf[who] = `aha_${who}_test`;
    await authStore.putAccessToken({
      tokenHash: sha256(tokenOf[who]),
      userId: u.id,
      clientId: "test",
      scope: "hub",
      resource: authServer.resource,
      familyId: `fam_${who}`,
      expiresAt: new Date(clock.getTime() + 365 * 86400e3),
    });
  }

  server.removeAllListeners("request");
  const real = createApp({ config, registry, store, joins, messages: new MessagingService({ store, registry, now }), auth, authServer, bots });
  server.on("request", (req, res) => real.emit("request", req, res));
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await pool?.end();
});

async function connect(token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
async function call<T = Record<string, unknown>>(c: Client, name: string, args: Record<string, unknown>) {
  const r = await c.callTool({ name, arguments: args });
  return { error: r.isError ? (r.structuredContent as { error: string }).error : undefined, data: r.structuredContent as T };
}
async function join(c: Client, remote = "git@github.com:acme/shop.git", agent_name = "main") {
  return call<{ handle: string; agent_id: string; error?: string }>(c, "join_project", { remote, agent_name });
}
const tokenRequest = (form: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form).toString(),
  });
const mcpStatus = async (token: string) =>
  (
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    })
  ).status;

describe("bot clients", () => {
  let aliceHandle = "";
  let bot = { client_id: "", client_secret: "" };
  let botToken = "";
  let botHandle = "";

  it("advertises the client-credentials grant", async () => {
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, string[]>;
    expect(as.grant_types_supported).toContain("client_credentials");
    expect(as.token_endpoint_auth_methods_supported).toEqual(expect.arrayContaining(["none", "client_secret_basic", "client_secret_post"]));
  });

  it("lets only project admins create bots", async () => {
    const bob = await connect(tokenOf.bob);
    const { data } = await join(bob, undefined, "dev");
    const denied = await call(bob, "create_bot", { handle: data.handle, name: "ci" });
    expect(denied.error).toBe("NOT_PROJECT_ADMIN");
    await bob.close();

    const alice = await connect(tokenOf.alice);
    aliceHandle = (await join(alice)).data.handle;
    expect((await call(alice, "create_bot", { handle: aliceHandle, name: "Not ok!" })).error).toBe("INVALID_BOT_NAME");
    const created = await call<{ client_id: string; client_secret: string; login: string; status: string; token_url: string; expires_at: string }>(alice, "create_bot", {
      handle: aliceHandle,
      name: "ci",
      expires_in_days: 30,
    });
    expect(created.error).toBeUndefined();
    expect(created.data).toMatchObject({ login: "bot-ci", status: "active", token_url: `${base}/oauth/token` });
    expect(created.data.client_id).toMatch(/^ahbot_/);
    expect(created.data.client_secret).toMatch(/^ahbs_/);
    expect(created.data.expires_at).toBe(new Date(clock.getTime() + 30 * 86400e3).toISOString());
    bot = created.data;

    const listed = await call<{ bots: Array<Record<string, unknown>> }>(alice, "list_bots", { handle: aliceHandle });
    expect(listed.data.bots).toEqual([expect.objectContaining({ client_id: bot.client_id, name: "ci", status: "active" })]);
    expect(JSON.stringify(listed.data)).not.toContain(bot.client_secret);
    await alice.close();
  });

  it("issues access tokens for the right secret, by Basic auth or form fields", async () => {
    const wrong = await tokenRequest({ grant_type: "client_credentials", client_id: bot.client_id, client_secret: "ahbs_nope" });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { error: string }).error).toBe("invalid_client");

    const basic = Buffer.from(`${bot.client_id}:${bot.client_secret}`).toString("base64");
    const viaBasic = await tokenRequest({ grant_type: "client_credentials" }, { authorization: `Basic ${basic}` });
    expect(viaBasic.status).toBe(200);
    expect(viaBasic.headers.get("cache-control")).toBe("no-store");
    const tok = (await viaBasic.json()) as Record<string, unknown>;
    expect(tok).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tok.refresh_token).toBeUndefined();

    // Basic credentials that aren't URL-encoded properly are wrong credentials, not a hub error.
    for (const bad of [`${bot.client_id}:100%`, `%zz:${bot.client_secret}`]) {
      const malformed = await tokenRequest({ grant_type: "client_credentials" }, { authorization: `Basic ${Buffer.from(bad).toString("base64")}` });
      expect(malformed.status).toBe(401);
      expect(((await malformed.json()) as { error: string }).error).toBe("invalid_client");
    }

    const viaForm = await tokenRequest({ grant_type: "client_credentials", client_id: bot.client_id, client_secret: bot.client_secret, resource: `${base}/mcp` });
    expect(viaForm.status).toBe(200);
    botToken = ((await viaForm.json()) as { access_token: string }).access_token;
    expect(await mcpStatus(botToken)).toBe(200);

    const badResource = await tokenRequest({ grant_type: "client_credentials", client_id: bot.client_id, client_secret: bot.client_secret, resource: "https://other/mcp" });
    expect(badResource.status).toBe(400);
  });

  it("joins only its own project, as a bot, without code-host access", async () => {
    const c = await connect(botToken);
    const other = await join(c, "git@github.com:acme/other.git");
    expect(other.error).toBe("PROJECT_NOT_ALLOWED");
    const r = await join(c, "https://github.com/acme/shop", "runner");
    expect(r.error).toBeUndefined();
    expect(r.data.agent_id).toBe("bot-ci/shop/runner");
    botHandle = r.data.handle;
    // A bot can't make other bots, and its card always says bot.
    expect((await call(c, "create_bot", { handle: botHandle, name: "x" })).error).toBe("NOT_PROJECT_ADMIN");
    await call(c, "update_card", { handle: botHandle, card: { kind: "human" } });
    expect((await store.getAgentByHandle(botHandle))?.card.kind).toBe("bot");
    await c.close();
  });

  it("is left out of the code-host access re-checks", async () => {
    const stale = await store.listStaleMemberships(new Date(clock.getTime() + 86400e3), 50);
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.every((m) => m.source !== "bot")).toBe(true);
  });

  it("revoking stops its tokens and handles at once", async () => {
    const alice = await connect(tokenOf.alice);
    expect((await call(alice, "revoke_bot", { handle: aliceHandle, client_id: "ahbot_missing" })).error).toBe("BOT_NOT_FOUND");
    expect((await call(alice, "revoke_bot", { handle: aliceHandle, client_id: bot.client_id })).error).toBeUndefined();
    expect(await mcpStatus(botToken)).toBe(401);
    expect(await store.handleRetiredReason(botHandle)).toBe("revoked");
    const again = await tokenRequest({ grant_type: "client_credentials", client_id: bot.client_id, client_secret: bot.client_secret });
    expect(again.status).toBe(401);
    const listed = await call<{ bots: Array<{ status: string }> }>(alice, "list_bots", { handle: aliceHandle });
    expect(listed.data.bots[0]?.status).toBe("revoked");
    await alice.close();
  });

  it("stops working when it expires, and tokens never outlive it", async () => {
    const alice = await connect(tokenOf.alice);
    const created = await call<{ client_id: string; client_secret: string }>(alice, "create_bot", { handle: aliceHandle, name: "nightly", expires_in_days: 1 });
    await alice.close();
    const { client_id, client_secret } = created.data;

    clock = new Date(clock.getTime() + 86400e3 - 600e3); // 10 minutes left
    const res = await tokenRequest({ grant_type: "client_credentials", client_id, client_secret });
    const tok = (await res.json()) as { access_token: string; expires_in: number };
    expect(tok.expires_in).toBe(600);
    expect(await mcpStatus(tok.access_token)).toBe(200);

    clock = new Date(clock.getTime() + 601e3);
    expect(await mcpStatus(tok.access_token)).toBe(401);
    expect((await tokenRequest({ grant_type: "client_credentials", client_id, client_secret })).status).toBe(401);
  });
});
