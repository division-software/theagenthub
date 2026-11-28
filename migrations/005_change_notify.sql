-- Signals "something new in this project" to every hub instance, for streaming inboxes.
-- The payload is only the project key; listeners re-read the inbox themselves.
-- NOTIFY is sent at commit, and repeats within one transaction are folded together.

CREATE FUNCTION agenthub_notify_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('agenthub_changes', NEW.project_key);
  RETURN NULL;
END;
$$;

CREATE TRIGGER messages_notify_change AFTER INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION agenthub_notify_change();

CREATE TRIGGER events_notify_change AFTER INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION agenthub_notify_change();
