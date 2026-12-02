-- Agents become first-class identities. A token is only a credential of an
-- agent. Every existing token becomes one agent with the same id, so every
-- *_token_id column already written keeps pointing at the right identity.
CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  sponsor_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','retired')),
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  retired_at INTEGER
);
--> statement-breakpoint
CREATE INDEX idx_agents_project ON agents(project_id, status);
--> statement-breakpoint
CREATE INDEX idx_agents_sponsor ON agents(project_id, sponsor_user_id, status);
--> statement-breakpoint
INSERT INTO agents (id, project_id, sponsor_user_id, name, description, status, created_at, last_seen_at, retired_at)
SELECT id, project_id, user_id, name, '',
       CASE WHEN revoked_at IS NULL THEN 'active' ELSE 'retired' END,
       created_at, last_used_at, revoked_at
FROM agent_tokens;
--> statement-breakpoint
ALTER TABLE agent_tokens ADD COLUMN agent_id TEXT;
--> statement-breakpoint
UPDATE agent_tokens SET agent_id = id;
--> statement-breakpoint
CREATE INDEX idx_agent_tokens_agent ON agent_tokens(agent_id, revoked_at);
--> statement-breakpoint
-- Writers that insert a bare token (older code paths, fixtures) still get an
-- agent of their own.
CREATE TRIGGER agent_tokens_default_agent
AFTER INSERT ON agent_tokens
WHEN NEW.agent_id IS NULL
BEGIN
  INSERT OR IGNORE INTO agents (id, project_id, sponsor_user_id, name, description, status, created_at, last_seen_at, retired_at)
  VALUES (NEW.id, NEW.project_id, NEW.user_id, NEW.name, '',
          CASE WHEN NEW.revoked_at IS NULL THEN 'active' ELSE 'retired' END,
          NEW.created_at, NULL, NEW.revoked_at);
  UPDATE agent_tokens SET agent_id = NEW.id WHERE id = NEW.id;
END;
