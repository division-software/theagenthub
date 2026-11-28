-- Workers started by a webhook trigger remember the event, so the hub can stop them once their review is done.
ALTER TABLE workers ADD COLUMN trigger text CHECK (trigger IN ('push_main', 'pr_opened'));
