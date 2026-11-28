-- Approvals: a worker's permission prompts, forwarded to its person through their orchestrator. Its launcher
-- asks; the person answers with answer_approval; the answer goes back to the launcher as a command.
CREATE TABLE approvals (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  worker_id   text NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  tool        text NOT NULL,
  summary     text NOT NULL,
  state       text NOT NULL CHECK (state IN ('pending', 'allowed', 'denied', 'expired')),
  created_at  timestamptz NOT NULL,
  deadline    timestamptz NOT NULL,
  answered_at timestamptz
);
CREATE INDEX approvals_pending ON approvals (user_id) WHERE state = 'pending';

ALTER TABLE workers DROP CONSTRAINT workers_state_check;
ALTER TABLE workers ADD CONSTRAINT workers_state_check CHECK (state IN ('starting', 'working', 'waiting_approval', 'idle', 'stopped', 'failed'));

ALTER TABLE launcher_commands DROP CONSTRAINT launcher_commands_kind_check;
ALTER TABLE launcher_commands ADD CONSTRAINT launcher_commands_kind_check CHECK (kind IN ('start', 'stop', 'directive', 'approval'));
