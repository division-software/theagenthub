import type { IncomingMessage, ServerResponse } from "node:http";
import { WORKER_CLIENT_PREFIX, type Store } from "../projects/store.js";
import type { HubConfig } from "../providers/config.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { CodeHostClient } from "../providers/clients.js";
import type { ProviderInstance } from "../providers/types.js";
import { authorizeUrl, CodeHostAuthError, type CodeHostAuth } from "./codehost.js";
import { createHmac } from "node:crypto";
import { normalizeUserCode, randomToken, readSession, safeEqual, sha256, signSession, userCode, verifyPkce, verifySession } from "./crypto.js";
import { ClientMetadataError, clientIdProblem, isMetadataClientId, type ClientMetadataResolver } from "./cimd.js";
import { consentPage, deviceConsentPage, deviceEntryPage, messagePage, pickerPage, successPage, type ClientOrigin } from "./pages.js";
import { isLoopbackRedirect, redirectMatches, validRedirect } from "./redirects.js";
import type { AuthorizeRequest, AuthStore, DeviceGrant, HubUser, LoginTxn, OAuthClient } from "./store.js";
import { botFamily, type BotService } from "./bots.js";
import { clientIp } from "./client-ip.js";
import { RateLimiter } from "../messages/rate-limit.js";

export { redirectMatches, validRedirect } from "./redirects.js";

/**
 * The hub's own OAuth 2.1 authorization server. It federates sign-in to the configured
 * code hosts and issues short-lived, audience-bound hub tokens:
 *
 * - authorization code + PKCE (S256 only) for MCP harnesses, which identify themselves with a
 *   Client ID Metadata Document URL or through Dynamic Client Registration
 * - device flow for the `agenthub` CLI and hooks
 * - rotating refresh tokens with reuse detection and a short grace window for parallel refreshes
 */

export const ACCESS_TTL_S = 60 * 60;
export const REFRESH_TTL_S = 30 * 24 * 60 * 60;
/** A rotated refresh token still works this long, so parallel hook processes don't trip reuse detection. */
export const REFRESH_GRACE_MS = 30 * 1000;
const CODE_TTL_MS = 60 * 1000;
const TXN_TTL_MS = 10 * 60 * 1000;
const DEVICE_TTL_S = 10 * 60;
const DEVICE_INTERVAL_S = 5;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const SCOPE = "agenthub";
export const CLI_CLIENT_ID = "agenthub-cli";
/**
 * The orchestrator's MCP endpoint. Its tokens are audience-bound to this URL, so a token for /mcp (harnesses,
 * hooks, the CLI, bots) never works here, and getting one always goes through the consent page.
 */
export const ORCHESTRATOR_PATH = "/mcp/orchestrator";
/**
 * The launcher API, for `agenthub launcher`. Its tokens come from the CLI's device flow, or from exchanging the CLI's
 * ordinary sign-in (RFC 8693), and work only there.
 */
export const LAUNCHER_PATH = "/api/launcher";
export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
export const REFRESH_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:refresh_token";
/** The launcher grant exchanged from one CLI sign-in: one per sign-in, so exchanging again replaces it. */
const EXCHANGED_SUFFIX = "_launcher";
export function exchangedLauncherFamily(cliFamilyId: string): string {
  return `${cliFamilyId}${EXCHANGED_SUFFIX}`;
}
/** The CLI sign-in an exchanged launcher credential came from; undefined for a launcher's own browser sign-in. */
export function cliFamilyOf(launcherFamilyId: string): string | undefined {
  return launcherFamilyId.endsWith(EXCHANGED_SUFFIX) ? launcherFamilyId.slice(0, -EXCHANGED_SUFFIX.length) : undefined;
}
/** The `instanceId` of a login transaction waiting on the consent page; no code host id can look like it. */
const CONSENT_TXN = "!consent";
const SESSION_COOKIE = "ah_session";
/** The admin panel's own cookie, scoped to /admin and signed with a separate key. */
const OPERATOR_COOKIE = "ah_operator";
const OPERATOR_TTL_MS = 8 * 60 * 60 * 1000;
const TXN_COOKIE = "ah_txn";
/** The code host this browser last signed in with, so the picker can offer it first. Not a credential. */
const LAST_HOST_COOKIE = "ah_last_host";
const LAST_HOST_MAX_AGE_S = 365 * 24 * 3600;

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const c = (req.headers.cookie ?? "").split(/;\s*/).find((x) => x.startsWith(`${name}=`));
  return c?.slice(name.length + 1);
}

export interface AuthServerDeps {
  config: HubConfig;
  registry: ProviderRegistry;
  store: Store;
  auth: AuthStore;
  codeHost: CodeHostAuth;
  sessionSecret: string;
  /** Enables the client-credentials grant for bot clients. */
  bots?: BotService;
  /** Enables Client ID Metadata Documents: client_ids that are HTTPS URLs. */
  clientMetadata?: ClientMetadataResolver;
  /**
   * Who may open the admin panel at /admin: code-host accounts as `<instance id>:<username>`
   * or `<instance id>:#<numeric user id>`, from AGENTHUB_OPERATORS. Empty turns the panel off.
   */
  operators?: string[];
  /**
   * The code-host client for an instance, as the rest of the hub gets one. With it, a device sign-in on a GitHub App
   * host asks whether the App is installed for the person, and the success page leaves out the install step if so.
   */
  clients?: (instance: ProviderInstance) => CodeHostClient;
  /** Turns the per-address limits off, for tests that sign in more often than a real address would. */
  rateLimits?: boolean;
  now?: () => Date;
}

/** A code-host account on the operator list, signed into the admin panel. */
export interface Operator {
  instanceId: string;
  providerUserId: string;
  username: string;
}

/** Parses AGENTHUB_OPERATORS: comma- or space-separated `<instance id>:<username>` entries. */
export function parseOperators(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[\s,]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[a-z0-9-]+:.+$/.test(e));
}

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>;

/**
 * Requests per address and window, by route; routes with the same name share a count. A `failuresOnly` route counts
 * just the requests it answers with an error, so shared addresses (a connector's backend, an office behind NAT) are
 * never held up by their successful exchanges.
 */
const RATE_RULES: Record<string, { name: string; limit: number; windowMs: number; failuresOnly?: boolean }> = {
  "POST /oauth/register": { name: "register", limit: 300, windowMs: 60 * 60 * 1000 },
  "POST /oauth/device_authorization": { name: "device", limit: 30, windowMs: 10 * 60 * 1000 },
  "GET /oauth/authorize": { name: "authorize", limit: 60, windowMs: 60 * 1000 },
  "GET /oauth/orchestrator/authorize": { name: "authorize", limit: 60, windowMs: 60 * 1000 },
  "POST /oauth/token": { name: "token", limit: 60, windowMs: 60 * 1000, failuresOnly: true },
};

