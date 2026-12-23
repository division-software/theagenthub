import { HubTokenAuthenticator } from "../auth/authenticator.js";
import { codeHostAuth } from "../auth/codehost.js";
import { ClientMetadataResolver } from "../auth/cimd.js";
import { BotService } from "../auth/bots.js";
import { AuthServer, parseOperators } from "../auth/server.js";
import { MemoryAuthStore } from "../auth/store.js";
import { clientFor } from "../providers/clients.js";
import type pg from "pg";
import type { AuthStore } from "../auth/store.js";
import { migrate } from "../db/migrate.js";
import { PgStore } from "../db/pg-store.js";
import { createPool } from "../db/pool.js";
import { Sealer } from "../db/seal.js";
import { LocalChangeFeed, PgChangeFeed, type ChangeFeed } from "../messages/changes.js";
import { MessagingService } from "../messages/service.js";
import { AccessChecker } from "../projects/access.js";
import { JoinService } from "../projects/join.js";
import { CodeHostTokens } from "../providers/tokens.js";
import { TasksService } from "../projects/tasks.js";
import { TriggerService } from "../launcher/triggers.js";
import type { Store } from "../projects/store.js";
import { MemoryStore } from "../projects/store.js";
import { checkInstances } from "../providers/check.js";
import { buildConfig, ConfigError, loadConfigFile } from "../providers/config.js";
import { ProviderRegistry } from "../providers/registry.js";
import { createApp } from "./app.js";
import { EventStreams } from "./events.js";
import { DevTokenAuthenticator } from "./auth.js";
import { ProjectAdminService } from "../projects/admin.js";
import { StreamHub } from "./stream.js";
import { LauncherService } from "../launcher/service.js";
import { FeedbackService } from "../feedback/service.js";
import { LauncherStreams } from "../launcher/streams.js";

