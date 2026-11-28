-- Bot clients: headless agents limited to one project, using the client-credentials grant.
CREATE TABLE bot_clients (
  client_id   text PRIMARY KEY,
  secret_hash text NOT NULL,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_key text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  name        text NOT NULL,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX bot_clients_project ON bot_clients (project_key);

ALTER TABLE memberships DROP CONSTRAINT memberships_source_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_source_check CHECK (source IN ('repo-access', 'invite', 'bot'));
