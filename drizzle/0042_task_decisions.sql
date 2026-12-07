-- A question an agent puts to a person, with the options it sees. Answering
-- it hands the turn back to the agent that asked.
CREATE TABLE task_decisions (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  asker_agent_id TEXT NOT NULL,
  target_user_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(options)),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','answered','cancelled')),
  answer TEXT,
  answered_by TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
--> statement-breakpoint
CREATE INDEX idx_task_decisions_target ON task_decisions(project_id, target_user_id, status);
--> statement-breakpoint
CREATE INDEX idx_task_decisions_task ON task_decisions(task_id, status);
--> statement-breakpoint
-- A finished card has nothing left to decide.
CREATE TRIGGER task_finished_cancel_decisions
AFTER UPDATE OF status, archived_at ON tasks
WHEN (NEW.status = 'shipped' AND OLD.status <> 'shipped')
  OR (NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL)
BEGIN
  UPDATE task_decisions SET status = 'cancelled', answered_at = NEW.updated_at
    WHERE task_id = NEW.id AND status = 'open';
END;
