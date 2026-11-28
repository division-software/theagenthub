-- Handles can now be retired because the user lost repo access.
ALTER TABLE retired_handles DROP CONSTRAINT retired_handles_reason_check;
ALTER TABLE retired_handles ADD CONSTRAINT retired_handles_reason_check CHECK (reason IN ('replaced', 'left', 'revoked'));
CREATE INDEX memberships_stale ON memberships (checked_at) WHERE status = 'active';
