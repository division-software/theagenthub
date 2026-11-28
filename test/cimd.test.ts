import type { LookupAddress } from "node:dns";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { ClientMetadataError, ClientMetadataResolver, clientIdProblem, guardedFetchWith, isPublicAddress, parseDocument, publicOnlyLookup, type MetadataFetch } from "../src/auth/cimd.js";

const ID = "https://app.example/oauth/client.json";
const doc = (extra: Record<string, unknown> = {}) => JSON.stringify({ client_id: ID, client_name: "App", redirect_uris: ["http://127.0.0.1/cb"], ...extra });

describe("client_id URLs", () => {
  it("accepts normal https URLs with a path on a host name", () => {
    expect(clientIdProblem(ID)).toBeUndefined();
    expect(clientIdProblem("https://app.example/c.json?v=2")).toBeUndefined();
  });

  it.each([
    ["http://app.example/c.json", "https"],
    ["https://app.example/", "path"],
    ["https://app.example", "path"],
    ["https://u:p@app.example/c.json", "credentials"],
    ["https://app.example/c.json#x", "fragment"],
    ["https://app.example/a/../c.json", "segments"],
    ["https://app.example:8443/c.json", "port"],
    ["https://APP.example/c.json", "normal form"],
    ["https://127.0.0.1/c.json", "IP address"],
    ["https://[::1]/c.json", "IP address"],
    ["https://intranet/c.json", "public host name"],
    [`https://app.example/${"a".repeat(600)}`, "too long"],
  ])("refuses %s", (id, why) => {
    expect(clientIdProblem(id)).toContain(why);
  });
});

describe("concurrent metadata fetches", () => {
  it("fails fast beyond 8 in flight instead of queueing, and doesn't remember that as the app's failure", async () => {
    const release: Array<() => void> = [];
    let started = 0;
    const slow: MetadataFetch = (url) => {
      started++;
      return new Promise((resolve) => release.push(() => resolve({ status: 200, contentType: "application/json", cacheControl: "", body: JSON.stringify({ client_id: url, client_name: "App", redirect_uris: ["http://127.0.0.1/cb"] }) })));
    };
    const r = new ClientMetadataResolver({ fetch: slow });
    const url = (i: number) => `https://app${i}.example/c.json`;
    const first = Array.from({ length: 8 }, (_, i) => r.resolve(url(i)));
    await new Promise((res) => setTimeout(res, 0));
    expect(started).toBe(8);
    // The same URL joins the fetch already running; a ninth distinct one is refused at once.
    const joined = r.resolve(url(0));
    await expect(r.resolve(url(8))).rejects.toThrow(/too many|try again/i);
    expect(started).toBe(8);
    release.forEach((f) => f());
    await Promise.all([...first, joined]);
    // Room again, and the refused app wasn't cached as broken.
    const ninth = r.resolve(url(8));
    await new Promise((res) => setTimeout(res, 0));
    release.forEach((f) => f());
    expect((await ninth).clientId).toBe(url(8));
  });
});

describe("public address check", () => {
  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows %s", (a) => expect(isPublicAddress(a)).toBe(true));
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "64:ff9b::a00:1",
    "not-an-ip",
  ])("blocks %s", (a) => expect(isPublicAddress(a)).toBe(false));

  const resolver = (addresses: LookupAddress[]) => (_h: string, cb: (e: NodeJS.ErrnoException | null, a: LookupAddress[]) => void) => cb(null, addresses);
  const run = (addresses: LookupAddress[], all: boolean) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>((r) => publicOnlyLookup(resolver(addresses))("app.example", { all }, (err, address) => r({ err, address })));

  it("lets connections through only when every resolved address is public", async () => {
    expect((await run([{ address: "8.8.8.8", family: 4 }], false)).address).toBe("8.8.8.8");
    expect((await run([{ address: "8.8.8.8", family: 4 }], true)).address).toEqual([{ address: "8.8.8.8", family: 4 }]);
    const mixed = await run([{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }], true);
    expect(mixed.err?.code).toBe("EADDRNOTPUBLIC");
    expect((await run([{ address: "127.0.0.1", family: 4 }], false)).err?.code).toBe("EADDRNOTPUBLIC");
    expect((await run([], false)).err?.code).toBe("EADDRNOTPUBLIC");
  });
});

