ALTER TABLE github_task_links ADD COLUMN delivery_role TEXT NOT NULL DEFAULT 'required'
  CHECK (delivery_role IN ('required', 'reference'));
--> statement-breakpoint
DROP VIEW task_delivery_inputs;
--> statement-breakpoint
CREATE VIEW task_delivery_inputs AS
SELECT t.id AS task_id,
  json_patch(json_object(
    'pullRequests', json((SELECT json_group_array(json_array(repository_id, item_number, head_sha))
      FROM (SELECT repository_id, item_number, head_sha FROM github_task_links
        WHERE task_id = t.id AND kind = 'pull_request' AND delivery_role = 'required' ORDER BY repository_id, item_number))),
    'attachments', json((SELECT json_group_array(id)
      FROM (SELECT id FROM task_attachments WHERE task_id = t.id ORDER BY id))),
    'evidence', json((SELECT json_group_array(value)
      FROM (SELECT value FROM task_delivery_evidence WHERE task_id = t.id ORDER BY value)))
  ), CASE WHEN EXISTS (
    SELECT 1 FROM task_acceptance_items WHERE project_id = t.project_id AND task_id = t.id AND verifier IN ('agent', 'ci')
  ) THEN json_object('checks', json((SELECT json_group_array(json_array(id, completed, evidence, ci_head_sha))
    FROM (SELECT id, completed, evidence, ci_head_sha FROM task_acceptance_items
      WHERE project_id = t.project_id AND task_id = t.id AND verifier IN ('agent', 'ci') ORDER BY id))))
  ELSE '{}' END) AS snapshot
FROM tasks t;
--> statement-breakpoint
DROP TRIGGER reset_acceptance_after_pr_update;
--> statement-breakpoint
DROP TRIGGER reset_acceptance_after_pr_delete;
--> statement-breakpoint
DROP TRIGGER reset_acceptance_after_task_reopens;
--> statement-breakpoint
CREATE TRIGGER reset_acceptance_after_pr_update
AFTER UPDATE OF head_sha, delivery_role ON github_task_links
WHEN OLD.kind = 'pull_request' AND OLD.delivery_role = 'required'
  AND (OLD.head_sha IS NOT NEW.head_sha OR NEW.delivery_role = 'reference')
BEGIN
  UPDATE task_acceptance_items SET completed = 0, evidence = NULL, verified_by = NULL,
    ci_head_sha = NULL, ci_repository_id = NULL, ci_updated_at = NULL, updated_at = MAX(updated_at + 1, NEW.updated_at)
  WHERE project_id = OLD.project_id AND task_id = OLD.task_id AND verifier = 'ci'
    AND ci_repository_id = OLD.repository_id AND ci_head_sha = OLD.head_sha
    AND EXISTS (SELECT 1 FROM tasks WHERE id = OLD.task_id AND status <> 'shipped')
    AND NOT EXISTS (SELECT 1 FROM github_task_links link WHERE link.task_id = OLD.task_id
      AND link.repository_id = OLD.repository_id AND link.kind = 'pull_request' AND link.delivery_role = 'required' AND link.head_sha = OLD.head_sha);
END;
--> statement-breakpoint
CREATE TRIGGER reset_acceptance_after_pr_delete
AFTER DELETE ON github_task_links
WHEN OLD.kind = 'pull_request' AND OLD.delivery_role = 'required' AND OLD.head_sha IS NOT NULL
BEGIN
  UPDATE task_acceptance_items SET completed = 0, evidence = NULL, verified_by = NULL,
    ci_head_sha = NULL, ci_repository_id = NULL, ci_updated_at = NULL, updated_at = updated_at + 1
  WHERE project_id = OLD.project_id AND task_id = OLD.task_id AND verifier = 'ci'
    AND ci_repository_id = OLD.repository_id AND ci_head_sha = OLD.head_sha
    AND EXISTS (SELECT 1 FROM tasks WHERE id = OLD.task_id AND status <> 'shipped')
    AND NOT EXISTS (SELECT 1 FROM github_task_links link WHERE link.task_id = OLD.task_id
      AND link.repository_id = OLD.repository_id AND link.kind = 'pull_request' AND link.delivery_role = 'required' AND link.head_sha = OLD.head_sha);
END;
--> statement-breakpoint
CREATE TRIGGER reset_acceptance_after_task_reopens
AFTER UPDATE OF status ON tasks
WHEN OLD.status = 'shipped' AND NEW.status <> 'shipped'
BEGIN
  UPDATE task_acceptance_items SET completed = 0, evidence = NULL, verified_by = NULL,
    ci_head_sha = NULL, ci_repository_id = NULL, ci_updated_at = NULL, updated_at = MAX(updated_at + 1, NEW.updated_at)
  WHERE project_id = NEW.project_id AND task_id = NEW.id AND verifier = 'ci' AND ci_head_sha IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM github_task_links link WHERE link.task_id = NEW.id
      AND link.repository_id = task_acceptance_items.ci_repository_id
      AND link.kind = 'pull_request' AND link.delivery_role = 'required' AND link.head_sha = task_acceptance_items.ci_head_sha);
END;
