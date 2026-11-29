ALTER TABLE task_events ADD COLUMN event_version INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE task_events ADD COLUMN correlation_id TEXT;
--> statement-breakpoint
ALTER TABLE task_events ADD COLUMN legacy_agent_update_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX idx_task_events_agent_update ON task_events (legacy_agent_update_id);
--> statement-breakpoint
CREATE TABLE task_event_outbox (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES task_events(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  review_guard INTEGER NOT NULL DEFAULT 0 CONSTRAINT task_event_outbox_review_guard CHECK (review_guard IN (0, 1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_task_event_outbox_due ON task_event_outbox (next_attempt_at);
--> statement-breakpoint
CREATE TABLE task_event_reconciliation (
  source TEXT PRIMARY KEY NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO task_event_reconciliation (source) VALUES ('agent_updates');
--> statement-breakpoint
CREATE TABLE task_event_reconciliation_log (
  source_id TEXT PRIMARY KEY NOT NULL,
  disposition TEXT NOT NULL CONSTRAINT task_event_reconciliation_disposition CHECK (disposition IN ('existing', 'backfilled', 'coalesced', 'orphaned'))
);
--> statement-breakpoint
CREATE TABLE delivery_metric_coverage (
  metric TEXT PRIMARY KEY NOT NULL,
  started_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO delivery_metric_coverage (metric, started_at)
SELECT 'delivery_acceptance', COALESCE(MIN(created_at), CAST(strftime('%s','now') AS INTEGER) * 1000)
FROM task_events WHERE kind = 'submission.submitted';
