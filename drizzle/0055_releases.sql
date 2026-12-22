-- Which commit each environment is running, as reported by the project's
-- release script, and the first release that carried each merged PR. Cards
-- read these to show whether a delivery PR is live. Additive only.
CREATE TABLE project_releases (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  released_at INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  agent_id TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_project_releases_commit ON project_releases (project_id, repository_id, environment, commit_sha);
--> statement-breakpoint
CREATE INDEX idx_project_releases_latest ON project_releases (project_id, repository_id, environment, released_at);
--> statement-breakpoint
CREATE TABLE github_released_items (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL,
  item_number INTEGER NOT NULL,
  environment TEXT NOT NULL,
  release_id TEXT NOT NULL REFERENCES project_releases(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, repository_id, item_number, environment)
);
