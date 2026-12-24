/**
 * State for the hub's OAuth 2.1 authorization server. Secrets (tokens, codes) are stored
 * only as SHA-256 hashes; the plaintext exists once, in the response that issues it.
 */

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  /** v1 registers public clients only (PKCE, no secret), as MCP harnesses are. */
  tokenEndpointAuthMethod: "none";
  createdAt: Date;
}

/** An /oauth/authorize request waiting for the user to sign in through a code host. */
export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  state?: string | undefined;
  codeChallenge: string;
  scope: string;
  resource: string;
}

/** A sign-in round trip to a code host, keyed by the `state` we send it. */
export interface LoginTxn {
  state: string;
  instanceId: string;
  purpose:
    | { kind: "authorize"; request: AuthorizeRequest }
    | { kind: "device"; userCode: string }
    | { kind: "link"; userId: string }
    /** The hub operator signing in to the admin panel. Creates no hub user. */
    | { kind: "operator" }
    /** A person signing in to their dashboard in the browser: a hub user, with a session cookie and no token. */
    | { kind: "dashboard" }
    /**
     * Signed in, waiting for the person to allow an orchestrator on the consent page. Its `instanceId` is
     * `CONSENT_TXN`, which no code host can have, so it can't be used as a sign-in round trip.
     */
    | { kind: "consent"; request: AuthorizeRequest; userId: string }
    /** The same, for a terminal's device sign-in: the terminal gets nothing until the person presses Allow. */
    | { kind: "device-consent"; userCode: string; userId: string; instanceId: string; appInstalled?: boolean };
  expiresAt: Date;
}

export interface AuthCode {
  codeHash: string;
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  expiresAt: Date;
}

export interface AccessToken {
  tokenHash: string;
  userId: string;
  clientId: string;
  scope: string;
  /** Audience: the hub's MCP resource URL. */
  resource: string;
  familyId: string;
  expiresAt: Date;
}

export interface RefreshToken {
  tokenHash: string;
  userId: string;
  clientId: string;
  scope: string;
  resource: string;
  familyId: string;
  expiresAt: Date;
  /** Set when this token was exchanged for a newer one. */
  rotatedAt?: Date;
  revoked: boolean;
}

/** One app's sign-in to a resource: a refresh-token family. */
export interface Grant {
  familyId: string;
  clientId: string;
  expiresAt: Date;
}

export interface DeviceGrant {
  deviceCodeHash: string;
  userCode: string;
  clientId: string;
  scope: string;
  resource: string;
  status: "pending" | "approved" | "denied" | "used";
  userId?: string;
  intervalSec: number;
  lastPolledAt?: Date;
  expiresAt: Date;
}

/**
 * A headless client (CI, a bot agent) limited to one project. It signs in with the
 * client-credentials grant and gets short-lived access tokens, never refresh tokens.
 */
export interface BotClient {
  clientId: string;
  secretHash: string;
  /** The hub user the bot acts as; its login appears in the bot's agent IDs. */
  userId: string;
  projectKey: string;
  name: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt?: Date | undefined;
}

export interface Identity {
  instanceId: string;
  providerUserId: string;
  username: string;
}

export interface HubUser {
  id: string;
  login: string;
  createdAt: Date;
  /** Browser sessions issued at or before this no longer count (sign-out). Unset until the person signs out. */
  sessionsValidAfter?: Date;
}

export interface AuthStore {
  findUserByIdentity(instanceId: string, providerUserId: string): Promise<HubUser | undefined>;
  getUser(id: string): Promise<HubUser | undefined>;
  /** The user's linked accounts on one code-host instance, with the usernames last seen at sign-in. */
  identitiesOf(userId: string, instanceId: string): Promise<Identity[]>;
  /** Ends the user's browser sessions issued up to `at`. The time only moves forward. */
  endSessions(userId: string, at: Date): Promise<void>;
  /** Creates a user, picking a free login based on `preferredLogin`. */
  createUser(preferredLogin: string, now: Date): Promise<HubUser>;
  linkIdentity(userId: string, identity: Identity): Promise<void>;

  putClient(c: OAuthClient): Promise<void>;
  getClient(clientId: string): Promise<OAuthClient | undefined>;

  putLoginTxn(t: LoginTxn): Promise<void>;
  /** Single use: returns and deletes. */
  takeLoginTxn(state: string): Promise<LoginTxn | undefined>;

  putAuthCode(c: AuthCode): Promise<void>;
  /** Single use: returns and deletes. */
  takeAuthCode(codeHash: string): Promise<AuthCode | undefined>;

