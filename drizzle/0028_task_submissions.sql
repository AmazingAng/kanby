ALTER TABLE github_task_links ADD COLUMN head_sha TEXT;
--> statement-breakpoint
ALTER TABLE github_task_links ADD COLUMN head_updated_at INTEGER;
--> statement-breakpoint
CREATE TABLE task_submissions (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  submitter_user_id TEXT NOT NULL,
  submitter_token_id TEXT,
  acceptor_user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'returned')),
  snapshot TEXT,
  evidence TEXT NOT NULL DEFAULT '[]',
  evidence_hash TEXT,
  submitted_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_task_submissions_pending ON task_submissions (status, submitted_at);
--> statement-breakpoint
CREATE TABLE task_delivery_evidence (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  value TEXT NOT NULL,
  PRIMARY KEY (task_id, value)
);
--> statement-breakpoint
CREATE INDEX idx_task_attachments_delivery ON task_attachments (task_id, id);
--> statement-breakpoint
CREATE VIEW task_delivery_inputs AS
SELECT t.id AS task_id,
  json_object(
    'pullRequests', (SELECT json_group_array(json_array(repository_id, item_number, head_sha))
      FROM (SELECT repository_id, item_number, head_sha FROM github_task_links
        WHERE task_id = t.id AND kind = 'pull_request' ORDER BY repository_id, item_number)),
    'attachments', (SELECT json_group_array(id)
      FROM (SELECT id FROM task_attachments WHERE task_id = t.id ORDER BY id)),
    'evidence', (SELECT json_group_array(value)
      FROM (SELECT value FROM task_delivery_evidence WHERE task_id = t.id ORDER BY value))
  ) AS snapshot
FROM tasks t;
--> statement-breakpoint
CREATE TABLE task_submission_outbox (
  event_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_task_submission_outbox_due ON task_submission_outbox (next_attempt_at);
--> statement-breakpoint
INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, submitter_token_id, acceptor_user_id, status, submitted_at)
SELECT t.id, t.project_id, 'historical:' || t.id,
  COALESCE(a.user_id, CASE WHEN e.source = 'user' THEN e.actor_id END, t.owner_id), a.id,
  t.turn_user_id, 'pending', COALESCE(t.turn_since, t.updated_at)
FROM tasks t
LEFT JOIN task_events e ON e.id = (
  SELECT event.id FROM task_events event WHERE event.task_id = t.id AND event.project_id = t.project_id
    AND event.kind = 'turn.changed' AND json_extract(event.metadata, '$.to.reason') = 'awaiting_acceptance'
    AND json_extract(event.metadata, '$.to.userId') = t.turn_user_id
  ORDER BY event.created_at DESC, event.id DESC LIMIT 1
)
LEFT JOIN agent_tokens a ON e.source = 'agent' AND a.id = e.actor_id AND a.project_id = t.project_id
WHERE t.status <> 'shipped' AND t.turn_reason = 'awaiting_acceptance'
  AND t.turn_user_id IS NOT NULL AND t.archived_at IS NULL;
--> statement-breakpoint
UPDATE tasks SET status = 'building', turn_kind = 'member', turn_token_id = NULL
WHERE id IN (SELECT task_id FROM task_submissions)
  AND (status <> 'building' OR turn_kind IS NOT 'member' OR turn_token_id IS NOT NULL);
