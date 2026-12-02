CREATE TABLE task_stage_reviews (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  submitter_kind TEXT NOT NULL CHECK(submitter_kind IN ('human','agent')),
  submitter_id TEXT NOT NULL,
  submitter_user_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  plan TEXT NOT NULL CHECK(json_valid(plan)),
  initial_plan TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','accepted','returned')),
  revision INTEGER NOT NULL DEFAULT 1,
  submitted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  note TEXT
);
--> statement-breakpoint
CREATE INDEX idx_stage_review_inbox ON task_stage_reviews(project_id, reviewer_id, status, submitted_at);
--> statement-breakpoint
CREATE INDEX idx_stage_review_task ON task_stage_reviews(task_id);