  putAccessToken(t: AccessToken): Promise<void>;
  getAccessToken(tokenHash: string): Promise<AccessToken | undefined>;

  putRefreshToken(t: RefreshToken): Promise<void>;
  getRefreshToken(tokenHash: string): Promise<RefreshToken | undefined>;
  /**
   * Trades a refresh token for new tokens of its family, in one step: marks it rotated (keeping an earlier time) and
   * stores the new ones. False, storing nothing, when it's unknown or was revoked, however recently.
   */
  renewTokens(tokenHash: string, at: Date, access: AccessToken, refresh: RefreshToken): Promise<boolean>;
  /** Revokes every access and refresh token of a family (reuse detection, logout). */
  revokeFamily(familyId: string): Promise<void>;
  /**
   * A user's live sign-ins to one resource: token families with a refresh token that isn't revoked or expired,
   * newest first. `expiresAt` is the latest refresh token's, so it moves each time the app renews its access.
   */
  listGrants(userId: string, resource: string, now: Date): Promise<Grant[]>;
  /** Remembers that a CLI sign-in (its token family) may no longer be exchanged for a launcher credential. */
  blockLauncherExchange(cliFamilyId: string, at: Date): Promise<void>;
  launcherExchangeBlocked(cliFamilyId: string): Promise<boolean>;

  /** Stores a new grant. What happens to it after that goes through the three methods below, so no step undoes another. */
  putDeviceGrant(g: DeviceGrant): Promise<void>;
  /** The person's answer to a grant that still waits for one. False when it was answered already, or is unknown. */
  answerDeviceGrant(deviceCodeHash: string, answer: { status: "approved"; userId: string } | { status: "denied" }): Promise<boolean>;
  /** Notes that the terminal asked; does nothing once the grant was answered. */
  pollDeviceGrant(deviceCodeHash: string, at: Date, intervalSec: number): Promise<void>;
  /** Single use: marks an approved grant used and returns it. Undefined when it isn't approved or was used already. */
  useDeviceGrant(deviceCodeHash: string): Promise<DeviceGrant | undefined>;
  getDeviceGrantByCode(deviceCodeHash: string): Promise<DeviceGrant | undefined>;
  getDeviceGrantByUserCode(userCode: string): Promise<DeviceGrant | undefined>;

  putBot(b: BotClient): Promise<void>;
  getBot(clientId: string): Promise<BotClient | undefined>;
  listBots(projectKey: string): Promise<BotClient[]>;
}

export class MemoryAuthStore implements AuthStore {
  users = new Map<string, HubUser>();
  identities = new Map<string, string>();
  /** The username last seen for each identity, by the same key. */
  usernames = new Map<string, string>();
  clients = new Map<string, OAuthClient>();
  txns = new Map<string, LoginTxn>();
  codes = new Map<string, AuthCode>();
  access = new Map<string, AccessToken>();
  refresh = new Map<string, RefreshToken>();
  devices = new Map<string, DeviceGrant>();
  bots = new Map<string, BotClient>();
  exchangeBlocks = new Map<string, Date>();
  private seq = 0;

