-- Directives: the person's own instructions, sent through their orchestrator into one of their sessions.
-- `via` says how one is delivered: by the machine's launcher (a worker) or by the session's own hooks.
-- A new directive signals its project, like a new message, so the target's stream picks it up.
CREATE TABLE directives (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_key  text NOT NULL,
  agent_name   text NOT NULL,
  worker_id    text REFERENCES workers(id) ON DELETE CASCADE,
  via          text NOT NULL CHECK (via IN ('launcher', 'hooks')),
  text         text NOT NULL,
  state        text NOT NULL CHECK (state IN ('queued', 'delivered', 'done', 'failed', 'expired')),
  reply        text,
  error        text,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL
);
CREATE INDEX directives_target ON directives (user_id, project_key, agent_name) WHERE state = 'queued';
CREATE INDEX directives_user ON directives (user_id, created_at DESC);

CREATE TRIGGER directives_notify_change AFTER INSERT ON directives
  FOR EACH ROW EXECUTE FUNCTION agenthub_notify_change();

ALTER TABLE launcher_commands DROP CONSTRAINT launcher_commands_kind_check;
ALTER TABLE launcher_commands ADD CONSTRAINT launcher_commands_kind_check CHECK (kind IN ('start', 'stop', 'directive'));
