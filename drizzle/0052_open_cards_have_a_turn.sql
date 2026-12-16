-- An open card always has someone for its next step. Finishing a card clears
-- its turn (0039); reopening or restoring it hands the turn to its first
-- owner, or to the project owner when that owner has left the project.
CREATE TRIGGER IF NOT EXISTS task_reopened_turn
AFTER UPDATE OF status, archived_at ON tasks
WHEN NEW.status <> 'shipped' AND NEW.archived_at IS NULL AND NEW.turn_kind IS NULL
  AND (OLD.status = 'shipped' OR OLD.archived_at IS NOT NULL)
BEGIN
  UPDATE tasks SET turn_kind = 'member',
    turn_user_id = COALESCE(
      (SELECT pm.user_id FROM project_members pm
        WHERE pm.project_id = NEW.project_id AND pm.user_id = NEW.owner_id),
      (SELECT p.owner_id FROM projects p JOIN project_members pm
        ON pm.project_id = p.id AND pm.user_id = p.owner_id WHERE p.id = NEW.project_id)),
    turn_token_id = NULL, turn_reason = 'developing', turn_note = NULL,
    turn_since = NEW.updated_at
  WHERE id = NEW.id AND turn_kind IS NULL AND turn_reason IS NULL
    AND NOT EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = NEW.id AND s.status = 'pending')
    AND COALESCE(
      (SELECT pm.user_id FROM project_members pm
        WHERE pm.project_id = NEW.project_id AND pm.user_id = NEW.owner_id),
      (SELECT p.owner_id FROM projects p JOIN project_members pm
        ON pm.project_id = p.id AND pm.user_id = p.owner_id WHERE p.id = NEW.project_id)) IS NOT NULL;
END;
--> statement-breakpoint
-- Backfill open cards left without a turn by older versions (cards created
-- before the default first turn, or cleared by hand) the same way, without
-- a notification.
UPDATE tasks SET turn_kind = 'member',
  turn_user_id = COALESCE(
    (SELECT pm.user_id FROM project_members pm
      WHERE pm.project_id = tasks.project_id AND pm.user_id = tasks.owner_id),
    (SELECT p.owner_id FROM projects p JOIN project_members pm
      ON pm.project_id = p.id AND pm.user_id = p.owner_id WHERE p.id = tasks.project_id)),
  turn_token_id = NULL, turn_reason = 'developing', turn_note = NULL,
  turn_since = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE turn_kind IS NULL AND turn_reason IS NULL AND status <> 'shipped' AND archived_at IS NULL
  -- A pending delivery belongs to its acceptor; leave it to the submission flow.
  AND NOT EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = tasks.id AND s.status = 'pending')
  AND COALESCE(
    (SELECT pm.user_id FROM project_members pm
      WHERE pm.project_id = tasks.project_id AND pm.user_id = tasks.owner_id),
    (SELECT p.owner_id FROM projects p JOIN project_members pm
      ON pm.project_id = p.id AND pm.user_id = p.owner_id WHERE p.id = tasks.project_id)) IS NOT NULL;
