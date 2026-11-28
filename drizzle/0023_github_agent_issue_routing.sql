CREATE TABLE github_agent_issue_routing (
  project_id TEXT PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE github_issue_publications ADD COLUMN route_token_id TEXT;
