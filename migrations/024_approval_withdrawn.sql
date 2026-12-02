-- A worker can withdraw its permission prompt when it no longer needs the person's answer: the prompt was answered
-- in the Claude app (Remote Control), or its turn ended. The approval closes as withdrawn, and the orchestrator hears
-- of it as an approval_closed event.
ALTER TABLE approvals DROP CONSTRAINT approvals_state_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_state_check CHECK (state IN ('pending', 'allowed', 'denied', 'expired', 'withdrawn'));

ALTER TABLE worker_events DROP CONSTRAINT worker_events_kind_check;
ALTER TABLE worker_events ADD CONSTRAINT worker_events_kind_check CHECK (kind IN ('replied', 'needs_approval', 'stopped', 'failed', 'approval_closed'));
