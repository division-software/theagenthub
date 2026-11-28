-- Agent Hub schema v1. Tokens and codes are stored as SHA-256 hashes;
-- code-host tokens are AES-256-GCM sealed with AGENTHUB_TOKEN_KEY.

CREATE TABLE users (
  id          text PRIMARY KEY,
  login       text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL
);

CREATE TABLE identities (
  instance_id      text NOT NULL,
  provider_user_id text NOT NULL,
  user_id          text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username         text NOT NULL,
  PRIMARY KEY (instance_id, provider_user_id)
);

CREATE TABLE linked_accounts (
  user_id           text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id       text NOT NULL,
  provider_user_id  text NOT NULL,
  access_token_enc  text NOT NULL,
  refresh_token_enc text,
  expires_at        timestamptz,
  scopes            text[],
  PRIMARY KEY (user_id, instance_id)
);

CREATE TABLE projects (
  key             text PRIMARY KEY,           -- <instance id>:<external repo id>
  project_id      text NOT NULL,              -- current canonical ID
  instance_id     text NOT NULL,
  external_id     text NOT NULL,
  aliases         text[] NOT NULL,
  is_public       boolean NOT NULL,
  membership_mode text NOT NULL CHECK (membership_mode IN ('auto', 'approval')),
  min_access      text NOT NULL CHECK (min_access IN ('read', 'write')),
  created_at      timestamptz NOT NULL
);
CREATE INDEX projects_aliases ON projects USING gin (aliases);

CREATE TABLE memberships (
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_key text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('member', 'admin')),
  source      text NOT NULL CHECK (source IN ('repo-access', 'invite')),
  status      text NOT NULL CHECK (status IN ('active', 'pending')),
  checked_at  timestamptz NOT NULL,
  PRIMARY KEY (user_id, project_key)
);

CREATE TABLE invites (
  project_key text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  login       text NOT NULL,
  PRIMARY KEY (project_key, login)
);

CREATE TABLE agents (
  user_id          text NOT NULL,
  project_key      text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  name             text NOT NULL,
  agent_id         text NOT NULL,
  handle           text NOT NULL UNIQUE,
  lease_expires_at timestamptz NOT NULL,
  card             jsonb NOT NULL,
  last_seen        timestamptz NOT NULL,
  PRIMARY KEY (user_id, project_key, name)
);

CREATE TABLE retired_handles (
  handle     text PRIMARY KEY,
  reason     text NOT NULL CHECK (reason IN ('replaced', 'left')),
  retired_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_clients (
  client_id   text PRIMARY KEY,
  client_name text NOT NULL,
  redirect_uris text[] NOT NULL,
  auth_method text NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE TABLE login_txns (
  state       text PRIMARY KEY,
  instance_id text NOT NULL,
  purpose     jsonb NOT NULL,
  expires_at  timestamptz NOT NULL
);

CREATE TABLE auth_codes (
  code_hash      text PRIMARY KEY,
  user_id        text NOT NULL,
  client_id      text NOT NULL,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  scope          text NOT NULL,
  resource       text NOT NULL,
  expires_at     timestamptz NOT NULL
);

CREATE TABLE access_tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL,
  client_id  text NOT NULL,
  scope      text NOT NULL,
  resource   text NOT NULL,
  family_id  text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX access_tokens_family ON access_tokens (family_id);

CREATE TABLE refresh_tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL,
  client_id  text NOT NULL,
  scope      text NOT NULL,
  resource   text NOT NULL,
  family_id  text NOT NULL,
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  revoked    boolean NOT NULL DEFAULT false
);
CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);

CREATE TABLE device_grants (
  device_code_hash text PRIMARY KEY,
  user_code        text NOT NULL UNIQUE,
  client_id        text NOT NULL,
  scope            text NOT NULL,
  resource         text NOT NULL,
  status           text NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'used')),
  user_id          text,
  interval_sec     integer NOT NULL,
  last_polled_at   timestamptz,
  expires_at       timestamptz NOT NULL
);
