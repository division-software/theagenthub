-- Folder sessions: a worker may run in a folder outside any hub project.
ALTER TABLE workers ALTER COLUMN project_key DROP NOT NULL;
ALTER TABLE workers ADD COLUMN folder text;
ALTER TABLE directives ALTER COLUMN project_key DROP NOT NULL;