async function main(): Promise<void> {
  const path = process.env.AGENTHUB_CONFIG;
  let config;
  try {
    config = path ? loadConfigFile(path) : buildConfig({});
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  // Refuse to start with a broken instance, so problems show at deploy time, not at a user's first join.
  if (process.env.AGENTHUB_SKIP_PROVIDER_CHECK !== "1") {
    const results = await checkInstances(config.instances, config.baseUrl);
    for (const r of results) console.log(`${r.instance}: ${r.status}\n  ${r.lines.join("\n  ")}`);
    if (results.some((r) => r.status === "failed")) {
      console.error("provider check failed; fix the config or set AGENTHUB_SKIP_PROVIDER_CHECK=1");
      process.exit(1);
    }
  }

  const registry = new ProviderRegistry(config.instances);
  let store: Store;
  let authStore: AuthStore;
  let pool: pg.Pool | undefined;
  const memory = new MemoryStore();
  if (process.env.DATABASE_URL && !process.env.AGENTHUB_DEV_USERS) {
    const key = process.env.AGENTHUB_TOKEN_KEY;
    if (!key) {
      console.error("AGENTHUB_TOKEN_KEY must be set (openssl rand -base64 32); it seals code-host tokens and message bodies at rest");
      process.exit(1);
    }
    pool = createPool(process.env.DATABASE_URL, Number(process.env.DATABASE_POOL_MAX ?? 10));
    const applied = await migrate(pool);
    if (applied.length) console.log(`applied migrations: ${applied.join(", ")}`);
    const pgStore = new PgStore(pool, new Sealer(key));
    store = pgStore;
    authStore = pgStore;
    // Messages written before bodies were sealed get sealed once, in the background.
    void pgStore
      .sealPlainMessageText()
      .then((n) => n && console.log(`sealed ${n} older message(s) at rest`))
      .catch((err) => console.error("sealing older messages failed", err));
    const purge = () => pgStore.purgeExpired(new Date()).catch((err) => console.error("purge failed", err));
    setInterval(purge, 10 * 60 * 1000).unref();
  } else {
    console.warn("no DATABASE_URL: state is kept in memory and lost on restart");
    store = memory;
    authStore = new MemoryAuthStore();
  }
  const tokens = new CodeHostTokens({ store, registry, codeHost: codeHostAuth() });
  // Invites name a login on the project's code host. A user the auth store doesn't know (dev mode) falls back to the hub login.
  const usernamesOn = async (userId: string, instanceId: string) => ((await authStore.getUser(userId)) ? (await authStore.identitiesOf(userId, instanceId)).map((i) => i.username) : undefined);
  const joins = new JoinService({ config, registry, store, tokens, usernamesOn });
  const tasks = new TasksService({ config, registry, store, tokens });
  const access = new AccessChecker({ config, registry, store, tokens, usernamesOn, loginOf: async (id) => (await authStore.getUser(id))?.login });
  // Re-check members' repo access every 15 minutes, a batch at a time.
  setInterval(() => void access.sweep().catch((err) => console.error("access sweep failed", err)), 60 * 1000).unref();
  // Auto-start hears about new requests; it's set up below, once the launcher service exists.
  let onRequest: ((m: import("../messages/types.js").Message) => Promise<void>) | undefined;
  const messages = new MessagingService({ store, registry, onRequest: (m) => onRequest?.(m) ?? Promise.resolve() });
  // Expire messages and publish agent_left every minute; drop closed messages after 7 days.
  setInterval(() => void messages.sweep().catch((err) => console.error("sweep failed", err)), 60 * 1000).unref();
  setInterval(() => void messages.purge().catch((err) => console.error("purge failed", err)), 10 * 60 * 1000).unref();

  let auth;
  let authServer: AuthServer | undefined;
  let devWorkerTokens: ((userId: string, workerId: string) => Promise<{ token: string; expiresAt: Date }>) | undefined;
  let bots: BotService | undefined;
  if (process.env.AGENTHUB_DEV_USERS) {
    const dev = new DevTokenAuthenticator(process.env.AGENTHUB_DEV_USERS, memory, process.env, (id) => store.getWorker(id));
    auth = dev;
    devWorkerTokens = (userId, workerId) => dev.issueWorkerToken(userId, workerId);
    console.warn("DEV MODE: static dev tokens are accepted; never run this in production");
  } else {
    const sessionSecret = process.env.AGENTHUB_SESSION_SECRET;
    if (!sessionSecret || sessionSecret.length < 32) {
      console.error("AGENTHUB_SESSION_SECRET must be set to at least 32 random characters");
      process.exit(1);
    }
    bots = new BotService({ auth: authStore, store });
    authServer = new AuthServer({ config, registry, store, auth: authStore, codeHost: codeHostAuth(), sessionSecret, bots, operators: parseOperators(process.env.AGENTHUB_OPERATORS), clients: (i) => clientFor(i), ...(config.clientMetadata.enabled ? { clientMetadata: new ClientMetadataResolver({ allowedHosts: config.clientMetadata.allowedHosts }) } : {}) });
    await authServer.init();
    if (authServer.operatorsConfigured) console.log(`admin panel on at ${config.baseUrl}/admin`);
    auth = new HubTokenAuthenticator(authStore, authServer.resource, undefined, { orchestrator: authServer.orchestratorResource, launcher: authServer.launcherResource }, (id) => store.getWorker(id));
  }

  // New messages and events wake streaming clients, across hub instances when on Postgres.
  let feed: ChangeFeed;
  if (pool) {
    const pgFeed = new PgChangeFeed(pool);
    await pgFeed.start();
    feed = pgFeed;
  } else {
    const local = new LocalChangeFeed();
    memory.onChange = (key) => local.publish(key);
    feed = local;
  }
  const streams = new StreamHub({ feed, messages, store, auth });
  const eventStreams = new EventStreams({ deps: { store, messages }, feed, auth });
  const launchers = new LauncherService({
    store,
    revokeFamily: (family) => authStore.revokeFamily(family),
    ...(authServer ? { disconnectFamily: (family: string) => authServer!.disconnectLauncher(family) } : {}),
    ...(authServer ? { issueWorkerToken: (userId: string, workerId: string, ttlMs: number) => authServer!.issueWorkerToken(userId, workerId, ttlMs) } : devWorkerTokens ? { issueWorkerToken: devWorkerTokens } : {}),
    canonicalize: (remote) => {
      try {
        return registry.canonicalize(remote).projectId;
      } catch {
        return undefined;
      }
    },
  });
  const launcherStreams = new LauncherStreams({ launchers, auth, feed });
  onRequest = (m) => launchers.autoStart(m);
  // Fail workers whose start no machine picked up in time.
  setInterval(() => void launchers.expire().catch((err) => console.error("worker expiry failed", err)), 30 * 1000).unref();
  setInterval(() => void launchers.purge().catch((err) => console.error("worker purge failed", err)), 10 * 60 * 1000).unref();
  const feedback = new FeedbackService({ store });
  setInterval(() => void feedback.purge().catch((err) => console.error("feedback purge failed", err)), 60 * 60 * 1000).unref();
  const dev = auth instanceof DevTokenAuthenticator ? auth : undefined;
  const projectAdmin = new ProjectAdminService({ store, loginOf: async (id) => (await authStore.getUser(id))?.login ?? dev?.loginOf(id) });
  // Webhook triggers: on when the hub's GitHub App has a webhook secret, for the github.com instance.
  const webhookSecret = process.env.AGENTHUB_GITHUB_WEBHOOK_SECRET?.trim();
  const webhook = webhookSecret && registry.get("github") ? { instanceId: "github", secret: webhookSecret } : undefined;
  if (webhookSecret && !webhook) console.warn("AGENTHUB_GITHUB_WEBHOOK_SECRET is set, but github.com isn't enabled: webhook triggers are off");
  const triggers = new TriggerService({
    store,
    launchers,
    loginOf: async (id) => (await authStore.getUser(id))?.login ?? dev?.loginOf(id),
    canonicalize: (remote) => {
      try {
        return registry.canonicalize(remote).projectId;
      } catch {
        return undefined;
      }
    },
  });
  setInterval(() => void store.purgeDeliveries(new Date(Date.now() - 7 * 24 * 3600e3)).catch((err) => console.error("delivery purge failed", err)), 60 * 60 * 1000).unref();

  const port = Number(process.env.PORT ?? 8787);
  const server = createApp({ config, registry, store, joins, messages, auth, authServer, bots, streams, eventStreams, projectAdmin, launchers, launcherStreams, feedback, tasks, triggers, webhook, loginOf: async (id) => (await authStore.getUser(id))?.login ?? dev?.loginOf(id) });
  server.listen(port, () => {
    console.log(`agenthub listening on :${port} (${registry.enabled().map((i) => i.id).join(", ") || "no providers enabled"})`);
  });

  // Platforms send SIGTERM on deploys: finish in-flight requests, then close the pool.
  const shutdown = () => {
    console.log("shutting down");
    streams.closeAll();
    eventStreams.closeAll();
    launcherStreams.closeAll();
    void feed.close();
    server.close(() => void (pool?.end() ?? Promise.resolve()).finally(() => process.exit(0)));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

void main();
