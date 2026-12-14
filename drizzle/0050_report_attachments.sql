ALTER TABLE task_attachments ADD COLUMN purpose TEXT NOT NULL DEFAULT 'file'
  CHECK (purpose IN ('file', 'report'));
--> statement-breakpoint
CREATE INDEX idx_task_attachments_reports ON task_attachments (task_id, purpose, file_name, created_at);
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
      FROM (SELECT id FROM task_attachments WHERE task_id = t.id AND purpose = 'file' ORDER BY id))),
    'evidence', json((SELECT json_group_array(value)
      FROM (SELECT value FROM task_delivery_evidence WHERE task_id = t.id ORDER BY value)))
  ), CASE WHEN EXISTS (
    SELECT 1 FROM task_acceptance_items WHERE project_id = t.project_id AND task_id = t.id AND verifier IN ('agent', 'ci')
  ) THEN json_object('checks', json((SELECT json_group_array(json_array(id, completed, evidence, ci_head_sha))
    FROM (SELECT id, completed, evidence, ci_head_sha FROM task_acceptance_items
      WHERE project_id = t.project_id AND task_id = t.id AND verifier IN ('agent', 'ci') ORDER BY id))))
  ELSE '{}' END) AS snapshot
FROM tasks t;
