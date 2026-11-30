DROP VIEW task_delivery_inputs;
--> statement-breakpoint
CREATE VIEW task_delivery_inputs AS
SELECT t.id AS task_id,
  json_patch(json_object(
    'pullRequests', json((SELECT json_group_array(json_array(repository_id, item_number, head_sha))
      FROM (SELECT repository_id, item_number, head_sha FROM github_task_links
        WHERE task_id = t.id AND kind = 'pull_request' ORDER BY repository_id, item_number))),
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
-- Preserve the submitted contents if an older SQLite build encoded arrays as text.
UPDATE task_submissions
SET snapshot = json_replace(snapshot,
  '$.pullRequests', json(json_extract(snapshot, '$.pullRequests')),
  '$.attachments', json(json_extract(snapshot, '$.attachments')),
  '$.evidence', json(json_extract(snapshot, '$.evidence')),
  '$.checks', json(json_extract(snapshot, '$.checks'))
)
WHERE json_type(snapshot, '$.pullRequests') = 'text'
   OR json_type(snapshot, '$.attachments') = 'text'
   OR json_type(snapshot, '$.evidence') = 'text'
   OR json_type(snapshot, '$.checks') = 'text';
