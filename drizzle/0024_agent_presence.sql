CREATE INDEX IF NOT EXISTS idx_interaction_sessions_active_task
ON interaction_sessions (project_id, task_id, updated_at DESC, id)
WHERE ended_at IS NULL AND task_id IS NOT NULL;
