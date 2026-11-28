-- Wakes a person's orchestrator event streams (MCP events/stream) on every hub instance when a worker event is
-- logged. Rides the same channel as new messages: the payload is worker:<user id>, and listeners re-read the log.
CREATE FUNCTION agenthub_notify_worker_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('agenthub_changes', 'worker:' || NEW.user_id);
  RETURN NULL;
END;
$$;

CREATE TRIGGER worker_events_notify AFTER INSERT ON worker_events
  FOR EACH ROW EXECUTE FUNCTION agenthub_notify_worker_event();
