-- Feedback and problem reports people send from their agents (send_feedback) or the CLI
-- (agenthub feedback). Only the hub's operators read them, in the admin panel.
CREATE TABLE feedback (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('feedback', 'issue')),
  message     text NOT NULL,
  details     jsonb NOT NULL DEFAULT '{}',
  project_key text,
  agent_id    text,
  via         text NOT NULL CHECK (via IN ('agent', 'orchestrator', 'cli')),
  created_at  timestamptz NOT NULL
);
CREATE INDEX feedback_created ON feedback (created_at DESC);
