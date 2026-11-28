-- Workers: agent sessions an orchestrator started on a machine through agenthub launcher, and the
-- commands the hub queues for each machine's launcher. A new command signals the machine's stream on
-- every hub instance (payload machine:<id>), the same way new messages signal projects.
ALTER TABLE machines ADD COLUMN capabilities text[] NOT NULL DEFAULT '{}';

CREATE TABLE workers (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  machine_id  text NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  project_key text NOT NULL,
  agent_name  text NOT NULL,
  harness     text NOT NULL,
  model       text,
  level       text NOT NULL CHECK (level IN ('read', 'edit')),
  state       text NOT NULL CHECK (state IN ('starting', 'working', 'idle', 'stopped', 'failed')),
  task        text NOT NULL,
  reply       text,
  error       text,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
CREATE INDEX workers_user ON workers (user_id, created_at DESC);
CREATE INDEX workers_machine ON workers (machine_id);

CREATE TABLE launcher_commands (
  id          text PRIMARY KEY,
  machine_id  text NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  worker_id   text NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('start', 'stop')),
  payload     jsonb NOT NULL,
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  acked_at    timestamptz
);
CREATE INDEX launcher_commands_pending ON launcher_commands (machine_id) WHERE acked_at IS NULL;

CREATE FUNCTION agenthub_notify_machine() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('agenthub_changes', 'machine:' || NEW.machine_id);
  RETURN NULL;
END;
$$;

CREATE TRIGGER launcher_commands_notify AFTER INSERT ON launcher_commands
  FOR EACH ROW EXECUTE FUNCTION agenthub_notify_machine();
