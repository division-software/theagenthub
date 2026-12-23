-- Invites keep the exact username on the code host. Ones from before were stored with every other character as "-",
-- so they still match that spelling; inviting the same name again makes the invite exact.
ALTER TABLE invites ADD COLUMN exact boolean NOT NULL DEFAULT false;
