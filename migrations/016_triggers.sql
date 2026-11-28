-- Webhook triggers: per person, project and event, start a read-only worker when the code host reports a push to the
-- default branch or a pull request being opened. Off unless the person turns one on (set_trigger).
CREATE TABLE triggers (
  user_id        text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_key    text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  event          text NOT NULL CHECK (event IN ('push_main', 'pr_opened')),
  harness        text NOT NULL,
  machine_id     text,
  model          text,
  include_forks  boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL,
  last_fired_at  timestamptz,
  last_error     text,
  last_worker_id text,
  PRIMARY KEY (user_id, project_key, event)
);
CREATE INDEX triggers_project ON triggers (project_key, event);

-- Webhook deliveries already handled, by the code host's delivery ID, so a redelivery never starts a second worker.
CREATE TABLE webhook_deliveries (
  id           text PRIMARY KEY,
  received_at  timestamptz NOT NULL
);
CREATE INDEX webhook_deliveries_received ON webhook_deliveries (received_at);
