-- Classification is independent of the delivery revision. No title inference.
ALTER TABLE tasks ADD COLUMN work_type TEXT NOT NULL DEFAULT 'task'
  CHECK (work_type IN ('task','feature','bug','improvement'));
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN priority TEXT CHECK (priority IN ('P0','P1','P2','P3'));
--> statement-breakpoint
CREATE TABLE task_relations (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('fixes','related')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK (task_id <> target_id),
  PRIMARY KEY (task_id, target_id)
);
--> statement-breakpoint
CREATE INDEX idx_task_relations_target ON task_relations(target_id);
--> statement-breakpoint
-- One meaning per pair, even when concurrent requests use opposite directions.
CREATE UNIQUE INDEX idx_task_relations_pair ON task_relations(min(task_id,target_id), max(task_id,target_id));
