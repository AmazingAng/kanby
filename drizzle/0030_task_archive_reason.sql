ALTER TABLE tasks ADD COLUMN archive_reason TEXT CHECK (archive_reason IN ('accepted', 'cancelled', 'duplicate', 'unknown'));
--> statement-breakpoint
UPDATE tasks SET archive_reason = 'unknown' WHERE archived_at IS NOT NULL;
