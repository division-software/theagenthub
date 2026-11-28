-- CLI sign-ins (token families) whose exchanged launcher credential the person disconnected: they may not be
-- exchanged for a launcher credential again. A browser sign-in of the launcher, or a new CLI sign-in, still works.
CREATE TABLE launcher_exchange_blocks (
  cli_family_id text PRIMARY KEY,
  blocked_at    timestamptz NOT NULL
);