describe("metadata documents", () => {
  const now = new Date("2026-11-11T12:00:00Z");
  it("parses a valid public client", () => {
    expect(parseDocument(ID, doc({ client_name: "  App  " }), now)).toMatchObject({ clientId: ID, clientName: "App", redirectUris: ["http://127.0.0.1/cb"] });
  });

  it.each([
    ["not json", "{", "valid JSON"],
    ["an array", "[]", "JSON object"],
    ["another client_id", doc({ client_id: "https://other.example/c.json" }), "doesn't match"],
    ["no name", doc({ client_name: "" }), "client_name"],
    ["no redirects", doc({ redirect_uris: [] }), "redirect_uris"],
    ["an http redirect", doc({ redirect_uris: ["http://app.example/cb"] }), "redirect_uris"],
    ["a secret", doc({ client_secret: "x" }), "secret"],
    ["private_key_jwt", doc({ token_endpoint_auth_method: "private_key_jwt" }), "public clients"],
  ])("refuses %s", (_what, body, why) => {
    expect(() => parseDocument(ID, body, now)).toThrow(why);
  });
});

describe("resolver", () => {
  function setup(respond: MetadataFetch, allowedHosts?: string[]) {
    let clock = 0;
    let calls = 0;
    const r = new ClientMetadataResolver({
      now: () => clock,
      allowedHosts,
      fetch: async (u) => {
        calls++;
        return respond(u);
      },
    });
    return { r, tick: (ms: number) => (clock += ms), calls: () => calls };
  }
  const ok = (cacheControl = ""): MetadataFetch => async () => ({ status: 200, contentType: "application/json; charset=utf-8", cacheControl, body: doc() });

  it("caches within max-age, bounded to at least 5 minutes", async () => {
    const s = setup(ok("max-age=10"));
    await s.r.resolve(ID);
    s.tick(4 * 60e3);
    await s.r.resolve(ID);
    expect(s.calls()).toBe(1);
    s.tick(2 * 60e3);
    await s.r.resolve(ID);
    expect(s.calls()).toBe(2);
  });

  it("shares one fetch between concurrent requests", async () => {
    const s = setup(ok());
    await Promise.all([s.r.resolve(ID), s.r.resolve(ID), s.r.resolve(ID)]);
    expect(s.calls()).toBe(1);
  });

  it("remembers failures for a minute", async () => {
    const s = setup(async () => ({ status: 500, contentType: "", cacheControl: "", body: "" }));
    await expect(s.r.resolve(ID)).rejects.toThrow("HTTP 500");
    await expect(s.r.resolve(ID)).rejects.toThrow("HTTP 500");
    expect(s.calls()).toBe(1);
    s.tick(61e3);
    await expect(s.r.resolve(ID)).rejects.toThrow(ClientMetadataError);
    expect(s.calls()).toBe(2);
  });

  it("requires a JSON content type and hides network error details", async () => {
    await expect(setup(async () => ({ status: 200, contentType: "text/html", cacheControl: "", body: doc() })).r.resolve(ID)).rejects.toThrow("not JSON");
    await expect(setup(async () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.1:443"))).r.resolve(ID)).rejects.toThrow("could not be fetched");
  });

  it("applies the operator's host list without fetching others", async () => {
    const s = setup(ok(), ["*.trusted.example", "app.example"]);
    await s.r.resolve(ID);
    await expect(s.r.resolve("https://evil.example/c.json")).rejects.toThrow("doesn't accept apps from evil.example");
    expect(s.calls()).toBe(1);
  });
});

describe("guarded fetch", () => {
  it("never connects when the host name resolves to a private address", async () => {
    let connections = 0;
    const server = createServer((sock) => {
      connections++;
      sock.destroy();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    let lookups = 0;
    const fetchDoc = guardedFetchWith((_host, cb) => {
      lookups++;
      cb(null, [{ address: "127.0.0.1", family: 4 }]);
    });
    await expect(fetchDoc(`https://rebind.example:${port}/c.json`)).rejects.toThrow();
    expect(lookups).toBeGreaterThan(0);
    expect(connections).toBe(0);
    await new Promise<void>((r) => server.close(() => r()));
  });
});
