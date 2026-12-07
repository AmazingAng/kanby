import { openingStateCtes } from '@/lib/metric-opening-state';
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
    WITH RECURSIVE bounds(project,opening,cutoff) AS (VALUES(?,?,?)),
    ${openingStateCtes}
    SELECT 'task' AS category,t.first_sequence AS sequence,t.task_id AS entity,t.first_at AS occurred_at,
      'baseline' AS kind,t.state,NULL AS name,NULL AS active,c.started_at AS cycle_start
    FROM opening_tasks t LEFT JOIN opening_cycles c ON c.task_id=t.task_id
    UNION ALL
    SELECT 'member',e.sequence,e.user_id,e.occurred_at,NULL,NULL,e.name,e.active,NULL
    FROM member_keys k JOIN member_metric_events e ON e.sequence=(
      SELECT sequence FROM member_metric_events WHERE project_id=(SELECT project FROM bounds) AND user_id=k.id AND occurred_at<(SELECT opening FROM bounds)
      ORDER BY occurred_at DESC,sequence DESC LIMIT 1)
    UNION ALL
    SELECT 'task',sequence,task_id,occurred_at,kind,state,NULL,NULL,NULL
    FROM task_metric_events WHERE project_id=(SELECT project FROM bounds) AND occurred_at>=(SELECT opening FROM bounds) AND occurred_at<(SELECT cutoff FROM bounds)
    UNION ALL
    SELECT 'member',sequence,user_id,occurred_at,NULL,NULL,name,active,NULL
    FROM member_metric_events WHERE project_id=(SELECT project FROM bounds) AND occurred_at>=(SELECT opening FROM bounds) AND occurred_at<(SELECT cutoff FROM bounds)
    UNION ALL
    SELECT 'acceptance' AS category, 0 AS sequence, approved.task_id AS entity, approved.created_at AS occurred_at,
      NULL AS kind, NULL AS state, NULL AS name, submitted.created_at AS active,NULL
    FROM task_events approved JOIN task_events submitted
      ON submitted.id = json_extract(approved.metadata, '$.submissionId')
      AND submitted.project_id = approved.project_id AND submitted.task_id = approved.task_id
    WHERE approved.project_id=(SELECT project FROM bounds) AND approved.kind='submission.accepted' AND approved.source='user'
      AND submitted.kind='submission.submitted' AND approved.created_at>=(SELECT opening FROM bounds) AND approved.created_at<(SELECT cutoff FROM bounds)
    ORDER BY occurred_at, sequence LIMIT 50001
  `)
    .bind(
      projectId,
      Math.min(period.start, now, period.end),
      Math.min(now, period.end),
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
      cycle_start: number | null;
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
        cycleStartedAt: r.cycle_start,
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
