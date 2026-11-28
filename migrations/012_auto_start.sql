-- Auto-start: per person and project, start a worker when a request for them arrives and none of
-- their agents there is online. Off unless the person turns it on (set_auto_start).
CREATE TABLE auto_start (
  user_id         text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_key     text NOT NULL,
  harness         text NOT NULL,
  machine_id      text,
  model           text,
  created_at      timestamptz NOT NULL,
  last_started_at timestamptz,
  last_error      text,
  PRIMARY KEY (user_id, project_key)
);
