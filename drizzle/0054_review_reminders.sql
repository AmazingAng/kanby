-- Per-member settings for repeated acceptance reminders. Times are minutes
-- after midnight Beijing time (UTC+8); start > end means the window spans
-- midnight. No row means the defaults: quiet 23:30-13:30, not snoozed.
CREATE TABLE review_reminder_preferences (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quiet_enabled INTEGER NOT NULL DEFAULT 1 CHECK (quiet_enabled IN (0, 1)),
  quiet_start INTEGER NOT NULL DEFAULT 1410 CHECK (quiet_start BETWEEN 0 AND 1439),
  quiet_end INTEGER NOT NULL DEFAULT 810 CHECK (quiet_end BETWEEN 0 AND 1439),
  snoozed_until INTEGER,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
-- One row per reminder slot: the primary key is the idempotency key, so a
-- re-run or retried tick never sends the same slot twice. A row is claimed
-- before sending and never resent after an ambiguous outcome.
CREATE TABLE review_reminders (
  id TEXT PRIMARY KEY NOT NULL,
  submission_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  recipient_user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review', 'resubmit', 'owner')),
  slot TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_review_reminders_submission ON review_reminders (submission_id);
