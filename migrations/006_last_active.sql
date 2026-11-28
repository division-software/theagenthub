-- Presence follows the agent's session: last_seen is the last sign of life from the session
-- (including keepalives), last_active the last time the agent did something.
ALTER TABLE agents ADD COLUMN last_active timestamptz;
