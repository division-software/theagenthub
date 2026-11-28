-- What happened to a person's workers, in order, for await_events and the orchestrator's MCP events.
CREATE TABLE worker_events (
  seq         bigserial PRIMARY KEY,
  user_id     text NOT NULL,
  worker_id   text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('replied', 'needs_approval', 'stopped', 'failed')),
  approval_id text,
  created_at  timestamptz NOT NULL
);
CREATE INDEX worker_events_user ON worker_events (user_id, seq);
