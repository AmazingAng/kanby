-- Journal rows already contain full state. These indexes locate each entity's
-- opening snapshot and the start of its unfinished cycle at an arbitrary cutoff.
CREATE INDEX idx_task_metric_asof ON task_metric_events(project_id,task_id,occurred_at,sequence);
--> statement-breakpoint
CREATE INDEX idx_task_metric_cycle_state ON task_metric_events(project_id,task_id,occurred_at,sequence)
WHERE json_extract(state,'$.status') IN ('building','shipped');
--> statement-breakpoint
CREATE INDEX idx_task_metric_nonbuilding ON task_metric_events(project_id,task_id,occurred_at,sequence)
WHERE json_extract(state,'$.status') <> 'building';
--> statement-breakpoint
CREATE INDEX idx_member_metric_asof ON member_metric_events(project_id,user_id,occurred_at,sequence);
