CREATE TABLE weixin_report_preferences (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  daily INTEGER NOT NULL CHECK (daily IN (0, 1)),
  weekly INTEGER NOT NULL CHECK (weekly IN (0, 1)),
  last_day TEXT,
  last_status TEXT CHECK (last_status IN ('sending', 'sent', 'failed')),
  PRIMARY KEY (project_id, user_id)
);
