-- The hub's operator can remove an agent, or a whole project, from the admin panel. A removed agent's handle
-- stops working with its own error, so its session knows to join again rather than retry.
ALTER TABLE retired_handles DROP CONSTRAINT retired_handles_reason_check;
ALTER TABLE retired_handles ADD CONSTRAINT retired_handles_reason_check CHECK (reason IN ('replaced', 'left', 'revoked', 'removed'));
CREATE INDEX workers_project ON workers (project_key);
