import { fetchFor, type FetchLike } from "./http.js";
import type { ProviderInstance } from "./types.js";

export interface CheckResult {
  instance: string;
  status: "ok" | "off" | "failed";
  lines: string[];
}

const PROBE: Record<ProviderInstance["type"], string> = {
  github: "/meta",
  gitlab: "/version",
  "bitbucket-cloud": "/repositories?pagelen=1",
  "bitbucket-dc": "/application-properties",
};

/**
 * Tests each instance the way `admin-cli.js providers check` (in the hub image) and hub startup do:
 * the API answers (TLS and CA included), the OAuth authorize URL answers, and the
 * callback URL the operator must register is printed.
 * Any HTTP answer below 500 counts as reachable: a 401 still proves TLS and routing work.
 */
export async function checkInstances(
  instances: ProviderInstance[],
  baseUrl: string,
  fetchOverride?: FetchLike,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const inst of instances) {
    if (!inst.enabled) {
      results.push({ instance: inst.id, status: "off", lines: [inst.oauth ? "disabled in config" : "no OAuth credentials, so it stays off"] });
      continue;
    }
    const f = fetchFor(inst, fetchOverride);
    const lines: string[] = [];
    let failed = false;
    const probe = async (label: string, url: string) => {
      try {
        const res = await f(url);
        if (res.status >= 500) {
          failed = true;
          lines.push(`✗ ${label}: ${url} answered ${res.status}`);
        } else {
          lines.push(`✓ ${label}: ${url} (${res.status})`);
        }
      } catch (err) {
        failed = true;
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        lines.push(`✗ ${label}: ${url} unreachable (${cause?.code ?? cause?.message ?? (err as Error).message})`);
      }
    };
    await probe("API", inst.apiUrl + PROBE[inst.type]);
    if (inst.oauth) {
      await probe("OAuth authorize", `${inst.oauth.authorizeUrl}?client_id=${encodeURIComponent(inst.oauth.clientId)}&response_type=code`);
    }
    lines.push(`  register this callback on ${inst.displayName}: ${baseUrl}/oauth/callback/${inst.id}`);
    results.push({ instance: inst.id, status: failed ? "failed" : "ok", lines });
  }
  return results;
}
