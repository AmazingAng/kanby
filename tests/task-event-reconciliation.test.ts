import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { listTaskActivity } from '@/lib/task-activity';
import { reconcileTaskEvents } from '@/lib/task-event-reconciliation';
import { readTeamMetrics } from '@/lib/team-metrics-store';
import {
  applyMigrationFile,
  applyMigrations,
  TestD1Database,
} from './support/d1';
import {
  configureEnvironment,
  seedAgentToken,
  seedProject,
  seedTask,
} from './support/fixtures';

const projectId = 'project-1';
const taskId = 'task-00000001';
const tokenId = '212a52eb-f680-4372-b9a8-7a0f4e81a4bee';
let db: TestD1Database;

beforeEach(() => {
  db = new TestD1Database();
  applyMigrations(db, 31);
  configureEnvironment(db);
  seedProject(db);
  seedTask(db);
  seedAgentToken(db, tokenId, 's'.repeat(48), 'codex');
});
afterEach(() => db.close());

function upgrade() {
  db.exec(readFileSync('drizzle/0032_task_event_outbox.sql', 'utf8'));
  applyMigrationFile(db, '0040_agents.sql');
  applyMigrationFile(db, '0041_project_autonomy.sql');
}

it('repairs missing Agent history in bounded batches, keeping existing and coalesced activity', async () => {
  const insert = db.sqlite.prepare(`INSERT INTO task_agent_updates
    (id, project_id, task_id, token_id, kind, message, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insert.run(
    'duplicate',
    projectId,
    taskId,
    tokenId,
    'progress',
    'Already present',
    1,
  );
  db.sqlite
    .prepare(`INSERT INTO task_events (id, project_id, task_id, source, kind, actor_id, actor_name, summary, body, metadata, created_at)
    VALUES ('existing', ?, ?, 'agent', 'agent.progress', ?, 'codex', 'Existing', 'Already present', '{"message":"Already present"}', 1)`)
    .run(projectId, taskId, tokenId);
  insert.run(
    'coalesced',
    projectId,
    taskId,
    tokenId,
    'heartbeat',
    'Heartbeat',
    2,
  );
  insert.run(
    'orphaned',
    projectId,
    'deleted',
    tokenId,
    'updated',
    'Deleted task',
    3,
  );
  for (let i = 0; i < 101; i++)
    insert.run(
      `missing-${i}`,
      projectId,
      taskId,
      tokenId,
      'progress',
      `Progress ${i}`,
      4 + i,
    );
  upgrade();

  const journal = () =>
    db.sqlite
      .prepare(
        'SELECT disposition, COUNT(*) AS count FROM task_event_reconciliation_log GROUP BY disposition ORDER BY disposition',
      )
      .all();
  await reconcileTaskEvents();
  expect(journal()[0]).toEqual({ disposition: 'backfilled', count: 97 });
  await reconcileTaskEvents();
  await reconcileTaskEvents();
  expect(journal()).toEqual([
    { disposition: 'backfilled', count: 101 },
    { disposition: 'coalesced', count: 1 },
    { disposition: 'existing', count: 1 },
    { disposition: 'orphaned', count: 1 },
  ]);
  expect(
    (await listTaskActivity({ projectId, taskId, limit: 1 })).events[0],
  ).toMatchObject({
    id: 'legacy-agent:missing-100',
    correlationId: 'legacy-agent:missing-100',
    version: 1,
    projectId,
    kind: 'agent.progress',
    body: 'Progress 100',
    actor: { name: 'codex' },
  });
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS count FROM task_events').get(),
  ).toEqual({ count: 102 });
  expect(db.sqlite.prepare('SELECT * FROM task_event_outbox').all()).toEqual(
    [],
  );
});

it('reports independent delivery coverage and preserves the task metric baseline', async () => {
  db.sqlite.exec('UPDATE metric_coverage SET started_at=200 WHERE id=1');
  db.sqlite
    .prepare(`INSERT INTO task_events (id, project_id, task_id, source, kind, actor_name, summary, created_at)
    VALUES ('submission', ?, ?, 'agent', 'submission.submitted', 'Agent', 'Submitted', 300)`)
    .run(projectId, taskId);
  upgrade();
  const report = await readTeamMetrics(projectId, {
    start: 100,
    end: 400,
    timeZone: 'UTC',
    from: '1970-01-01',
    to: '1970-01-01',
  });
  expect(report.metricCoverage).toEqual({
    taskStatus: 200,
    teamMembership: 200,
    deliveryAcceptance: 300,
  });
  expect(report.coverage).toMatchObject({ from: 200, complete: false });
});
