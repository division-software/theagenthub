import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HubTokenAuthenticator } from "../src/auth/authenticator.js";
import { clientIp } from "../src/auth/client-ip.js";
import { sha256 } from "../src/auth/crypto.js";
import type { CodeHostAuth } from "../src/auth/codehost.js";
import { CLI_CLIENT_ID, AuthServer } from "../src/auth/server.js";
import { MemoryAuthStore } from "../src/auth/store.js";
import { RateLimiter } from "../src/messages/rate-limit.js";
import { MessagingService } from "../src/messages/service.js";
import { JoinService } from "../src/projects/join.js";
import { MemoryStore } from "../src/projects/store.js";
import { buildConfig } from "../src/providers/config.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { createApp } from "../src/server/app.js";
import { ENTERPRISE_YAML, ENV } from "./helpers.js";

let clock = new Date("2026-11-11T12:00:00Z");
let base = "";
let server: ReturnType<typeof createApp>;
let authStore: MemoryAuthStore;

const codeHost: CodeHostAuth = {
  async exchange() {
    throw new Error("not used here");
  },
  async refresh() {
    throw new Error("not used here");
  },
  async identify() {
    throw new Error("not used here");
  },
};

beforeAll(async () => {
  const config = buildConfig({ ...ENTERPRISE_YAML, hub: undefined }, { env: { ...ENV, AGENTHUB_BASE_URL: "https://hub.example.com" } });
  const registry = new ProviderRegistry(config.instances);
  const store = new MemoryStore();
  authStore = new MemoryAuthStore();
  const authServer = new AuthServer({ config, registry, store, auth: authStore, codeHost, sessionSecret: "x".repeat(32), now: () => clock });
  await authServer.init();
  const auth = new HubTokenAuthenticator(authStore, authServer.resource, () => clock, { orchestrator: authServer.orchestratorResource, launcher: authServer.launcherResource });
  const joins = new JoinService({ config, registry, store, clients: () => ({ getRepo: async () => null }), now: () => clock });
  server = createApp({ config, registry, store, joins, messages: new MessagingService({ store, registry, now: () => clock }), auth, authServer });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

/** The proxy in front of the hub tells it who the client is; each test uses its own address. */
const from = (ip: string, headers: Record<string, string> = {}) => ({ "x-forwarded-for": ip, ...headers });
const postJson = (path: string, ip: string, body: unknown) => fetch(base + path, { method: "POST", headers: from(ip), body: JSON.stringify(body) });
const postForm = (path: string, ip: string, form: Record<string, string>) =>
  fetch(base + path, { method: "POST", headers: from(ip, { "content-type": "application/x-www-form-urlencoded" }), body: new URLSearchParams(form).toString() });

/** Sends `limit` requests that must not be limited, then one that must be. */
async function expectLimit(send: (ip: string) => Promise<Response>, limit: number, ip: string) {
  for (let i = 0; i < limit; i++) expect((await send(ip)).status).not.toBe(429);
  const over = await send(ip);
  expect(over.status).toBe(429);
  expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await over.json()).toMatchObject({ error: "temporarily_unavailable" });
  // Another address isn't affected.
  expect((await send("203.0.113.250")).status).not.toBe(429);
}

describe("limits on unauthenticated OAuth endpoints, per client address", () => {
  it("limits /oauth/register to 300 an hour, then lets the address back in", async () => {
    const send = (ip: string) => postJson("/oauth/register", ip, { client_name: "x", redirect_uris: ["https://a.example/cb"] });
    await expectLimit(send, 300, "198.51.100.1");
    clock = new Date(clock.getTime() + 60 * 60 * 1000 + 1000);
    expect((await send("198.51.100.1")).status).toBe(201);
  });

  it("limits /oauth/device_authorization to 30 in 10 minutes", async () => {
    await expectLimit((ip) => postForm("/oauth/device_authorization", ip, { client_id: CLI_CLIENT_ID }), 30, "198.51.100.2");
  });

  it("limits /oauth/authorize to 60 a minute, and the orchestrator's authorize endpoint shares it", async () => {
    const send = (ip: string, path = "/oauth/authorize") => fetch(`${base}${path}`, { headers: from(ip) });
    for (let i = 0; i < 59; i++) expect((await send("198.51.100.3")).status).not.toBe(429);
    expect((await send("198.51.100.3", "/oauth/orchestrator/authorize")).status).not.toBe(429); // the 60th
    const over = await send("198.51.100.3");
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await send("203.0.113.250")).status).not.toBe(429);
  });

  it("counts only failed /oauth/token requests: 60 a minute per address, then a 429", async () => {
    const bad = (ip: string) => postForm("/oauth/token", ip, { grant_type: "authorization_code", client_id: CLI_CLIENT_ID });
    await expectLimit(bad, 60, "198.51.100.4");
    clock = new Date(clock.getTime() + 60 * 1000 + 1000);
    expect((await bad("198.51.100.4")).status).toBe(400);
  });

  it("doesn't count device sign-in polls that are still waiting (authorization_pending, slow_down)", async () => {
    const ip = "198.51.100.7";
    const started = (await (await postForm("/oauth/device_authorization", ip, { client_id: CLI_CLIENT_ID })).json()) as { device_code: string };
    const poll = () => postForm("/oauth/token", ip, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: CLI_CLIENT_ID, device_code: started.device_code });
    for (let i = 0; i < 100; i++) {
      const r = await poll();
      expect(r.status).toBe(400);
      expect(["authorization_pending", "slow_down"]).toContain(((await r.json()) as { error: string }).error);
    }
  });

  it("never limits successful token exchanges, however many come from one address", async () => {
    const ip = "198.51.100.5";
    const verifier = "v".repeat(50);
    for (let i = 0; i < 130; i++) {
      await authStore.putAuthCode({ codeHash: sha256(`code-${i}`), userId: "u1", clientId: CLI_CLIENT_ID, redirectUri: "", codeChallenge: sha256(verifier), scope: "", resource: "https://hub.example.com/mcp", expiresAt: new Date(clock.getTime() + 60_000) });
      const r = await postForm("/oauth/token", ip, { grant_type: "authorization_code", client_id: CLI_CLIENT_ID, code: `code-${i}`, code_verifier: verifier, redirect_uri: "" });
      expect(r.status).toBe(200);
    }
  });

  it("successes don't use up the failure allowance", async () => {
    const ip = "198.51.100.6";
    const verifier = "v".repeat(50);
    const bad = () => postForm("/oauth/token", ip, { grant_type: "authorization_code", client_id: CLI_CLIENT_ID });
    for (let i = 0; i < 59; i++) expect((await bad()).status).toBe(400);
    for (let i = 0; i < 20; i++) {
      await authStore.putAuthCode({ codeHash: sha256(`ok-${i}`), userId: "u1", clientId: CLI_CLIENT_ID, redirectUri: "", codeChallenge: sha256(verifier), scope: "", resource: "https://hub.example.com/mcp", expiresAt: new Date(clock.getTime() + 60_000) });
      expect((await postForm("/oauth/token", ip, { grant_type: "authorization_code", client_id: CLI_CLIENT_ID, code: `ok-${i}`, code_verifier: verifier, redirect_uri: "" })).status).toBe(200);
    }
    expect((await bad()).status).toBe(400); // the 60th failure
    expect((await bad()).status).toBe(429);
  });
});

