import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { validRedirect } from "./redirects.js";
import type { OAuthClient } from "./store.js";

/**
 * OAuth Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document),
 * the MCP spec's preferred way for a harness to register: its client_id is an HTTPS URL,
 * and the hub fetches the client's metadata from that URL.
 *
 * Fetching a URL a stranger chose is a server-side request forgery risk, so the fetch
 * only reaches public addresses (checked on the address actually connected to, which
 * also stops DNS rebinding), follows no redirects, reads at most MAX_BYTES, and gives up
 * after TIMEOUT_MS. An operator can also limit which hosts may serve documents.
 */

export const MAX_BYTES = 8 * 1024;
const TIMEOUT_MS = 5_000;
const MAX_URL_LENGTH = 512;
/** Cache bounds: Cache-Control max-age is honoured inside them. */
const MIN_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
/** Failures are remembered briefly, so a bad client_id can't make the hub fetch on every request. */
const FAILURE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;
/** Documents fetched at once; more are refused until one finishes. */
const MAX_INFLIGHT = 8;

export class ClientMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientMetadataError";
  }
}

export interface ClientMetadataOptions {
  /** When set, only these hosts may serve documents. `*.example.com` matches subdomains. */
  allowedHosts?: string[];
  now?: () => number;
  /** Test seam: replaces the guarded network fetch. */
  fetch?: MetadataFetch;
}

export type MetadataFetch = (url: string) => Promise<{ status: number; contentType: string; cacheControl: string; body: string }>;

/** A client_id the hub resolves by fetching it, rather than one it issued. */
export function isMetadataClientId(id: string): boolean {
  return id.startsWith("https://");
}

/** Returns a reason the URL can't be a client_id, or undefined when it's fine. */
export function clientIdProblem(id: string): string | undefined {
  if (id.length > MAX_URL_LENGTH) return "client_id URL is too long";
  let u: URL;
  try {
    u = new URL(id);
  } catch {
    return "client_id is not a URL";
  }
  if (u.protocol !== "https:") return "client_id URL must use https";
  if (u.username || u.password) return "client_id URL must not contain credentials";
  if (u.hash || id.includes("#")) return "client_id URL must not contain a fragment";
  if (u.pathname === "/" || u.pathname === "") return "client_id URL must have a path";
  if (/\/\.\.?(\/|$|\?)/.test(id.slice(u.origin.length))) return "client_id URL must not contain . or .. segments";
  if (u.port && u.port !== "443") return "client_id URL must use the default https port";
  // The URL has to be in normal form, or two spellings could name one client.
  if (u.href !== id) return "client_id URL must be in normal form";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return "client_id URL must use a host name, not an IP address";
  if (!host.includes(".")) return "client_id URL must use a public host name";
  return undefined;
}

export class ClientMetadataResolver {
  private readonly cache = new Map<string, { expires: number; client?: OAuthClient; error?: string }>();
  private readonly inflight = new Map<string, Promise<OAuthClient>>();
  private readonly fetchDoc: MetadataFetch;

  constructor(private readonly opts: ClientMetadataOptions = {}) {
    this.fetchDoc = opts.fetch ?? guardedFetch;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Resolves a URL client_id to a public client, or throws ClientMetadataError. */
  async resolve(clientId: string): Promise<OAuthClient> {
    const problem = clientIdProblem(clientId);
    if (problem) throw new ClientMetadataError(problem);
    const host = new URL(clientId).hostname;
    if (!hostAllowed(host, this.opts.allowedHosts)) throw new ClientMetadataError(`this hub doesn't accept apps from ${host}`);

    const hit = this.cache.get(clientId);
    if (hit && hit.expires > this.now()) {
      if (hit.client) return hit.client;
      throw new ClientMetadataError(hit.error!);
    }
    let p = this.inflight.get(clientId);
    if (!p) {
      // Fail fast rather than queue: anyone can name any URL, so the fetches can't be allowed to pile up. Not
      // remembered, since it says nothing about the app.
      if (this.inflight.size >= MAX_INFLIGHT) throw new ClientMetadataError("the hub is fetching many apps' documents right now; try again in a moment");
      p = this.load(clientId).finally(() => this.inflight.delete(clientId));
      this.inflight.set(clientId, p);
    }
    return p;
  }

  private async load(clientId: string): Promise<OAuthClient> {
    try {
      const doc = await this.fetchDoc(clientId);
      if (doc.status !== 200) throw new ClientMetadataError(`the app's metadata document returned HTTP ${doc.status}`);
      if (!/^application\/([a-z0-9.+-]+\+)?json\b/i.test(doc.contentType)) {
        throw new ClientMetadataError("the app's metadata document is not JSON");
      }
      const client = parseDocument(clientId, doc.body, new Date(this.now()));
      this.remember(clientId, { expires: this.now() + ttlFrom(doc.cacheControl), client });
      return client;
    } catch (err) {
      const message = err instanceof ClientMetadataError ? err.message : "the app's metadata document could not be fetched";
      this.remember(clientId, { expires: this.now() + FAILURE_TTL_MS, error: message });
      throw new ClientMetadataError(message);
    }
  }

  private remember(clientId: string, entry: { expires: number; client?: OAuthClient; error?: string }) {
    this.cache.delete(clientId);
    this.cache.set(clientId, entry);
    // Oldest first: drop from the front once the cache is full.
    while (this.cache.size > MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
  }
}

/** Validates a fetched document. Exported for tests. */
export function parseDocument(clientId: string, body: string, now: Date): OAuthClient {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    throw new ClientMetadataError("the app's metadata document is not valid JSON");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ClientMetadataError("the app's metadata document must be a JSON object");
  const d = doc as Record<string, unknown>;
  if (d.client_id !== clientId) throw new ClientMetadataError("the metadata document's client_id doesn't match its URL");
  if (typeof d.client_name !== "string" || !d.client_name.trim()) throw new ClientMetadataError("the metadata document needs a client_name");
  const uris = d.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === "string" && validRedirect(u))) {
    throw new ClientMetadataError("the metadata document's redirect_uris must be 1-10 https URLs or http loopback URLs");
  }
  // Only public clients: the document is public, so it can't carry a secret.
  if ("client_secret" in d || "client_secret_expires_at" in d) throw new ClientMetadataError("a metadata document must not contain a client secret");
  const method = d.token_endpoint_auth_method ?? "none";
  if (method !== "none") throw new ClientMetadataError("this hub accepts only public clients (token_endpoint_auth_method none)");
  return {
    clientId,
    clientName: d.client_name.trim().slice(0, 100),
    redirectUris: uris as string[],
    tokenEndpointAuthMethod: "none",
    createdAt: now,
  };
}

