import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import type { ProviderInstance } from "./types.js";

/**
 * Outbound HTTP to code hosts. The hub only ever calls an instance's configured URLs
 * (API, OAuth token endpoint), never a URL taken from a user or a message, so there is
 * no SSRF surface here.
 */

export interface HttpResponse {
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export type FetchLike = (url: string, init?: FetchInit) => Promise<HttpResponse>;

const dispatchers = new Map<string, Dispatcher>();

function dispatcherFor(instance: ProviderInstance): Dispatcher | undefined {
  if (!instance.caBundlePath) return undefined;
  let d = dispatchers.get(instance.id);
  if (!d) {
    // Add the instance's CA to the default roots rather than replacing them.
    const ca = readFileSync(instance.caBundlePath, "utf8");
    d = new Agent({ connect: { ca: [...rootCertificates, ca] } });
    dispatchers.set(instance.id, d);
  }
  return d;
}

/** A fetch bound to one instance: its CA bundle and a 10 s timeout. Tests pass their own. */
export function fetchFor(instance: ProviderInstance, override?: FetchLike): FetchLike {
  if (override) return override;
  const dispatcher = dispatcherFor(instance);
  return (url, init = {}) =>
    undiciFetch(url, {
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(10_000),
    });
}
