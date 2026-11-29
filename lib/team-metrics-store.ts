import { database } from '@/lib/db';
import {
  calculateTeamMetrics,
  type MetricEvent,
  type AcceptanceSample,
  type MemberEvent,
  type MetricPeriod,
  type MetricState,
} from '@/lib/team-metrics';

export class MetricCapacityError extends Error {}
export async function readTeamMetrics(projectId: string, period: MetricPeriod) {
  const db = database();
  const now = Date.now();
  const coverage = await db
    // The task-state and membership journals share their original baseline.
    .prepare(`SELECT started_at,
      (SELECT started_at FROM delivery_metric_coverage WHERE metric = 'delivery_acceptance') AS acceptance_started_at
      FROM metric_coverage WHERE id=1`)
    .first<{ started_at: number; acceptance_started_at: number | null }>();
  if (!coverage) throw new Error('Metric collection baseline is missing');
  // One SQLite read snapshot for both histories. Never silently truncate a report.
  const result = await db
    .prepare(`
    SELECT 'task' AS category, sequence, task_id AS entity, occurred_at, kind, state, NULL AS name, NULL AS active
    FROM task_metric_events WHERE project_id=? AND occurred_at<?
    UNION ALL
    SELECT 'member' AS category, sequence, user_id AS entity, occurred_at, NULL AS kind, NULL AS state, name, active
    FROM member_metric_events WHERE project_id=? AND occurred_at<?
    UNION ALL
    SELECT 'acceptance' AS category, 0 AS sequence, approved.task_id AS entity, approved.created_at AS occurred_at,
      NULL AS kind, NULL AS state, NULL AS name, submitted.created_at AS active
    FROM task_events approved JOIN task_events submitted
      ON submitted.id = json_extract(approved.metadata, '$.submissionId')
      AND submitted.project_id = approved.project_id AND submitted.task_id = approved.task_id
    WHERE approved.project_id=? AND approved.kind='submission.accepted' AND approved.source='user'
      AND submitted.kind='submission.submitted' AND approved.created_at BETWEEN ? AND ?
    ORDER BY occurred_at, sequence LIMIT 50001
  `)
    .bind(
      projectId,
      Math.min(now, period.end),
      projectId,
      Math.min(now, period.end),
      projectId,
      period.start,
      Math.min(now, period.end) - 1,
    )
    .all<{
      category: string;
      sequence: number;
      entity: string;
      occurred_at: number;
      kind: string;
      state: string;
      name: string;
      active: number;
    }>();
  if (result.results.length > 50000)
    throw new MetricCapacityError(
      'Project history exceeds the report limit; no partial metrics were returned.',
    );
  const events: MetricEvent[] = [],
    members: MemberEvent[] = [],
    acceptances: AcceptanceSample[] = [];
  for (const r of result.results) {
    if (r.category === 'task')
      events.push({
        sequence: r.sequence,
        taskId: r.entity,
        at: r.occurred_at,
        kind: r.kind,
        state: JSON.parse(r.state) as MetricState,
      });
    else if (r.category === 'acceptance')
      acceptances.push({
        taskId: r.entity,
        acceptedAt: r.occurred_at,
        submittedAt: r.active,
      });
    else
      members.push({
        sequence: r.sequence,
        userId: r.entity,
        name: r.name,
        at: r.occurred_at,
        active: Boolean(r.active),
      });
  }
  const report = calculateTeamMetrics({
    period,
    events,
    members,
    acceptances,
    coverageFrom: coverage.started_at,
    now,
  });
  return {
    ...report,
    metricCoverage: {
      taskStatus: report.coverage.from,
      teamMembership: report.coverage.from,
      deliveryAcceptance: coverage.acceptance_started_at,
    },
  };
}
