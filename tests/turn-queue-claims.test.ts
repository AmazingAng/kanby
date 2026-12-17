import { beforeEach, expect, it } from 'vitest';

import { listTurnQueue } from '@/lib/turns';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedAgentToken,
  seedProject,
  seedTask,
} from './support/fixtures';

const tokenId = '31111111-1111-4111-8111-111111111111';
let db: TestD1Database;

beforeEach(() => {
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  seedAgentToken(db, tokenId, 'secret', 'claude-code');
  for (const id of ['task-a', 'task-b']) {
    seedTask(db, { id });
    db.sqlite
      .prepare(
        "UPDATE tasks SET turn_kind='member', turn_user_id='user-1', turn_reason='developing', turn_since=1 WHERE id=?",
      )
      .run(id);
  }
});

function claim(expiresAt: number) {
  db.sqlite
    .prepare(
      `INSERT INTO task_agent_claims (task_id, project_id, token_id, agent_name, lease_expires_at, created_at, updated_at)
       VALUES ('task-a', 'project-1', ?, 'claude-code', ?, 1, 1)`,
    )
    .run(tokenId, expiresAt);
}

it('names the agent holding a live claim on a turn card', async () => {
  claim(Date.now() + 60_000);
  const queue = await listTurnQueue({
    projectId: 'project-1',
    userId: 'user-1',
  });
  expect(
    Object.fromEntries(queue.map((item) => [item.taskId, item.claimedBy])),
  ).toEqual({ 'task-a': 'Alice 的 claude-code', 'task-b': null });
});

it('ignores an expired claim', async () => {
  claim(Date.now() - 1);
  const queue = await listTurnQueue({
    projectId: 'project-1',
    userId: 'user-1',
  });
  expect(queue.every((item) => item.claimedBy === null)).toBe(true);
});
