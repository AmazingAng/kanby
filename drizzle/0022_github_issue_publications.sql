CREATE TABLE github_issue_repositories (
  project_id TEXT PRIMARY KEY NOT NULL,
  repository_id TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE github_issue_publications (
  task_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  marker TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  issue_number INTEGER,
  error TEXT
);
--> statement-breakpoint
CREATE INDEX idx_github_issue_publications_due ON github_issue_publications (status, next_attempt_at);
--> statement-breakpoint
CREATE INDEX idx_github_issue_publications_item ON github_issue_publications (project_id, repository_id, issue_number);