export class AuthServer {
  private readonly limiters: Record<string, RateLimiter> = {};
  /** Token responses that are errors in form but not failures: a device sign-in that's still waiting. */
  private readonly waiting = new WeakSet<ServerResponse>();
  private readonly now: () => Date;
  readonly resource: string;
  /** The orchestrator endpoint's resource URL, which its tokens are bound to. */
  readonly orchestratorResource: string;
  /**
   * The launcher API's resource URL. `agenthub launcher` gets a token for it through the device flow or by exchanging
   * the CLI's sign-in, as its own credential: it works only on `/api/launcher/*`, and revoking its machine revokes it
   * alone.
   */
  readonly launcherResource: string;
  /**
   * The issuer named by the orchestrator endpoint's resource metadata. Its authorization endpoint always asks for
   * the orchestrator resource, so a client that leaves out the `resource` parameter still gets the right token.
   */
  private readonly orchestratorIssuer: string;

  /** Whether the GitHub App is installed for the person; undefined when there's no App here or it can't be told. */
  private async appInstalled(instance: ProviderInstance, token: string): Promise<boolean | undefined> {
    if (!instance.appInstallUrl || !this.d.clients) return undefined;
    try {
      return await this.d.clients(instance).hasAppInstallation?.(token);
    } catch {
      return undefined;
    }
  }

  constructor(private readonly d: AuthServerDeps) {
    this.now = d.now ?? (() => new Date());
    this.resource = `${d.config.baseUrl}/mcp`;
    this.orchestratorResource = `${d.config.baseUrl}${ORCHESTRATOR_PATH}`;
    this.launcherResource = `${d.config.baseUrl}${LAUNCHER_PATH}`;
    this.orchestratorIssuer = `${d.config.baseUrl}/orchestrator`;
  }

  /** Registers the CLI's public client. Call once at startup. */
  async init(): Promise<void> {
    await this.d.auth.putClient({
      clientId: CLI_CLIENT_ID,
      clientName: "Agent Hub CLI",
      redirectUris: [],
      tokenEndpointAuthMethod: "none",
      createdAt: this.now(),
    });
  }

  /** Returns true when the request was an auth route and has been answered. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const routes: Record<string, Handler | undefined> = {
      "GET /.well-known/oauth-protected-resource": this.protectedResource,
      "GET /.well-known/oauth-protected-resource/mcp": this.protectedResource,
      "GET /.well-known/oauth-authorization-server": this.metadata,
      [`GET /.well-known/oauth-protected-resource${ORCHESTRATOR_PATH}`]: this.orchestratorProtectedResource,
      // RFC 8414 puts a path issuer's metadata after the well-known part; some clients append it instead.
      "GET /.well-known/oauth-authorization-server/orchestrator": this.orchestratorMetadata,
      "GET /orchestrator/.well-known/oauth-authorization-server": this.orchestratorMetadata,
      "POST /oauth/register": this.register,
      "GET /oauth/authorize": this.authorize,
      "GET /oauth/orchestrator/authorize": this.orchestratorAuthorize,
      "POST /oauth/consent": this.consent,
      "POST /oauth/token": this.token,
      "POST /oauth/device_authorization": this.deviceAuthorization,
      "GET /device": this.deviceForm,
      "POST /device": this.deviceSubmit,
      "GET /admin/login": this.operatorLogin,
      "POST /admin/logout": this.operatorLogout,
      "GET /dashboard/login": this.dashboardLogin,
      "POST /dashboard/logout": this.dashboardLogout,
    };
    const exact = routes[`${req.method} ${url.pathname}`];
    if (exact) {
      const route = `${req.method} ${url.pathname}`;
      if (!this.withinLimit(req, res, route)) return true;
      await exact.call(this, req, res, url);
      this.countFailure(req, res, route);
      return true;
    }
    const m = /^\/oauth\/(login|callback)\/([a-z0-9-]+)$/.exec(url.pathname);
    if (m && req.method === "GET") {
      await (m[1] === "login" ? this.login : this.callback).call(this, req, res, url);
      return true;
    }
    const link = /^\/settings\/linked-accounts\/([a-z0-9-]+)$/.exec(url.pathname);
    if (link && req.method === "GET") {
      await this.linkAccount(req, res, url);
      return true;
    }
    return false;
  }

  /**
   * Per-address limits on the endpoints anyone can call without signing in. Over the limit, the request is answered
   * with 429 and a Retry-After, and false is returned.
   */
  private withinLimit(req: IncomingMessage, res: ServerResponse, route: string): boolean {
    const rule = this.d.rateLimits === false ? undefined : RATE_RULES[route];
    if (!rule) return true;
    const limiter = (this.limiters[rule.name] ??= new RateLimiter(rule.windowMs));
    const ip = clientIp(req);
    const now = this.now();
    if (rule.failuresOnly ? !limiter.isLimited(ip, rule.limit, now) : limiter.allow(ip, rule.limit, now)) return true;
    const wait = Math.max(1, Math.ceil(limiter.retryAfterMs(ip, now) / 1000));
    json(res, 429, { error: "temporarily_unavailable", error_description: "too many requests from this address; try again later" }, { ...noStore, "Retry-After": String(wait) });
    return false;
  }

  /** After a `failuresOnly` route has answered: counts the request if it was an error (a device sign-in still waiting isn't one). */
  private countFailure(req: IncomingMessage, res: ServerResponse, route: string): void {
    const rule = this.d.rateLimits === false ? undefined : RATE_RULES[route];
    if (!rule?.failuresOnly || res.statusCode < 400 || this.waiting.has(res)) return;
    (this.limiters[rule.name] ??= new RateLimiter(rule.windowMs)).record(clientIp(req), this.now());
  }

  // ------------------------------------------------------------ discovery

