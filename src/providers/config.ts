import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { BUILT_IN_INSTANCES, deriveEndpoints, stripTrailingSlash } from "./defaults.js";
import { PROVIDER_TYPES, type ProviderInstance, type RemoteAlias } from "./types.js";

/**
 * Operator config, normally `providers.yaml` named by AGENTHUB_CONFIG.
 *
 * Secrets are never written inline: `client_secret` must be a reference,
 * `env:NAME` (an environment variable) or `file:/path` (e.g. a mounted Kubernetes Secret).
 */

const secretRef = z
  .string()
  .regex(/^(env:[A-Za-z_][A-Za-z0-9_]*|file:\/.+)$/, "must be a reference: env:NAME or file:/path, never a literal secret");

const oauthSchema = z
  .object({
    client_id: z.string().min(1),
    client_secret: secretRef,
    authorize_url: z.url().optional(),
    token_url: z.url().optional(),
    scopes: z.array(z.string()).optional(),
  })
  .strict();

const providerSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes"),
    type: z.enum(PROVIDER_TYPES).optional(),
    display_name: z.string().min(1).optional(),
    web_url: z.url().optional(),
    api_url: z.url().optional(),
    oauth: oauthSchema.optional(),
    remote_aliases: z.array(z.string().min(1)).optional(),
    path_prefix: z.union([z.string(), z.array(z.string())]).optional(),
    ca_bundle: z.string().min(1).optional(),
    /** GitHub only: the GitHub App's URL name, as in github.com/apps/<app_slug>. */
    app_slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/, "the App's URL name: lowercase letters, digits and dashes").optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const configSchema = z
  .object({
    hub: z
      .object({
        base_url: z.url().optional(),
        /** Client ID Metadata Documents: harnesses whose client_id is an HTTPS URL. */
        client_metadata: z
          .object({
            enabled: z.boolean().optional(),
            /** Only these hosts may serve documents; `*.example.com` matches subdomains. Missing = any public host. */
            allowed_hosts: z.array(z.string().regex(/^(\*\.)?[a-z0-9.-]+$/i, "a host name, optionally starting with *.")).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /** Project ID patterns that may join, e.g. `github.com/acme/*`. Empty or missing = all. */
    allowlist: z.array(z.string().min(1)).optional(),
    providers: z.array(providerSchema).optional(),
  })
  .strict();

export type RawConfig = z.infer<typeof configSchema>;

export interface HubConfig {
  baseUrl: string;
  clientMetadata: { enabled: boolean; allowedHosts: string[] };
  allowlist: string[];
  instances: ProviderInstance[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface LoadOptions {
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
}

export function loadConfigFile(path: string, opts: LoadOptions = {}): HubConfig {
  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  let text: string;
  try {
    text = read(path);
  } catch (err) {
    throw new ConfigError(`cannot read config ${path}: ${(err as Error).message}`);
  }
  return buildConfig(parseYaml(text) ?? {}, opts);
}

export function buildConfig(raw: unknown, opts: LoadOptions = {}): HubConfig {
  const env = opts.env ?? process.env;
  const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(
      "invalid config:\n" + parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n"),
    );
  }
  const cfg = parsed.data;
  const baseUrl = stripTrailingSlash(cfg.hub?.base_url ?? env.AGENTHUB_BASE_URL ?? "http://localhost:8787");

  const resolveSecret = (ref: string, where: string): string => {
    if (ref.startsWith("env:")) {
      const name = ref.slice(4);
      const v = env[name];
      if (!v) throw new ConfigError(`${where}: environment variable ${name} is not set`);
      return v;
    }
    const file = ref.slice(5);
    try {
      return read(file).trim();
    } catch (err) {
      throw new ConfigError(`${where}: cannot read secret file ${file}: ${(err as Error).message}`);
    }
  };

  const entries = new Map((cfg.providers ?? []).map((p) => [p.id, p]));
  if (entries.size !== (cfg.providers ?? []).length) {
    throw new ConfigError("provider ids must be unique");
  }

  const instances: ProviderInstance[] = [];

  for (const b of BUILT_IN_INSTANCES) {
    const override = entries.get(b.id);
    entries.delete(b.id);
    if (override?.type && override.type !== b.type) {
      throw new ConfigError(`providers.${b.id}: built-in instance type cannot be changed`);
    }
    if (override?.web_url && stripTrailingSlash(override.web_url) !== b.webUrl) {
      throw new ConfigError(`providers.${b.id}: built-in instance web_url cannot be changed; add a new id instead`);
    }
    let oauth = override?.oauth
      ? { client_id: override.oauth.client_id, client_secret: resolveSecret(override.oauth.client_secret, `providers.${b.id}.oauth`) }
      : null;
    // Built-ins can also be credentialed from env vars only, e.g. AGENTHUB_GITHUB_CLIENT_ID / _CLIENT_SECRET.
    if (!oauth && env[`${b.envPrefix}_CLIENT_ID`] && env[`${b.envPrefix}_CLIENT_SECRET`]) {
      oauth = { client_id: env[`${b.envPrefix}_CLIENT_ID`]!, client_secret: env[`${b.envPrefix}_CLIENT_SECRET`]! };
    }
    instances.push(
      makeInstance({
        id: b.id,
        type: b.type,
        displayName: override?.display_name ?? b.displayName,
        webUrl: b.webUrl,
        apiUrl: override?.api_url,
        oauth: oauth && { ...oauth, ...pickOAuthOverrides(override?.oauth) },
        remoteAliases: override?.remote_aliases ?? [],
        pathPrefix: override?.path_prefix,
        caBundle: override?.ca_bundle,
        appSlug: override?.app_slug ?? env[`${b.envPrefix}_APP_SLUG`],
        enabled: override?.enabled ?? true,
        builtIn: true,
      }),
    );
  }

  for (const p of entries.values()) {
    if (!p.type) throw new ConfigError(`providers.${p.id}: type is required`);
    if (!p.web_url) throw new ConfigError(`providers.${p.id}: web_url is required`);
    if (!p.oauth) throw new ConfigError(`providers.${p.id}: oauth is required for a custom instance`);
    if (p.type === "bitbucket-cloud") {
      throw new ConfigError(`providers.${p.id}: bitbucket-cloud only exists at bitbucket.org, use the built-in "bitbucket"`);
    }
    instances.push(
      makeInstance({
        id: p.id,
        type: p.type,
        displayName: p.display_name ?? p.id,
        webUrl: p.web_url,
        apiUrl: p.api_url,
        oauth: {
          client_id: p.oauth.client_id,
          client_secret: resolveSecret(p.oauth.client_secret, `providers.${p.id}.oauth`),
          ...pickOAuthOverrides(p.oauth),
        },
        remoteAliases: p.remote_aliases ?? [],
        pathPrefix: p.path_prefix,
        caBundle: p.ca_bundle,
        appSlug: p.app_slug,
        enabled: p.enabled ?? true,
        builtIn: false,
      }),
    );
  }

  checkNoHostCollisions(instances);
  for (const inst of instances) {
    if (!inst.caBundlePath) continue;
    let pem: string;
    try {
      pem = read(inst.caBundlePath);
    } catch (err) {
      throw new ConfigError(`providers.${inst.id}.ca_bundle: cannot read ${inst.caBundlePath}: ${(err as Error).message}`);
    }
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
      throw new ConfigError(`providers.${inst.id}.ca_bundle: ${inst.caBundlePath} is not a PEM certificate bundle`);
    }
  }

  const cm = cfg.hub?.client_metadata;
  const clientMetadata = { enabled: cm?.enabled ?? true, allowedHosts: (cm?.allowed_hosts ?? []).map((h) => h.toLowerCase()) };
  return { baseUrl, clientMetadata, allowlist: cfg.allowlist ?? [], instances };
}

function pickOAuthOverrides(o: z.infer<typeof oauthSchema> | undefined) {
  if (!o) return {};
  return {
    ...(o.authorize_url ? { authorize_url: o.authorize_url } : {}),
    ...(o.token_url ? { token_url: o.token_url } : {}),
    ...(o.scopes ? { scopes: o.scopes } : {}),
  };
}

interface MakeArgs {
  id: string;
  type: ProviderInstance["type"];
  displayName: string;
  webUrl: string;
  apiUrl?: string | undefined;
  oauth: { client_id: string; client_secret: string; authorize_url?: string; token_url?: string; scopes?: string[] } | null;
  remoteAliases: string[];
  pathPrefix?: string | string[] | undefined;
  caBundle?: string | undefined;
  appSlug?: string | undefined;
  enabled: boolean;
  builtIn: boolean;
}

function makeInstance(a: MakeArgs): ProviderInstance {
  const url = new URL(a.webUrl);
  if (url.protocol !== "https:") {
    throw new ConfigError(`providers.${a.id}: web_url must use https`);
  }
  if (url.search || url.hash) throw new ConfigError(`providers.${a.id}: web_url must not have a query or fragment`);
  const webUrl = stripTrailingSlash(url.origin + url.pathname);
  const derived = deriveEndpoints(a.type, webUrl);

  const prefixes = new Set<string>();
  const basePath = normalizePrefix(url.pathname);
  // url.host includes a non-default port.
  const canonicalBase = url.host.toLowerCase() + basePath;
  if (basePath) prefixes.add(basePath);
  const extra = a.pathPrefix === undefined ? [] : Array.isArray(a.pathPrefix) ? a.pathPrefix : [a.pathPrefix];
  for (const p of extra) prefixes.add(normalizePrefix(p));
  if (a.type === "bitbucket-dc") prefixes.add(normalizePrefix(basePath + "/scm"));
  if (a.appSlug && a.type !== "github") throw new ConfigError(`providers.${a.id}: app_slug only applies to GitHub`);
  if (a.appSlug && !/^[a-z0-9][a-z0-9-]{0,99}$/.test(a.appSlug)) {
    throw new ConfigError(`providers.${a.id}: app_slug must be the App's URL name (lowercase letters, digits and dashes)`);
  }
  // github.com serves Apps at /apps/<slug>; GitHub Enterprise Server at /github-apps/<slug>.
  const appsPath = url.hostname === "github.com" ? "apps" : "github-apps";

  return {
    id: a.id,
    type: a.type,
    displayName: a.displayName,
    webUrl,
    canonicalBase,
    apiUrl: stripTrailingSlash(a.apiUrl ?? derived.apiUrl),
    remoteAliases: a.remoteAliases.map((s) => parseAlias(s, a.id)),
    // Longest first, so `/gitlab/scm` wins over `/gitlab`.
    pathPrefixes: [...prefixes].sort((x, y) => y.length - x.length),
    ...(a.caBundle ? { caBundlePath: a.caBundle } : {}),
    ...(a.appSlug ? { appInstallUrl: `${webUrl}/${appsPath}/${a.appSlug}/installations/new` } : {}),
    oauth: a.oauth
      ? {
          clientId: a.oauth.client_id,
          clientSecret: a.oauth.client_secret,
          authorizeUrl: a.oauth.authorize_url ?? derived.authorizeUrl,
          tokenUrl: a.oauth.token_url ?? derived.tokenUrl,
          scopes: a.oauth.scopes ?? derived.scopes,
        }
      : null,
    // An instance without OAuth credentials stays off.
    enabled: a.enabled && a.oauth !== null,
    builtIn: a.builtIn,
  };
}

function normalizePrefix(p: string): string {
  const s = "/" + p.replace(/^\/+|\/+$/g, "").toLowerCase();
  return s === "/" ? "" : s;
}

export function parseAlias(s: string, id: string): RemoteAlias {
  const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(s.trim());
  if (!m) throw new ConfigError(`providers.${id}.remote_aliases: "${s}" must be host or host:port`);
  const port = m[2] ? Number(m[2]) : undefined;
  if (port !== undefined && (port < 1 || port > 65535)) {
    throw new ConfigError(`providers.${id}.remote_aliases: bad port in "${s}"`);
  }
  return port === undefined ? { host: m[1]!.toLowerCase() } : { host: m[1]!.toLowerCase(), port };
}

function checkNoHostCollisions(instances: ProviderInstance[]): void {
  const seen = new Map<string, string>();
  const claim = (key: string, id: string) => {
    const prev = seen.get(key);
    if (prev && prev !== id) throw new ConfigError(`host ${key} is claimed by both ${prev} and ${id}`);
    seen.set(key, id);
  };
  for (const inst of instances) {
    if (!inst.enabled) continue;
    claim(inst.canonicalBase, inst.id);
    for (const a of inst.remoteAliases) claim(a.port ? `${a.host}:${a.port}` : a.host, inst.id);
  }
}
