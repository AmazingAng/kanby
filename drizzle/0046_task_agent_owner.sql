-- The agent that is responsible for a card over time. A claim is a short
-- lease that keeps two agents from editing at once; the owner stays when the
-- lease ends. Claiming an unowned card makes the claiming agent its owner.
ALTER TABLE tasks ADD COLUMN agent_id TEXT;
--> statement-breakpoint
CREATE INDEX idx_tasks_project_agent ON tasks(project_id, agent_id);
--> statement-breakpoint
-- Cards that an agent holds a claim on today start out owned by it.
UPDATE tasks SET agent_id = (
  SELECT c.token_id FROM task_agent_claims c
  JOIN agents a ON a.id = c.token_id AND a.project_id = c.project_id
  WHERE c.task_id = tasks.id AND c.project_id = tasks.project_id AND a.status <> 'retired'
)
WHERE agent_id IS NULL AND archived_at IS NULL AND status <> 'shipped';
--> statement-breakpoint
-- A retired agent owns nothing; its cards become unowned.
CREATE TRIGGER agent_retired_release_tasks
AFTER UPDATE OF status ON agents
WHEN NEW.status = 'retired' AND OLD.status <> 'retired'
BEGIN
  UPDATE tasks SET agent_id = NULL
    WHERE project_id = NEW.project_id AND agent_id = NEW.id;
END;