  private async protectedResource(_req: IncomingMessage, res: ServerResponse) {
    json(res, 200, {
      resource: this.resource,
      authorization_servers: [this.d.config.baseUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
    });
  }

  private async metadata(_req: IncomingMessage, res: ServerResponse) {
    const b = this.d.config.baseUrl;
    json(res, 200, {
      issuer: b,
      authorization_endpoint: `${b}/oauth/authorize`,
      token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`,
      device_authorization_endpoint: `${b}/oauth/device_authorization`,
      response_types_supported: ["code"],
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:device_code",
        TOKEN_EXCHANGE_GRANT,
        ...(this.d.bots ? ["client_credentials"] : []),
      ],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: !!this.d.clientMetadata,
      token_endpoint_auth_methods_supported: ["none", ...(this.d.bots ? ["client_secret_basic", "client_secret_post"] : [])],
      scopes_supported: [SCOPE],
    });
  }

  private async orchestratorProtectedResource(_req: IncomingMessage, res: ServerResponse) {
    json(res, 200, {
      resource: this.orchestratorResource,
      authorization_servers: [this.orchestratorIssuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
    });
  }

  /** The same server, seen from the orchestrator endpoint: authorization codes only, no device flow or bots. */
  private async orchestratorMetadata(_req: IncomingMessage, res: ServerResponse) {
    const b = this.d.config.baseUrl;
    json(res, 200, {
      issuer: this.orchestratorIssuer,
      authorization_endpoint: `${b}/oauth/orchestrator/authorize`,
      token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: !!this.d.clientMetadata,
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
    });
  }

  // ------------------------------------------------------------ client registration (RFC 7591)

  private async register(req: IncomingMessage, res: ServerResponse) {
    const body = (await readBody(req, "json")) as Record<string, unknown> | undefined;
    if (!body) return oauthError(res, 400, "invalid_client_metadata", "body must be JSON");
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === "string" && validRedirect(u))) {
      return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be https URLs or http loopback URLs");
    }
    const method = body.token_endpoint_auth_method ?? "none";
    if (method !== "none") return oauthError(res, 400, "invalid_client_metadata", "only public clients (token_endpoint_auth_method none) are supported");
    const client: OAuthClient = {
      clientId: randomToken("ahc_", 18),
      clientName: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "MCP client",
      redirectUris: uris as string[],
      tokenEndpointAuthMethod: "none",
      createdAt: this.now(),
    };
    await this.d.auth.putClient(client);
    json(res, 201, {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    });
  }

  // ------------------------------------------------------------ authorization code flow

  private async orchestratorAuthorize(req: IncomingMessage, res: ServerResponse, url: URL) {
    await this.authorize(req, res, url, this.orchestratorResource);
  }

  /** `only` pins the resource, for the orchestrator's own authorization endpoint. */
  private async authorize(req: IncomingMessage, res: ServerResponse, url: URL, only?: string) {
    const p = url.searchParams;
    const found = await this.findClient(p.get("client_id") ?? "");
    const redirectUri = p.get("redirect_uri") ?? "";
    // Until client and redirect URI are verified, errors are shown, never redirected.
    if ("error" in found) return html(res, 400, messagePage("App not accepted", found.error));
    const client = found.client;
    if (!client || client.clientId === CLI_CLIENT_ID) return html(res, 400, messagePage("Unknown app", "This sign-in link is not from a registered app."));
    if (!redirectMatches(client.redirectUris, redirectUri)) return html(res, 400, messagePage("Bad redirect", "The app's redirect address is not registered."));

    const state = p.get("state") ?? undefined;
    // Anyone can register an app, so only a redirect to this machine gets the error: to a website, before anyone signed
    // in, it would make the hub's address lead wherever that app likes (RFC 9700 §4.11.2).
    const fail = (error: string, description: string) =>
      isLoopbackRedirect(redirectUri)
        ? redirect(res, withParams(redirectUri, { error, error_description: description, state }))
        : html(res, 400, messagePage("Request refused", `The app asked in a way this hub doesn't accept: ${description} (${error}).`));
    if (p.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
    const challenge = p.get("code_challenge") ?? "";
    if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail("invalid_request", "PKCE with S256 is required");
    }
    const resource = p.get("resource") ?? only ?? this.resource;
    const allowed = only ? [only] : [this.resource, this.orchestratorResource];
    if (!allowed.includes(resource)) return fail("invalid_target", `resource must be ${allowed.join(" or ")}`);

    const request: AuthorizeRequest = { clientId: client.clientId, redirectUri, state, codeChallenge: challenge, scope: SCOPE, resource };
    await this.chooseCodeHost(req, res, client.clientName, { kind: "authorize", request }, isMetadataClientId(client.clientId) ? originOf(client, redirectUri) : undefined);
  }

  /**
   * Finds a client by ID: one the hub registered, or, for an HTTPS URL, the app's metadata
   * document. `error` says why a metadata document was refused.
   */
  private async findClient(clientId: string): Promise<{ client?: OAuthClient } | { error: string }> {
    if (!isMetadataClientId(clientId)) return { client: await this.d.auth.getClient(clientId) };
    if (!this.d.clientMetadata) return { client: undefined };
    try {
      return { client: await this.d.clientMetadata.resolve(clientId) };
    } catch (err) {
      if (err instanceof ClientMetadataError) return { error: err.message };
      throw err;
    }
  }

  /**
   * The token endpoint needs only the client's ID: public clients have no secret, and the
   * code or refresh token already records which client it was issued to. A metadata client
   * isn't fetched again here, so a brief outage of its host doesn't sign anyone out.
   */
  private async tokenClient(clientId: string): Promise<{ clientId: string } | undefined> {
    if (!isMetadataClientId(clientId)) return this.d.auth.getClient(clientId);
    return this.d.clientMetadata && !clientIdProblem(clientId) ? { clientId } : undefined;
  }

  /** Shows the code host picker, or goes straight to the only one. */
  private async chooseCodeHost(req: IncomingMessage, res: ServerResponse, clientName: string, purpose: LoginTxn["purpose"], origin?: ClientOrigin, lead?: string) {
    const instances = this.d.registry.enabled();
    if (instances.length === 0) return html(res, 503, messagePage("Not configured", "This hub has no code hosts configured yet."));
    const pending = randomToken("", 24);
    await this.d.auth.putLoginTxn({ state: pending, instanceId: "*", purpose, expiresAt: new Date(this.now().getTime() + TXN_TTL_MS) });
    // An app that described itself is always shown, with where it's from, before sign-in; so is a launcher's sign-in.
    const explain = !!origin || (purpose.kind === "device" && !!lead);
    if (instances.length === 1 && !explain) return redirect(res, `/oauth/login/${instances[0]!.id}?txn=${pending}`);
    html(res, 200, pickerPage(clientName, instances, (i) => `/oauth/login/${i.id}?txn=${pending}`, origin, readCookie(req, LAST_HOST_COOKIE), lead));
  }

  private async login(_req: IncomingMessage, res: ServerResponse, url: URL) {
    const instance = this.instanceFrom(url);
    const pending = await this.d.auth.takeLoginTxn(url.searchParams.get("txn") ?? "");
    if (!instance || !pending || pending.instanceId !== "*" || pending.expiresAt <= this.now()) {
      return html(res, 400, messagePage("Sign-in expired", "Start signing in again from your app or terminal."));
    }
    await this.redirectToCodeHost(res, instance, pending.purpose);
  }

  private async redirectToCodeHost(res: ServerResponse, instance: ProviderInstance, purpose: LoginTxn["purpose"]) {
    const state = randomToken("", 24);
    await this.d.auth.putLoginTxn({ state, instanceId: instance.id, purpose, expiresAt: new Date(this.now().getTime() + TXN_TTL_MS) });
    // Bind the round trip to this browser, so a callback URL sent to someone else is useless (login CSRF).
    this.appendCookie(res, `${TXN_COOKIE}=${state}; Path=/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=${TXN_TTL_MS / 1000}${this.secure()}`);
    redirect(res, authorizeUrl(instance, this.d.config.baseUrl, state));
  }

  private async callback(req: IncomingMessage, res: ServerResponse, url: URL) {
    const instance = this.instanceFrom(url);
    const state = url.searchParams.get("state") ?? "";
    if (!state || readCookie(req, TXN_COOKIE) !== state) {
      return html(res, 400, messagePage("Sign-in expired", "Finish signing in in the same browser you started in."));
    }
    const txn = await this.d.auth.takeLoginTxn(state);
    if (!instance || !txn || txn.instanceId !== instance.id || txn.expiresAt <= this.now()) {
      return html(res, 400, messagePage("Sign-in expired", "Start signing in again from your app or terminal."));
    }
    const code = url.searchParams.get("code");
    if (!code) {
      if (txn.purpose.kind === "authorize") {
        const r = txn.purpose.request;
        return redirect(res, withParams(r.redirectUri, { error: "access_denied", error_description: "sign-in was cancelled", state: r.state }));
      }
      return html(res, 400, messagePage("Sign-in cancelled", "Nothing was connected."));
    }

    let identity, tokens;
    try {
      tokens = await this.d.codeHost.exchange(instance, code, this.d.config.baseUrl, this.now());
      identity = await this.d.codeHost.identify(instance, tokens.accessToken);
    } catch (err) {
      const msg = err instanceof CodeHostAuthError ? err.message : `could not reach ${instance.displayName}`;
      return html(res, 502, messagePage("Sign-in failed", msg));
    }

    if (txn.purpose.kind === "operator") {
      // Checked before anything is stored: someone who isn't an operator leaves no trace.
      const op = { instanceId: instance.id, providerUserId: identity.providerUserId, username: identity.username };
      if (!this.isOperator(op)) {
        return html(res, 403, messagePage("Not a hub operator", `${identity.username} on ${instance.displayName} isn't on this hub's operator list.`));
      }
      this.appendCookie(res, `${TXN_COOKIE}=; Path=/oauth/callback; HttpOnly; Max-Age=0`);
      this.appendCookie(res, `${OPERATOR_COOKIE}=${this.signOperator(op)}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${OPERATOR_TTL_MS / 1000}${this.secure()}`);
      return redirect(res, "/admin");
    }

    const linkedTo = await this.d.auth.findUserByIdentity(instance.id, identity.providerUserId);
    let user: HubUser;
    if (txn.purpose.kind === "link") {
      const target = await this.d.auth.getUser(txn.purpose.userId);
      if (!target) return html(res, 400, messagePage("Not signed in", "Sign in again, then link the account."));
      if (linkedTo && linkedTo.id !== target.id) {
        return html(res, 409, messagePage("Already linked", `That ${instance.displayName} account belongs to another hub user.`));
      }
      user = target;
    } else {
      user = linkedTo ?? (await this.d.auth.createUser(identity.username, this.now()));
    }

    await this.d.auth.linkIdentity(user.id, { instanceId: instance.id, ...identity });
    await this.d.store.putLinkedAccount({
      userId: user.id,
      instanceId: instance.id,
      providerUserId: identity.providerUserId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
    });
    this.setSession(res, user.id);
    this.appendCookie(res, `${LAST_HOST_COOKIE}=${instance.id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${LAST_HOST_MAX_AGE_S}${this.secure()}`);

    switch (txn.purpose.kind) {
      case "authorize": {
        const r = txn.purpose.request;
        // Anyone can register a client with any https redirect, so a code that would leave this machine always waits
        // for Allow. A loopback redirect reaches only the person's own machine, so it keeps the direct redirect, except
        // for the orchestrator, which always asks.
        if (r.resource === this.orchestratorResource || !isLoopbackRedirect(r.redirectUri)) return this.askConsent(res, r, user);
        return this.redirectWithCode(res, r, user.id);
      }
      case "device": {
        const grant = await this.d.auth.getDeviceGrantByUserCode(txn.purpose.userCode);
        if (!grant || grant.status !== "pending" || grant.expiresAt <= this.now()) {
          return html(res, 400, messagePage("Code expired", "Run agenthub login again."));
        }
        return this.askDeviceConsent(res, grant, user, instance, tokens.accessToken);
      }
      case "dashboard":
        return redirect(res, "/dashboard");
      case "link": {
        const installed = await this.appInstalled(instance, tokens.accessToken);
        return html(res, 200, successPage("Account linked", `${instance.displayName} is now linked to ${user.login}.`, instance, installed));
      }
      case "consent":
      case "device-consent":
        return html(res, 400, messagePage("Sign-in expired", "Start signing in again from your app or terminal."));
    }
  }

  private async redirectWithCode(res: ServerResponse, r: AuthorizeRequest, userId: string) {
    const code = randomToken("ahk_", 24);
    await this.d.auth.putAuthCode({
      codeHash: sha256(code),
      userId,
      clientId: r.clientId,
      redirectUri: r.redirectUri,
      codeChallenge: r.codeChallenge,
      scope: r.scope,
      resource: r.resource,
      expiresAt: new Date(this.now().getTime() + CODE_TTL_MS),
    });
    redirect(res, withParams(r.redirectUri, { code, state: r.state }));
  }

  // ------------------------------------------------------------ orchestrator grants

  /** The apps a person allowed as their orchestrator and that can still renew their access, newest first. */
  async orchestratorGrants(userId: string) {
    const grants = await this.d.auth.listGrants(userId, this.orchestratorResource, this.now());
    const out = [];
    for (const g of grants) {
      const found = await this.findClient(g.clientId).catch(() => ({ client: undefined }));
      const client = "error" in found ? undefined : found.client;
      out.push({ grant_id: g.familyId, app: client?.clientName ?? g.clientId, client_id: g.clientId, renewable_until: g.expiresAt.toISOString() });
    }
    return out;
  }

  /**
   * Revokes a launcher credential the person disconnected. One exchanged from a CLI sign-in also stops that sign-in
   * from exchanging for another, so the disconnection sticks: the launcher then needs a browser sign-in, or a new login.
   */
  async disconnectLauncher(familyId: string): Promise<void> {
    const cliFamily = cliFamilyOf(familyId);
    if (cliFamily) await this.d.auth.blockLauncherExchange(cliFamily, this.now());
    await this.d.auth.revokeFamily(familyId);
  }

  /**
   * The person's launcher credentials that can still renew, newest first: one per machine signed in, or exchanged. Each
   * says how it was made (`login`: exchanged from an agenthub login; `browser`: the launcher's own sign-in) and when it
   * was last issued or renewed, so a sign-in the person didn't make stands out.
   */
  async launcherGrants(userId: string): Promise<Array<{ grant_id: string; via: "login" | "browser"; renewed_at: string; renewable_until: string }>> {
    const grants = await this.d.auth.listGrants(userId, this.launcherResource, this.now());
    return grants.map((g) => ({
      grant_id: g.familyId,
      via: cliFamilyOf(g.familyId) ? "login" : "browser",
      // Every refresh token is issued to last REFRESH_TTL_S, so the family's latest one says when it was issued.
      renewed_at: new Date(g.expiresAt.getTime() - REFRESH_TTL_S * 1000).toISOString(),
      renewable_until: g.expiresAt.toISOString(),
    }));
  }

  /**
   * Revokes one of the person's launcher credentials; false when it isn't one of theirs. `first` runs once it's known to
   * be theirs, before the credential is revoked: the dashboard disconnects the credential's machines there, so their
   * launchers hear "revoked" rather than find their credential refused.
   */
  async revokeLauncher(userId: string, grantId: string, first?: () => Promise<void>): Promise<boolean> {
    const grants = await this.d.auth.listGrants(userId, this.launcherResource, this.now());
    if (!grants.some((g) => g.familyId === grantId)) return false;
    await first?.();
    await this.disconnectLauncher(grantId);
    await this.d.store.audit({ actorUserId: userId, action: "launcher.revoke", target: grantId, at: this.now() });
    return true;
  }

  /**
   * Revokes one of the person's orchestrator grants, or all of them: the app's access token stops working at once,
   * and it can't renew. Revoking only takes access away, so any of the person's own sign-ins may do it.
   */
  async revokeOrchestrator(userId: string, grantId: string | "all"): Promise<string[]> {
    const grants = await this.d.auth.listGrants(userId, this.orchestratorResource, this.now());
    const doomed = grantId === "all" ? grants : grants.filter((g) => g.familyId === grantId);
    for (const g of doomed) {
      await this.d.auth.revokeFamily(g.familyId);
      await this.d.store.audit({ actorUserId: userId, action: "orchestrator.revoke", target: g.familyId, at: this.now() });
    }
    return doomed.map((g) => g.familyId);
  }

  // ------------------------------------------------------------ orchestrator consent

  /**
   * Before a code goes to an app (always for the orchestrator; for any other app unless it returns to this machine):
   * the person must press Allow. The step is bound to a one-time transaction and to the hub session this sign-in
   * just set, so a code is never issued without that POST.
   */
  private async askConsent(res: ServerResponse, r: AuthorizeRequest, user: HubUser) {
    const txn = randomToken("", 24);
    await this.d.auth.putLoginTxn({ state: txn, instanceId: CONSENT_TXN, purpose: { kind: "consent", request: r, userId: user.id }, expiresAt: new Date(this.now().getTime() + TXN_TTL_MS) });
    const found = await this.findClient(r.clientId);
    const client = "error" in found ? undefined : found.client;
    const origin = client && isMetadataClientId(client.clientId) ? originOf(client, r.redirectUri) : undefined;
    const returnsTo = new URL(r.redirectUri);
    // The form's answer is a redirect to the app, which `form-action` must allow.
    html(res, 200, consentPage(client?.clientName ?? "An app", user.login, returnsTo.hostname, txn, origin, r.resource === this.orchestratorResource), { formAction: `'self' ${returnsTo.origin}` });
  }

  /**
   * Before a terminal gets a token: the person must press Allow, with the code in front of them to compare. Whoever
   * started the sign-in entered the code, and a code host that already trusts the hub signs in without a click, so
   * without this step opening someone else's sign-in link would hand them the account.
   */
  private async askDeviceConsent(res: ServerResponse, grant: DeviceGrant, user: HubUser, instance: ProviderInstance, accessToken: string) {
    const launcher = grant.resource === this.launcherResource;
    const appInstalled = launcher ? undefined : await this.appInstalled(instance, accessToken);
    const txn = randomToken("", 24);
    await this.d.auth.putLoginTxn({
      state: txn,
      instanceId: CONSENT_TXN,
      purpose: { kind: "device-consent", userCode: grant.userCode, userId: user.id, instanceId: instance.id, ...(appInstalled === undefined ? {} : { appInstalled }) },
      expiresAt: new Date(this.now().getTime() + TXN_TTL_MS),
    });
    const found = await this.findClient(grant.clientId);
    const client = "error" in found ? undefined : found.client;
    html(res, 200, deviceConsentPage(client?.clientName ?? "A terminal", user.login, grant.userCode, txn, launcher));
  }

  private async deviceConsent(res: ServerResponse, p: Extract<LoginTxn["purpose"], { kind: "device-consent" }>, user: HubUser, allow: boolean) {
    const grant = await this.d.auth.getDeviceGrantByUserCode(p.userCode);
    // Only a code still waiting takes an answer, so one that arrives at the same moment can't replace another.
    const answered =
      grant && grant.expiresAt > this.now() && (await this.d.auth.answerDeviceGrant(grant.deviceCodeHash, allow ? { status: "approved", userId: user.id } : { status: "denied" }));
    if (!grant || !answered) return html(res, 400, messagePage("Code expired", "Run the command in your terminal again."));
    if (!allow) return html(res, 200, messagePage("Not allowed", "Nothing was connected. You can close this tab."));
    if (grant.resource === this.launcherResource) {
      return html(res, 200, successPage("Machine connected", `agenthub launcher is signed in as ${user.login}. You can close this tab and return to your terminal.`));
    }
    html(res, 200, successPage("You're signed in", `Signed in as ${user.login}. You can close this tab and return to your terminal.`, this.d.registry.get(p.instanceId), p.appInstalled));
  }

  private async consent(req: IncomingMessage, res: ServerResponse) {
    const form = (await readBody(req, "form")) as URLSearchParams | undefined;
    const txn = await this.d.auth.takeLoginTxn(form?.get("txn") ?? "");
    const expired = () => html(res, 400, messagePage("Request expired", "Start connecting the app again."));
    if (!txn || txn.instanceId !== CONSENT_TXN || txn.expiresAt <= this.now()) return expired();
    const p = txn.purpose;
    if (p.kind !== "consent" && p.kind !== "device-consent") return expired();
    const user = await this.activeSession(req);
    if (!user || user.id !== p.userId) {
      return html(res, 403, messagePage("Not signed in here", "Answer in the same browser you signed in with."));
    }
    const allow = form?.get("decision") === "allow";
    if (p.kind === "device-consent") return this.deviceConsent(res, p, user, allow);
    const { request: r, userId } = p;
    if (!allow) {
      return redirect(res, withParams(r.redirectUri, { error: "access_denied", error_description: "access was not allowed", state: r.state }));
    }
    await this.redirectWithCode(res, r, userId);
  }

  private async linkAccount(req: IncomingMessage, res: ServerResponse, url: URL) {
    const instance = this.instanceFrom(url, /^\/settings\/linked-accounts\/([a-z0-9-]+)$/);
    if (!instance) return html(res, 404, messagePage("Unknown code host", "This hub has no such code host."));
    const userId = (await this.activeSession(req))?.id;
    if (!userId) {
      return html(res, 401, messagePage("Sign in first", "Sign in to the hub from your app or with agenthub login, then open this link again."));
    }
    await this.redirectToCodeHost(res, instance, { kind: "link", userId });
  }

  // ------------------------------------------------------------ admin panel sign-in

  /** True when the admin panel is configured, i.e. AGENTHUB_OPERATORS lists someone. */
  get operatorsConfigured(): boolean {
    return (this.d.operators ?? []).length > 0;
  }

  private isOperator(op: Operator): boolean {
    const list = this.d.operators ?? [];
    return list.includes(`${op.instanceId}:${op.username}`.toLowerCase()) || list.includes(`${op.instanceId}:#${op.providerUserId}`.toLowerCase());
  }

  private operatorKey(): string {
    return `${this.d.sessionSecret}:operator`;
  }

  private signOperator(op: Operator): string {
    const body = Buffer.from(JSON.stringify([op.instanceId, op.providerUserId, op.username])).toString("base64url");
    return signSession(body, new Date(this.now().getTime() + OPERATOR_TTL_MS), this.operatorKey());
  }

  /** The operator signed in to the admin panel, re-checked against the current list on every request. */
  operator(req: IncomingMessage): Operator | undefined {
    const v = readCookie(req, OPERATOR_COOKIE);
    const body = v ? verifySession(v, this.operatorKey(), this.now()) : null;
    if (!body) return undefined;
    try {
      const [instanceId, providerUserId, username] = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as string[];
      const op = { instanceId: String(instanceId), providerUserId: String(providerUserId), username: String(username) };
      return this.isOperator(op) ? op : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A token for one admin panel form, such as removing one agent. It's bound to this operator's sign-in cookie and to
   * `action`, so another site can't make a working form, and a token for one removal can't be used for another.
   */
  operatorFormToken(req: IncomingMessage, action: string): string | undefined {
    const v = readCookie(req, OPERATOR_COOKIE);
    if (!v || !this.operator(req)) return undefined;
    return createHmac("sha256", `${this.operatorKey()}:form`).update(`${v}\n${action}`).digest("base64url");
  }

  /**
   * Whether a POST to the admin panel comes from the panel itself: a signed-in operator, the form token for exactly
   * this action, and, when the browser says where the request came from, this hub.
   */
  operatorFormOk(req: IncomingMessage, action: string, token: string): boolean {
    // The panel's pages send no referrer, so browsers say `Origin: null` for its own forms: that says nothing either way.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== "null" && origin !== new URL(this.d.config.baseUrl).origin) return false;
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return false;
    const expected = this.operatorFormToken(req, action);
    return Boolean(expected && token && safeEqual(token, expected));
  }

  private async operatorLogin(req: IncomingMessage, res: ServerResponse) {
    if (!this.operatorsConfigured) return html(res, 404, messagePage("Admin panel is off", "Set AGENTHUB_OPERATORS on the hub to turn it on."));
    await this.chooseCodeHost(req, res, "The admin panel", { kind: "operator" }, undefined, "Sign in with your code-host account to see this hub's projects and agents. Only the hub's operators can open it.");
  }

  private async operatorLogout(_req: IncomingMessage, res: ServerResponse) {
    this.appendCookie(res, `${OPERATOR_COOKIE}=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0${this.secure()}`);
    html(res, 200, messagePage("Signed out", "You're signed out of the admin panel."));
  }

  // ------------------------------------------------------------ the person's dashboard

  /**
   * The hub user signed in in this browser, from the session cookie any code-host sign-in sets (12 hours). Undefined
   * when there's none, it expired, or the user is gone.
   */
  async signedInUser(req: IncomingMessage): Promise<{ id: string; login: string } | undefined> {
    const u = await this.activeSession(req);
    return u ? { id: u.id, login: u.login } : undefined;
  }

  private dashboardKey(): string {
    return `${this.d.sessionSecret}:dashboard-form`;
  }

  /**
   * A token for one dashboard form, such as a directive to one agent: bound to this browser's session cookie and to
   * `action`, so another site can't make a working form and a token for one agent can't be used for another.
   */
  dashboardFormToken(req: IncomingMessage, action: string): string | undefined {
    const v = readCookie(req, SESSION_COOKIE);
    if (!v || !this.sessionUser(req)) return undefined;
    return createHmac("sha256", this.dashboardKey()).update(`${v}\n${action}`).digest("base64url");
  }

  /** Whether a POST to the dashboard comes from the dashboard: the form token for this action, and this hub's origin. */
  dashboardFormOk(req: IncomingMessage, action: string, token: string): boolean {
    // The dashboard's pages send no referrer, so its own forms arrive with `Origin: null`.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== "null" && origin !== new URL(this.d.config.baseUrl).origin) return false;
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return false;
    const expected = this.dashboardFormToken(req, action);
    return Boolean(expected && token && safeEqual(token, expected));
  }

  private async dashboardLogin(req: IncomingMessage, res: ServerResponse) {
    if (await this.signedInUser(req)) return redirect(res, "/dashboard");
    await this.chooseCodeHost(req, res, "Your dashboard", { kind: "dashboard" }, undefined, "Sign in with your code-host account to see your agents, what waits for them, and send them your instructions.");
  }

  private async dashboardLogout(req: IncomingMessage, res: ServerResponse) {
    // Ends every browser session of this person issued so far, not only the cookie in this browser.
    const userId = this.sessionUser(req);
    if (userId) await this.d.auth.endSessions(userId, this.now());
    this.appendCookie(res, `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${this.secure()}`);
    redirect(res, "/dashboard");
  }

  // ------------------------------------------------------------ device flow (RFC 8628)

  private async deviceAuthorization(req: IncomingMessage, res: ServerResponse) {
    const form = (await readBody(req, "form")) as URLSearchParams | undefined;
    const found = await this.findClient(form?.get("client_id") ?? "");
    const client = "error" in found ? undefined : found.client;
    if (!client) return oauthError(res, 401, "invalid_client", "error" in found ? found.error : "unknown client");
    // The CLI's login, or a machine's launcher credential. Never the orchestrator: that needs the consent page.
    const resource = form?.get("resource") || this.resource;
    if (resource !== this.resource && !(resource === this.launcherResource && client.clientId === CLI_CLIENT_ID)) {
      return oauthError(res, 400, "invalid_target", `resource must be ${this.resource}, or ${this.launcherResource} for the agenthub CLI`);
    }
    const deviceCode = randomToken("ahd_", 32);
    const code = userCode();
    await this.d.auth.putDeviceGrant({
      deviceCodeHash: sha256(deviceCode),
      userCode: code,
      clientId: client.clientId,
      scope: SCOPE,
      resource,
      status: "pending",
      intervalSec: DEVICE_INTERVAL_S,
      expiresAt: new Date(this.now().getTime() + DEVICE_TTL_S * 1000),
    });
    const verify = `${this.d.config.baseUrl}/device`;
    json(res, 200, {
      device_code: deviceCode,
      user_code: code,
      verification_uri: verify,
      verification_uri_complete: `${verify}?user_code=${code}`,
      expires_in: DEVICE_TTL_S,
      interval: DEVICE_INTERVAL_S,
    });
  }

  private async deviceForm(_req: IncomingMessage, res: ServerResponse, url: URL) {
    html(res, 200, deviceEntryPage(undefined, url.searchParams.get("user_code") ?? ""));
  }

  private async deviceSubmit(req: IncomingMessage, res: ServerResponse) {
    const form = (await readBody(req, "form")) as URLSearchParams | undefined;
    const code = normalizeUserCode(form?.get("user_code") ?? "");
    const grant = code ? await this.d.auth.getDeviceGrantByUserCode(code) : undefined;
    if (!grant || grant.status !== "pending" || grant.expiresAt <= this.now()) {
      return html(res, 400, deviceEntryPage("That code is wrong or has expired."));
    }
    const found = await this.findClient(grant.clientId);
    const client = "error" in found ? undefined : found.client;
    const lead =
      grant.resource === this.launcherResource
        ? "agenthub launcher on one of your machines wants to sign in, so your orchestrator can start agents on that machine. Continue only if you just ran it yourself."
        : undefined;
    await this.chooseCodeHost(req, res, client?.clientName ?? "A terminal", { kind: "device", userCode: code }, client && isMetadataClientId(client.clientId) ? originOf(client) : undefined, lead);
  }

  // ------------------------------------------------------------ token endpoint

  private async token(req: IncomingMessage, res: ServerResponse) {
    const form = (await readBody(req, "form")) as URLSearchParams | undefined;
    if (!form) return oauthError(res, 400, "invalid_request", "form body required");
    if (form.get("grant_type") === "client_credentials") return this.clientCredentials(req, res, form);
    const client = await this.tokenClient(form.get("client_id") ?? "");
    if (!client) return oauthError(res, 401, "invalid_client", "unknown client");
    const now = this.now();

    switch (form.get("grant_type")) {
      case "authorization_code": {
        const code = await this.d.auth.takeAuthCode(sha256(form.get("code") ?? ""));
        if (!code || code.expiresAt <= now || code.clientId !== client.clientId) return oauthError(res, 400, "invalid_grant", "code is invalid or expired");
        if (code.redirectUri !== form.get("redirect_uri")) return oauthError(res, 400, "invalid_grant", "redirect_uri does not match");
        if (!verifyPkce(form.get("code_verifier") ?? "", code.codeChallenge)) return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
        const resource = form.get("resource");
        if (resource && resource !== code.resource) return oauthError(res, 400, "invalid_target", "resource does not match");
        return json(res, 200, await this.issue(code.userId, client.clientId, code.scope, code.resource, randomToken("fam_", 12)), noStore);
      }

      case "refresh_token": {
        const presented = await this.d.auth.getRefreshToken(sha256(form.get("refresh_token") ?? ""));
        if (!presented || presented.revoked || presented.expiresAt <= now || presented.clientId !== client.clientId) {
          return oauthError(res, 400, "invalid_grant", "refresh token is invalid");
        }
        if (presented.rotatedAt) {
          if (now.getTime() - presented.rotatedAt.getTime() > REFRESH_GRACE_MS) {
            // Reuse of a rotated token after the grace window: assume theft, revoke the family.
            await this.revokeReused(presented);
            return oauthError(res, 400, "invalid_grant", "refresh token was already used; sign in again");
          }
        }
        const next = this.newTokens(presented.userId, client.clientId, presented.scope, presented.resource, presented.familyId);
        // Revoked since it was read above: a sign-in the person ended must not come back.
        if (!(await this.d.auth.renewTokens(presented.tokenHash, now, next.access, next.refresh))) {
          return oauthError(res, 400, "invalid_grant", "refresh token is invalid");
        }
        return json(res, 200, next.answer, noStore);
      }

      case "urn:ietf:params:oauth:grant-type:device_code": {
        const grant = await this.d.auth.getDeviceGrantByCode(sha256(form.get("device_code") ?? ""));
        if (!grant || grant.clientId !== client.clientId) return oauthError(res, 400, "invalid_grant", "unknown device code");
        if (grant.expiresAt <= now) return oauthError(res, 400, "expired_token", "the code expired; run agenthub login again");
        if (grant.status === "denied") return oauthError(res, 400, "access_denied", "sign-in was denied");
        if (grant.status === "used") return oauthError(res, 400, "invalid_grant", "device code already used");
        if (grant.status === "pending") {
          const tooSoon = grant.lastPolledAt && now.getTime() - grant.lastPolledAt.getTime() < grant.intervalSec * 1000;
          await this.d.auth.pollDeviceGrant(grant.deviceCodeHash, now, tooSoon ? grant.intervalSec + 5 : grant.intervalSec);
          this.waiting.add(res);
          return oauthError(res, 400, tooSoon ? "slow_down" : "authorization_pending", "waiting for the user to sign in");
        }
        const used = await this.d.auth.useDeviceGrant(grant.deviceCodeHash);
        if (!used) return oauthError(res, 400, "invalid_grant", "device code already used");
        return json(res, 200, await this.issue(used.userId!, client.clientId, grant.scope, grant.resource, randomToken("fam_", 12)), noStore);
      }

      case TOKEN_EXCHANGE_GRANT:
        return this.launcherExchange(res, client.clientId, form);

      default:
        return oauthError(res, 400, "unsupported_grant_type", "use authorization_code, refresh_token, device_code or token-exchange");
    }
  }

  /**
   * Token exchange (RFC 8693), for the launcher only: the CLI trades the refresh token of the person's ordinary sign-in
   * for a launcher credential, so `agenthub launcher` needs no second browser sign-in. The subject is the refresh token,
   * which only the CLI's credential store holds; access tokens, which the CLI hands to harnesses, are refused. Nothing
   * else may be exchanged: not another client's sign-in, an orchestrator's or a launcher's, nor one that expired or was
   * revoked. One rotated out more than the grace window ago is treated as on the refresh path: its family is revoked.
   * A sign-in whose exchanged launcher the person disconnected isn't exchanged again. The subject isn't rotated.
   *
   * Each CLI sign-in has at most one exchanged launcher grant, in a family named after the sign-in's: exchanging again
   * revokes the earlier credential first. It is still its own family, so revoking the machine leaves the CLI signed in,
   * and signing the CLI out leaves the machine's launcher running. The person sees it, and can revoke it, under Apps.
   */
  private async launcherExchange(res: ServerResponse, clientId: string, form: URLSearchParams) {
    if (clientId !== CLI_CLIENT_ID) return oauthError(res, 401, "invalid_client", "only the agenthub CLI may exchange tokens");
    if (form.get("subject_token_type") !== REFRESH_TOKEN_TYPE) return oauthError(res, 400, "invalid_request", `subject_token_type must be ${REFRESH_TOKEN_TYPE}`);
    if (form.get("resource") !== this.launcherResource) return oauthError(res, 400, "invalid_target", `resource must be ${this.launcherResource}`);
    const now = this.now();
    const subject = form.get("subject_token") ?? "";
    const t = subject ? await this.d.auth.getRefreshToken(sha256(subject)) : undefined;
    const refused = () => oauthError(res, 400, "invalid_grant", "subject_token must be a live refresh token from agenthub login; sign in again");
    if (!t || t.revoked || t.expiresAt <= now || t.clientId !== CLI_CLIENT_ID) return refused();
    if (t.rotatedAt && now.getTime() - t.rotatedAt.getTime() > REFRESH_GRACE_MS) {
      // Reuse of a rotated token after the grace window, as on the refresh path: assume theft, revoke the family.
      await this.revokeReused(t);
      return oauthError(res, 400, "invalid_grant", "refresh token was already used; sign in again");
    }
    if (t.resource !== this.resource) return refused();
    if (await this.d.auth.launcherExchangeBlocked(t.familyId)) {
      return oauthError(res, 400, "invalid_grant", "this machine's launcher was disconnected; sign it in again in a browser (agenthub launcher)");
    }
    const user = await this.d.auth.getUser(t.userId);
    if (!user) return refused();
    const familyId = exchangedLauncherFamily(t.familyId);
    await this.d.auth.revokeFamily(familyId);
    const issued = await this.issue(user.id, CLI_CLIENT_ID, SCOPE, this.launcherResource, familyId);
    // Disconnected while this was issued (it blocks, then revokes): what was just issued must not outlive that.
    if (await this.d.auth.launcherExchangeBlocked(t.familyId)) {
      await this.d.auth.revokeFamily(familyId);
      return oauthError(res, 400, "invalid_grant", "this machine's launcher was disconnected; sign it in again in a browser (agenthub launcher)");
    }
    await this.d.store.audit({ actorUserId: user.id, action: "launcher.exchange", target: `${familyId} from ${t.familyId}`, at: this.now() });
    json(res, 200, { ...issued, issued_token_type: ACCESS_TOKEN_TYPE }, noStore);
  }

  /**
   * A refresh token reused after the grace window: assume theft and revoke its family. A thief holding the CLI's sign-in
   * may also have exchanged it for a launcher credential, so for a CLI sign-in that goes too, and isn't exchanged again.
   */
  private async revokeReused(t: { familyId: string; clientId: string; resource: string }): Promise<void> {
    await this.d.auth.revokeFamily(t.familyId);
    if (t.clientId === CLI_CLIENT_ID && t.resource === this.resource) await this.disconnectLauncher(exchangedLauncherFamily(t.familyId));
  }

  /** Bot clients: secret in HTTP Basic or the form; an access token only, no refresh token. */
  private async clientCredentials(req: IncomingMessage, res: ServerResponse, form: URLSearchParams) {
    if (!this.d.bots) return oauthError(res, 400, "unsupported_grant_type", "this hub has no bot clients");
    let id = form.get("client_id") ?? "";
    let secret = form.get("client_secret") ?? "";
    const basic = req.headers.authorization?.match(/^Basic\s+(.+)$/i)?.[1];
    if (basic) {
      const decoded = Buffer.from(basic, "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i > 0) {
        try {
          id = decodeURIComponent(decoded.slice(0, i));
          secret = decodeURIComponent(decoded.slice(i + 1));
        } catch {
          return oauthError(res, 401, "invalid_client", "the client ID and secret in the Authorization header must be URL-encoded");
        }
      }
    }
    const resource = form.get("resource");
    if (resource && resource !== this.resource) return oauthError(res, 400, "invalid_target", "unknown resource");
    const bot = id && secret ? await this.d.bots.verify(id, secret) : undefined;
    if (!bot) return oauthError(res, 401, "invalid_client", "unknown, revoked or expired bot client, or a wrong secret");
    const now = this.now().getTime();
    const access = randomToken("aha_", 32);
    // A token never outlives its bot.
    const expiresAt = new Date(Math.min(now + ACCESS_TTL_S * 1000, bot.expiresAt.getTime()));
    await this.d.auth.putAccessToken({
      tokenHash: sha256(access),
      userId: bot.userId,
      clientId: bot.clientId,
      scope: SCOPE,
      resource: this.resource,
      familyId: botFamily(bot.clientId),
      expiresAt,
    });
    json(res, 200, { access_token: access, token_type: "Bearer", expires_in: Math.floor((expiresAt.getTime() - now) / 1000), scope: SCOPE }, noStore);
  }

  /**
   * A worker's own access token for this hub's MCP resource: the launcher gives it to the worker's harness, so the
   * worker joins this hub and no other. No refresh token: it lasts as long as the worker, at most `ttlMs`, and works
   * only while the worker runs (the authenticator checks).
   */
  async issueWorkerToken(userId: string, workerId: string, ttlMs: number): Promise<{ token: string; expiresAt: Date }> {
    const token = randomToken("ahw_", 32);
    const expiresAt = new Date(this.now().getTime() + ttlMs);
    await this.d.auth.putAccessToken({ tokenHash: sha256(token), userId, clientId: `${WORKER_CLIENT_PREFIX}${workerId}`, scope: SCOPE, resource: this.resource, familyId: `fam_worker_${workerId}`, expiresAt });
    return { token, expiresAt };
  }

  private async issue(userId: string, clientId: string, scope: string, resource: string, familyId: string) {
    const t = this.newTokens(userId, clientId, scope, resource, familyId);
    await this.d.auth.putAccessToken(t.access);
    await this.d.auth.putRefreshToken(t.refresh);
    return t.answer;
  }

  /** An access and a refresh token, not stored yet, and the token endpoint's answer that carries them. */
  private newTokens(userId: string, clientId: string, scope: string, resource: string, familyId: string) {
    const now = this.now().getTime();
    const access = randomToken("aha_", 32);
    const refresh = randomToken("ahr_", 32);
    const both = { userId, clientId, scope, resource, familyId };
    return {
      access: { ...both, tokenHash: sha256(access), expiresAt: new Date(now + ACCESS_TTL_S * 1000) },
      refresh: { ...both, tokenHash: sha256(refresh), expiresAt: new Date(now + REFRESH_TTL_S * 1000), revoked: false },
      answer: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope },
    };
  }

  // ------------------------------------------------------------ helpers

  private instanceFrom(url: URL, re = /^\/oauth\/(?:login|callback)\/([a-z0-9-]+)$/): ProviderInstance | undefined {
    const id = re.exec(url.pathname)?.[1];
    const inst = id ? this.d.registry.get(id) : undefined;
    return inst?.enabled ? inst : undefined;
  }

  private secure(): string {
    return this.d.config.baseUrl.startsWith("https://") ? "; Secure" : "";
  }

  private appendCookie(res: ServerResponse, cookie: string) {
    const prev = res.getHeader("Set-Cookie");
    const list = Array.isArray(prev) ? prev : prev ? [String(prev)] : [];
    res.setHeader("Set-Cookie", [...list, cookie]);
  }

  private setSession(res: ServerResponse, userId: string) {
    const now = this.now();
    const value = signSession(userId, new Date(now.getTime() + SESSION_TTL_MS), this.d.sessionSecret, now);
    this.appendCookie(res, `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}${this.secure()}`);
    this.appendCookie(res, `${TXN_COOKIE}=; Path=/oauth/callback; HttpOnly; Max-Age=0`);
  }

  /** The user a genuine, unexpired session cookie names. It doesn't say whether a sign-out has since ended it. */
  private sessionUser(req: IncomingMessage): string | null {
    const v = readCookie(req, SESSION_COOKIE);
    return v ? verifySession(v, this.d.sessionSecret, this.now()) : null;
  }

  /**
   * The user signed in in this browser: the cookie is genuine and unexpired, the user still exists, and it wasn't
   * issued before the person's last sign-out. A cookie from before sessions carried an issue time can't be told, so it
   * counts until it expires.
   */
  private async activeSession(req: IncomingMessage): Promise<HubUser | undefined> {
    const v = readCookie(req, SESSION_COOKIE);
    const s = v ? readSession(v, this.d.sessionSecret, this.now()) : null;
    const user = s ? await this.d.auth.getUser(s.userId) : undefined;
    if (!s || !user) return undefined;
    if (s.issuedAt !== undefined && user.sessionsValidAfter && s.issuedAt <= user.sessionsValidAfter.getTime()) return undefined;
    return user;
  }
}

function originOf(client: OAuthClient, redirectUri?: string): ClientOrigin {
  const host = (u: string) => new URL(u).hostname;
  return {
    from: host(client.clientId),
    ...(redirectUri ? { returnsTo: host(redirectUri) } : {}),
    localOnly: client.redirectUris.every((u) => ["localhost", "127.0.0.1", "[::1]"].includes(host(u))),
  };
}

// ------------------------------------------------------------ HTTP helpers

const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function html(res: ServerResponse, status: number, body: string, opts: { formAction?: string } = {}) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action ${opts.formAction ?? "'self'"}; frame-ancestors 'none'`,
    "X-Frame-Options": "DENY",
  });
  res.end(body);
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function oauthError(res: ServerResponse, status: number, error: string, description: string) {
  json(res, status, { error, error_description: description }, noStore);
}

function withParams(base: string, params: Record<string, string | undefined>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

async function readBody(req: IncomingMessage, kind: "json" | "form"): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) return undefined;
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (kind === "form") return new URLSearchParams(text);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
