-- A worker's recent activity, as its launcher reported it: the prompts it got, what it said, the tools it
-- used. Short lines, the last 40, paths relative to its worktree. Deleted with the worker.
ALTER TABLE workers ADD COLUMN activity jsonb NOT NULL DEFAULT '[]';
