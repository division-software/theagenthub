-- Feedback sent from the dashboard's form.
ALTER TABLE feedback DROP CONSTRAINT IF EXISTS feedback_via_check;
ALTER TABLE feedback ADD CONSTRAINT feedback_via_check CHECK (via IN ('agent', 'orchestrator', 'cli', 'dashboard'));
