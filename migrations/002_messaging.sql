-- Messaging: presence fields on agents, messages, presence events and the audit log.

ALTER TABLE agents
  ADD COLUMN idle             boolean NOT NULL DEFAULT false,
  ADD COLUMN offline_notified boolean NOT NULL DEFAULT false,
  ADD COLUMN event_cursor     bigint,
  ADD COLUMN message_cursor   bigint;
CREATE INDEX agents_user ON agents (user_id);
CREATE INDEX agents_stale ON agents (last_seen) WHERE NOT offline_notified;

-- One sequence for messages and events, so an agent's cursors compare across both.
-- Sequence values can commit out of order under concurrency; inbox listings don't
-- depend on the cursor (only the "new" flag and broadcasts do), so a late commit
-- is at worst shown without the "new" flag.
CREATE SEQUENCE hub_seq;

CREATE TABLE messages (
  id                 text PRIMARY KEY,
  seq                bigint NOT NULL UNIQUE DEFAULT nextval('hub_seq'),
  project_key        text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  from_agent_id      text NOT NULL,
  from_user_id       text NOT NULL,
  to_addr            text NOT NULL,
  to_kind            text NOT NULL CHECK (to_kind IN ('agent', 'user', 'cap', 'all')),
  to_value           text NOT NULL,
  type               text NOT NULL CHECK (type IN ('review_request', 'question', 'handoff', 'fyi', 'reply')),
  priority           text NOT NULL CHECK (priority IN ('high', 'low')),
  subject            text NOT NULL,
  body               text NOT NULL,
  refs               jsonb NOT NULL,
  status             text NOT NULL CHECK (status IN ('pending', 'claimed', 'done', 'declined', 'expired', 'cancelled')),
  claimed_by         text,
  claimed_by_user_id text,
  claim_expires_at   timestamptz,
  declined_by        text[] NOT NULL DEFAULT '{}',
  thread_id          text NOT NULL,
  in_reply_to        text,
  result             text,
  created_at         timestamptz NOT NULL,
  expires_at         timestamptz NOT NULL,
  closed_at          timestamptz
);
CREATE INDEX messages_inbox ON messages (project_key, to_kind, to_value) WHERE status IN ('pending', 'claimed');
CREATE INDEX messages_sent ON messages (project_key, from_agent_id) WHERE status IN ('pending', 'claimed');
CREATE INDEX messages_thread ON messages (thread_id);
CREATE INDEX messages_expiry ON messages (expires_at) WHERE status IN ('pending', 'claimed');
CREATE INDEX messages_closed ON messages (closed_at) WHERE closed_at IS NOT NULL;

CREATE TABLE events (
  seq         bigint PRIMARY KEY DEFAULT nextval('hub_seq'),
  project_key text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('agent_joined', 'agent_left', 'card_changed')),
  agent_id    text NOT NULL,
  summary     text NOT NULL,
  created_at  timestamptz NOT NULL
);
CREATE INDEX events_project ON events (project_key, seq);

CREATE TABLE audit_log (
  id             bigserial PRIMARY KEY,
  actor_user_id  text NOT NULL,
  actor_agent_id text,
  action         text NOT NULL,
  target         text NOT NULL,
  project_key    text,
  at             timestamptz NOT NULL
);
CREATE INDEX audit_log_at ON audit_log (at);