  async findUserByIdentity(instanceId: string, providerUserId: string) {
    const id = this.identities.get(`${instanceId}|${providerUserId}`);
    return id ? this.users.get(id) : undefined;
  }
  async getUser(id: string) {
    return this.users.get(id);
  }
  async createUser(preferredLogin: string, now: Date) {
    const taken = new Set([...this.users.values()].map((u) => u.login));
    const base = sanitizeLogin(preferredLogin);
    let login = base;
    for (let n = 2; taken.has(login); n++) login = `${base}-${n}`;
    const user = { id: `usr_${++this.seq}`, login, createdAt: now };
    this.users.set(user.id, user);
    return user;
  }
  async endSessions(userId: string, at: Date) {
    const u = this.users.get(userId);
    if (u && (!u.sessionsValidAfter || u.sessionsValidAfter < at)) this.users.set(userId, { ...u, sessionsValidAfter: at });
  }
  async linkIdentity(userId: string, identity: Identity) {
    this.identities.set(`${identity.instanceId}|${identity.providerUserId}`, userId);
    this.usernames.set(`${identity.instanceId}|${identity.providerUserId}`, identity.username);
  }
  async identitiesOf(userId: string, instanceId: string) {
    const out: Identity[] = [];
    for (const [key, owner] of this.identities) {
      if (owner !== userId || !key.startsWith(`${instanceId}|`)) continue;
      out.push({ instanceId, providerUserId: key.slice(instanceId.length + 1), username: this.usernames.get(key) ?? "" });
    }
    return out;
  }
  async putClient(c: OAuthClient) {
    this.clients.set(c.clientId, c);
  }
  async getClient(clientId: string) {
    return this.clients.get(clientId);
  }
  async putLoginTxn(t: LoginTxn) {
    this.txns.set(t.state, t);
  }
  async takeLoginTxn(state: string) {
    const t = this.txns.get(state);
    this.txns.delete(state);
    return t;
  }
  async putAuthCode(c: AuthCode) {
    this.codes.set(c.codeHash, c);
  }
  async takeAuthCode(codeHash: string) {
    const c = this.codes.get(codeHash);
    this.codes.delete(codeHash);
    return c;
  }
  async putAccessToken(t: AccessToken) {
    this.access.set(t.tokenHash, t);
  }
  async getAccessToken(tokenHash: string) {
    return this.access.get(tokenHash);
  }
  async putRefreshToken(t: RefreshToken) {
    this.refresh.set(t.tokenHash, t);
  }
  async getRefreshToken(tokenHash: string) {
    return this.refresh.get(tokenHash);
  }
  async renewTokens(tokenHash: string, at: Date, access: AccessToken, refresh: RefreshToken) {
    const t = this.refresh.get(tokenHash);
    if (!t || t.revoked) return false;
    this.refresh.set(tokenHash, { ...t, rotatedAt: t.rotatedAt ?? at });
    this.access.set(access.tokenHash, access);
    this.refresh.set(refresh.tokenHash, refresh);
    return true;
  }
  async listGrants(userId: string, resource: string, now: Date) {
    const latest = new Map<string, Grant>();
    for (const t of this.refresh.values()) {
      if (t.userId !== userId || t.resource !== resource || t.revoked || t.expiresAt <= now) continue;
      const g = latest.get(t.familyId);
      if (!g || g.expiresAt < t.expiresAt) latest.set(t.familyId, { familyId: t.familyId, clientId: t.clientId, expiresAt: t.expiresAt });
    }
    return [...latest.values()].sort((a, b) => b.expiresAt.getTime() - a.expiresAt.getTime());
  }
  async blockLauncherExchange(cliFamilyId: string, at: Date) {
    if (!this.exchangeBlocks.has(cliFamilyId)) this.exchangeBlocks.set(cliFamilyId, at);
  }
  async launcherExchangeBlocked(cliFamilyId: string) {
    return this.exchangeBlocks.has(cliFamilyId);
  }
  async revokeFamily(familyId: string) {
    for (const [k, t] of this.access) if (t.familyId === familyId) this.access.delete(k);
    for (const t of this.refresh.values()) if (t.familyId === familyId) t.revoked = true;
  }
  async putDeviceGrant(g: DeviceGrant) {
    this.devices.set(g.deviceCodeHash, g);
  }
  async answerDeviceGrant(deviceCodeHash: string, answer: { status: "approved"; userId: string } | { status: "denied" }) {
    const g = this.devices.get(deviceCodeHash);
    if (g?.status !== "pending") return false;
    this.devices.set(deviceCodeHash, { ...g, ...answer });
    return true;
  }
  async pollDeviceGrant(deviceCodeHash: string, at: Date, intervalSec: number) {
    const g = this.devices.get(deviceCodeHash);
    if (g?.status === "pending") this.devices.set(deviceCodeHash, { ...g, lastPolledAt: at, intervalSec });
  }
  async useDeviceGrant(deviceCodeHash: string) {
    const g = this.devices.get(deviceCodeHash);
    if (g?.status !== "approved") return undefined;
    const used: DeviceGrant = { ...g, status: "used" };
    this.devices.set(deviceCodeHash, used);
    return used;
  }
  async getDeviceGrantByCode(deviceCodeHash: string) {
    return this.devices.get(deviceCodeHash);
  }
  async getDeviceGrantByUserCode(userCode: string) {
    for (const g of this.devices.values()) if (g.userCode === userCode) return g;
    return undefined;
  }
  async putBot(b: BotClient) {
    this.bots.set(b.clientId, { ...b });
  }
  async getBot(clientId: string) {
    const b = this.bots.get(clientId);
    return b && { ...b };
  }
  async listBots(projectKey: string) {
    return [...this.bots.values()].filter((b) => b.projectKey === projectKey).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }
}

/** Hub logins are lowercase letters, digits and dashes, so they are safe in agent IDs. */
export function sanitizeLogin(s: string): string {
  const cleaned = s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 39);
  return cleaned || "user";
}
