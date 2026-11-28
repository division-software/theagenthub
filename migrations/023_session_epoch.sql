-- Browser sessions are signed cookies with no server-side record. Signing out records a time here, and a cookie
-- issued at or before it no longer counts. Null: no sign-out yet, every unexpired cookie counts.
ALTER TABLE users ADD COLUMN sessions_valid_after timestamptz;