function hostAllowed(host: string, allowed: string[] | undefined): boolean {
  if (!allowed || allowed.length === 0) return true;
  const h = host.toLowerCase();
  return allowed.some((a) => {
    const p = a.toLowerCase();
    return p.startsWith("*.") ? h.endsWith(p.slice(1)) : h === p;
  });
}

function ttlFrom(cacheControl: string): number {
  const cc = cacheControl.toLowerCase();
  if (/\bno-store\b|\bno-cache\b/.test(cc)) return MIN_TTL_MS;
  const m = /\bmax-age=(\d+)/.exec(cc);
  const ms = m ? Number(m[1]) * 1000 : DEFAULT_TTL_MS;
  return Math.min(Math.max(ms, MIN_TTL_MS), MAX_TTL_MS);
}

// ------------------------------------------------------------ the guarded fetch

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, including cloud metadata at 169.254.169.254
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved and broadcast
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96], // NAT64 can reach IPv4 private ranges
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4 embeds arbitrary IPv4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10],
  ["ff00::", 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

/** True for addresses on the public internet. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  const lower = address.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible addresses: check the IPv4 inside.
  const mapped = /^::(ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isPublicAddress(mapped[2]!);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1]!, 16);
    const lo = parseInt(hexMapped[2]!, 16);
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (lower.startsWith("::ffff:")) return false;
  return !blocked.check(address, "ipv6");
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A dns.lookup that refuses non-public addresses. The socket connects to the address
 * this returns, so the check can't be bypassed by a second, different DNS answer.
 */
export function publicOnlyLookup(
  resolve: (host: string, cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void = (h, cb) =>
    dnsLookup(h, { all: true, verbatim: true }, cb),
) {
  return (hostname: string, options: { all?: boolean } | number | undefined, callback: LookupCallback) => {
    const all = typeof options === "object" && options?.all === true;
    resolve(hostname, (err, addresses) => {
      if (err) return callback(err, all ? [] : "", 0);
      if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) {
        const e = Object.assign(new Error(`${hostname} resolves to a non-public address`), { code: "EADDRNOTPUBLIC" });
        return callback(e, all ? [] : "", 0);
      }
      if (all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

type Resolve = Parameters<typeof publicOnlyLookup>[0];

/** The network fetch for metadata documents. `resolve` replaces DNS in tests. */
export function guardedFetchWith(resolve?: Resolve): MetadataFetch {
  let agent: Agent | undefined;
  return (url) => {
    agent ??= new Agent({ connect: { lookup: publicOnlyLookup(resolve) as never, timeout: TIMEOUT_MS } });
    return fetchDocument(url, agent);
  };
}

const guardedFetch = guardedFetchWith();

async function fetchDocument(url: string, agent: Agent) {
  const res = await undiciFetch(url, {
    headers: { Accept: "application/json", "User-Agent": "agenthub" },
    redirect: "manual",
    dispatcher: agent,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let body = "";
  if (res.status === 200 && res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new ClientMetadataError(`the app's metadata document is larger than ${MAX_BYTES / 1024} KB`);
      }
      chunks.push(value);
    }
    body = Buffer.concat(chunks).toString("utf8");
  } else {
    await res.body?.cancel();
  }
  return {
    status: res.status,
    contentType: res.headers.get("content-type") ?? "",
    cacheControl: res.headers.get("cache-control") ?? "",
    body,
  };
}
