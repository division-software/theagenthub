-- A message handed to somebody else (its agent left, or its claimer declined it) takes a new seq, so it's new to whoever
-- gets it now. That signals the project like a new message does; other changes to a message don't.
CREATE TRIGGER messages_notify_reoffer AFTER UPDATE OF seq ON messages
  FOR EACH ROW EXECUTE FUNCTION agenthub_notify_change();
