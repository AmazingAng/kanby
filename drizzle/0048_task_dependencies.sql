-- A card can wait for other cards in its project. When every card it waits
-- for is shipped or archived, Kanby hands its turn back (see
-- lib/task-dependencies.ts).
CREATE TABLE task_dependencies (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  blocker_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  PRIMARY KEY (task_id, blocker_task_id)
);
--> statement-breakpoint
CREATE INDEX idx_task_dependencies_blocker ON task_dependencies(blocker_task_id) WHERE resolved_at IS NULL;
