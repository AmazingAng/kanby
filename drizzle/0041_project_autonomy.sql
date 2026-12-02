-- How much a project lets its agents do without a human:
--   supervised  only humans accept deliveries and archive cards (the old rule)
--   peer        an agent may accept another agent's delivery and archive cards
--   autonomous  as peer, and a fully verified delivery is accepted on submit
-- Existing projects keep the old rule; new projects start at peer.
ALTER TABLE projects ADD COLUMN autonomy TEXT NOT NULL DEFAULT 'peer'
  CHECK(autonomy IN ('supervised','peer','autonomous'));
--> statement-breakpoint
UPDATE projects SET autonomy = 'supervised';
--> statement-breakpoint
-- A delivery may be submitted to an agent. acceptor_user_id then holds that
-- agent's sponsor, who may always decide it as well.
ALTER TABLE task_submissions ADD COLUMN acceptor_agent_id TEXT;
