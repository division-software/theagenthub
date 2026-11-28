-- Machines running `agenthub launcher`. Each is bound to the token family of its own launcher
-- credential, so revoking a machine revokes exactly that credential. Paths never leave the machine:
-- only the keys of projects it has a checkout for are stored.
CREATE TABLE machines (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id    text NOT NULL,
  name         text NOT NULL,
  os           text NOT NULL,
  harnesses    jsonb NOT NULL DEFAULT '[]',
  project_keys text[] NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL,
  last_seen    timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX machines_user ON machines (user_id);
