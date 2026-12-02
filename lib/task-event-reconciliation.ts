import { database } from '@/lib/db';
import { recoverySnapshot } from '@/lib/recovery';

const candidateRows = `SELECT u.rowid AS legacy_position, u.*,
  CASE WHEN u.kind IN ('created', 'updated') THEN 'task.' || u.kind ELSE 'agent.' || u.kind END AS event_kind
  FROM task_agent_updates u
  WHERE u.rowid > (SELECT cursor FROM task_event_reconciliation WHERE source = 'agent_updates')
  ORDER BY u.rowid LIMIT 100`;

/** Repair old Agent journals without replaying notifications or changing reporting state. */
export async function reconcileTaskEvents() {
  if (recoverySnapshot()) return;
  const db = database();
  await db.batch([
    db.prepare(`WITH candidates AS (${candidateRows})
      INSERT INTO task_event_reconciliation_log (source_id, disposition)
      SELECT c.id, CASE
        WHEN NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = c.task_id AND t.project_id = c.project_id) THEN 'orphaned'
        WHEN c.kind = 'heartbeat' THEN 'coalesced'
        WHEN EXISTS (SELECT 1 FROM task_events e WHERE e.legacy_agent_update_id = c.id
          OR (e.project_id = c.project_id AND e.task_id = c.task_id AND e.source = 'agent'
              AND e.kind = c.event_kind AND e.actor_id = c.token_id AND e.created_at = c.created_at
              AND (CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.message') END) = c.message))
          THEN 'existing'
        ELSE 'backfilled' END
      FROM candidates c WHERE true ON CONFLICT(source_id) DO NOTHING`),
    db.prepare(`WITH candidates AS (${candidateRows})
      INSERT INTO task_events
      (id, project_id, task_id, source, kind, actor_id, actor_name, actor_login, actor_avatar_url,
       summary, body, metadata, created_at, correlation_id, legacy_agent_update_id)
      SELECT 'legacy-agent:' || c.id, c.project_id, c.task_id, 'agent', c.event_kind, c.token_id,
        COALESCE(a.name, 'Agent'), u.login, u.avatar_url,
        substr(COALESCE(u.name || ' 的 ' || a.name, a.name, 'Agent') || ' 更新了任务', 1, 240),
        CASE WHEN c.kind IN ('progress', 'completed') THEN substr(c.message, 1, 2000) END,
        json_patch(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END,
          json_object('message', c.message)),
        c.created_at, 'legacy-agent:' || c.id, c.id
      FROM candidates c
      JOIN task_event_reconciliation_log l ON l.source_id = c.id AND l.disposition = 'backfilled'
      LEFT JOIN agents a ON a.id = c.token_id AND a.project_id = c.project_id
      LEFT JOIN users u ON u.id = a.sponsor_user_id
      WHERE true ON CONFLICT(legacy_agent_update_id) DO NOTHING`),
    db.prepare(`UPDATE task_event_reconciliation SET cursor = COALESCE(
      (SELECT MAX(legacy_position) FROM (${candidateRows})), cursor)
      WHERE source = 'agent_updates'`),
  ]);
}
