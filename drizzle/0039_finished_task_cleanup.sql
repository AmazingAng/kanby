-- When a card ships or is archived, nobody holds it any more: drop agent
-- claims, answer its open mentions and clear whose turn it is, whichever
-- path (approval, drag, editor, mini program, archive) made the change.
CREATE TRIGGER IF NOT EXISTS task_finished_cleanup
AFTER UPDATE OF status, archived_at ON tasks
WHEN (NEW.status = 'shipped' AND OLD.status <> 'shipped')
  OR (NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL)
BEGIN
  DELETE FROM task_agent_claims WHERE task_id = NEW.id AND project_id = NEW.project_id;
  UPDATE task_mentions SET resolved_at = NEW.updated_at
    WHERE task_id = NEW.id AND project_id = NEW.project_id AND resolved_at IS NULL;
  UPDATE tasks SET turn_kind = NULL, turn_user_id = NULL, turn_token_id = NULL,
    turn_reason = NULL, turn_note = NULL, turn_since = NULL
    WHERE id = NEW.id AND turn_kind IS NOT NULL;
END;
