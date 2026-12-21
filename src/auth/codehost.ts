import { fetchFor, type FetchLike } from "../providers/http.js";
import type { ProviderInstance } from "../providers/types.js";

/**
 * The hub's side of "Sign in with GitHub / GitLab / Bitbucket": build the code host's
 * authorize URL, exchange the returned code, and look up who signed in.
 * Code-host tokens stay on the hub; clients only ever get hub tokens.
 */

export interface CodeHostTokens {
  accessToken: string;
  refreshToken?: string | undefined;
  expiresAt?: Date | undefined;
  scopes?: string[] | undefined;
}

export interface CodeHostIdentity {
  providerUserId: string;
  username: string;
}

export class CodeHostAuthError extends Error {
  /** `refused`: the host said no (the user must link again). `unavailable`: try again later. */
  constructor(
    message: string,
    public readonly kind: "refused" | "unavailable" = "refused",
  ) {
    super(message);
    this.name = "CodeHostAuthError";
  }
}

export function callbackUrl(baseUrl: string, instance: ProviderInstance): string {
  return `${baseUrl}/oauth/callback/${instance.id}`;
}

export function authorizeUrl(instance: ProviderInstance, baseUrl: string, state: string): string {
  if (!instance.oauth) throw new CodeHostAuthError(`${instance.id} has no OAuth app`);
  const u = new URL(instance.oauth.authorizeUrl);
  u.searchParams.set("client_id", instance.oauth.clientId);
  u.searchParams.set("redirect_uri", callbackUrl(baseUrl, instance));
  u.searchParams.set("state", state);
  u.searchParams.set("response_type", "code");
  if (instance.oauth.scopes.length) u.searchParams.set("scope", instance.oauth.scopes.join(" "));
  return u.toString();
}

/** OAuth errors that are about the hub's own app or the host's load, not about the person's sign-in. */
const NOT_THE_PERSON = new Set(["invalid_client", "unauthorized_client", "incorrect_client_credentials", "temporarily_unavailable", "server_error", "slow_down", "rate_limited"]);

/**
 * Whether a failed token request means the person has to sign in again. Only an OAuth error about their grant does: a
 * wrong client secret on the hub, a rate limit or an answer that isn't OAuth's must not cost members their access.
 */
function failureKind(status: number, error: unknown): "refused" | "unavailable" {
  if (status >= 500 || status === 408 || status === 429) return "unavailable";
  return typeof error === "string" && !NOT_THE_PERSON.has(error) ? "refused" : "unavailable";
}

export interface CodeHostAuth {
  exchange(instance: ProviderInstance, code: string, baseUrl: string, now: Date): Promise<CodeHostTokens>;
  /** Trades a code-host refresh token for new tokens. Throws CodeHostAuthError when the host refuses it. */
  refresh(instance: ProviderInstance, refreshToken: string, now: Date): Promise<CodeHostTokens>;
  identify(instance: ProviderInstance, accessToken: string): Promise<CodeHostIdentity>;
}

export function codeHostAuth(fetchOverride?: FetchLike): CodeHostAuth {
  async function tokenRequest(instance: ProviderInstance, params: Record<string, string>, now: Date, what: string): Promise<CodeHostTokens> {
    const oauth = instance.oauth;
    if (!oauth) throw new CodeHostAuthError(`${instance.id} has no OAuth app`);
    const f = fetchFor(instance, fetchOverride);
    const form = new URLSearchParams(params);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "agenthub",
    };
    // Bitbucket wants client credentials as HTTP Basic; GitHub and GitLab take them in the body.
    if (instance.type === "bitbucket-cloud" || instance.type === "bitbucket-dc") {
      headers.Authorization = "Basic " + Buffer.from(`${oauth.clientId}:${oauth.clientSecret}`).toString("base64");
    } else {
      form.set("client_id", oauth.clientId);
      form.set("client_secret", oauth.clientSecret);
    }
    const res = await f(oauth.tokenUrl, { method: "POST", headers, body: form.toString() });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // GitHub answers refused grants with 200 and an `error` field.
    if (!res.ok || typeof body.access_token !== "string") {
      const why = typeof body.error_description === "string" ? body.error_description : typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
      throw new CodeHostAuthError(`${instance.displayName} ${what} failed: ${why}`, failureKind(res.status, body.error));
    }
    return {
      accessToken: body.access_token,
      refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
      expiresAt: typeof body.expires_in === "number" ? new Date(now.getTime() + body.expires_in * 1000) : undefined,
      scopes: typeof body.scope === "string" ? body.scope.split(/[ ,]+/).filter(Boolean) : undefined,
    };
  }

  return {
    exchange(instance, code, baseUrl, now) {
      return tokenRequest(instance, { grant_type: "authorization_code", code, redirect_uri: callbackUrl(baseUrl, instance) }, now, "sign-in");
    },

    refresh(instance, refreshToken, now) {
      return tokenRequest(instance, { grant_type: "refresh_token", refresh_token: refreshToken }, now, "token refresh");
    },

    async identify(instance, accessToken) {
      const f = fetchFor(instance, fetchOverride);
      const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json", "User-Agent": "agenthub" };
      const get = async (url: string) => {
        const res = await f(url, { headers });
        if (!res.ok) throw new CodeHostAuthError(`${instance.displayName} user lookup failed: HTTP ${res.status}`);
        return res;
      };
      switch (instance.type) {
        case "github": {
          const u = (await (await get(`${instance.apiUrl}/user`)).json()) as { id: number; login: string };
          return { providerUserId: String(u.id), username: u.login };
        }
        case "gitlab": {
          const u = (await (await get(`${instance.apiUrl}/user`)).json()) as { id: number; username: string };
          return { providerUserId: String(u.id), username: u.username };
        }
        case "bitbucket-cloud": {
          const u = (await (await get(`${instance.apiUrl}/user`)).json()) as { uuid: string; username?: string; nickname?: string };
          return { providerUserId: u.uuid, username: u.username ?? u.nickname ?? "user" };
        }
        case "bitbucket-dc": {
          // Data Center has no "current user" REST resource; the whoami servlet returns the username.
          const res = await get(`${instance.webUrl}/plugins/servlet/applinks/whoami`);
          const slug = (await (res.text ? res.text() : Promise.resolve(String(await res.json())))).trim();
          if (!slug) throw new CodeHostAuthError("Bitbucket did not report a username");
          const u = (await (await get(`${instance.apiUrl}/users/${encodeURIComponent(slug)}`)).json()) as { id: number; slug: string };
          return { providerUserId: String(u.id), username: u.slug };
        }
      }
    },
  };
}