describe("a client's address", () => {
  const req = (remote: string, xff?: string) => ({ socket: { remoteAddress: remote }, headers: xff ? { "x-forwarded-for": xff } : {} }) as never;

  it("is the connecting address when it isn't a proxy", () => {
    expect(clientIp(req("203.0.113.9"))).toBe("203.0.113.9");
    // A client that connects straight to the hub can't pick its own address.
    expect(clientIp(req("203.0.113.9", "1.2.3.4"))).toBe("203.0.113.9");
  });

  it("is the left-most X-Forwarded-For when a proxy on this host or network passes it on", () => {
    expect(clientIp(req("127.0.0.1", "198.51.100.7, 10.0.0.2"))).toBe("198.51.100.7");
    expect(clientIp(req("::ffff:172.18.0.3", "198.51.100.7"))).toBe("198.51.100.7");
    expect(clientIp(req("10.1.2.3", "not an address"))).toBe("10.1.2.3");
    expect(clientIp(req("127.0.0.1"))).toBe("127.0.0.1");
  });
});

describe("a client's address, as a limiter key", () => {
  const req = (remote: string, xff?: string) => ({ socket: { remoteAddress: remote }, headers: xff ? { "x-forwarded-for": xff } : {} }) as never;

  it("groups IPv6 addresses by their /64", () => {
    const a = clientIp(req("2001:db8:1:2:aaaa:bbbb:cccc:dddd"));
    expect(a).toBe(clientIp(req("2001:db8:1:2::1")));
    expect(a).toBe(clientIp(req("2001:0DB8:0001:0002:0:0:0:9")));
    expect(a).not.toBe(clientIp(req("2001:db8:1:3::1")));
    expect(clientIp(req("127.0.0.1", "2001:db8:1:2:1:2:3:4"))).toBe(a);
  });

  it("treats IPv4-mapped IPv6 as the plain IPv4 address", () => {
    expect(clientIp(req("::ffff:203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIp(req("::ffff:cb00:7109"))).toBe("203.0.113.9");
    expect(clientIp(req("127.0.0.1", "::ffff:198.51.100.7"))).toBe("198.51.100.7");
  });
});

describe("RateLimiter memory", () => {
  const t0 = new Date("2026-11-11T12:00:00Z");

  it("never holds more than its cap of keys, evicting the oldest first", () => {
    const l = new RateLimiter(60_000, 100);
    for (let i = 0; i < 250; i++) l.allow(`k${i}`, 5, t0);
    expect(l.size).toBeLessThanOrEqual(100);
    // The newest key survives with its count; the oldest was forgotten.
    for (let i = 0; i < 4; i++) expect(l.allow("k249", 5, t0)).toBe(true);
    expect(l.allow("k249", 5, t0)).toBe(false);
    expect(l.retryAfterMs("k0", t0)).toBe(0);
  });

  it("drops expired windows before evicting live ones", () => {
    const l = new RateLimiter(60_000, 10);
    for (let i = 0; i < 10; i++) l.allow(`old${i}`, 1, t0);
    const later = new Date(t0.getTime() + 61_000);
    l.allow("fresh", 1, later);
    expect(l.size).toBe(1);
  });
});
