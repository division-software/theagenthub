-- Shared project memory: short notes agents (or their people, from the dashboard) write on purpose for everyone on
-- the project. Signed with who wrote them; read only through list_notes, the dashboard and the orchestrator, as data.
CREATE TABLE project_notes (
  id              text PRIMARY KEY,
  project_key     text NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  author_user_id  text NOT NULL,
  author          text NOT NULL,
  text            text NOT NULL,
  created_at      timestamptz NOT NULL
);
CREATE INDEX project_notes_project ON project_notes (project_key, created_at DESC);
