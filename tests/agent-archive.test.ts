import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PATCH } from '@/app/api/v1/tasks/route';
import { listTasks } from '@/lib/db';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  seedAgentToken,
  seedProject,
  seedTask,
} from './support/fixtures';

describe('Agent task archive API', () => {
  let database: TestD1Database;
  let token: string;

  beforeEach(() => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    seedProject(database);
    token = seedAgentToken(
      database,
      '55555555-5555-4555-8555-555555555555',
      'c'.repeat(48),
      'Alice / Codex',
    );
  });

  afterEach(() => database.close());

  it('rejects archive from an Agent Token even if the token owner owns the project', async () => {
    const task = seedTask(database);
    const response = await PATCH(
      agentRequest(
        token,
        { id: task.id, action: 'archive', reason: 'cancelled' },
        'archive-active-task',
      ),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'requires_human_archive' },
    });
    expect((await listTasks('project-1'))[0]?.id).toBe(task.id);
    expect(await listTasks('project-1', true)).toHaveLength(0);
  });

  it('keeps the active claim and activity intact when the old endpoint is retried', async () => {
    const task = seedTask(database);
    expect(
      (
        await PATCH(
          agentRequest(
            token,
            { id: task.id, action: 'claim', leaseMinutes: 15 },
            'claim-before-archive',
          ),
        )
      ).status,
    ).toBe(200);
    const request = () =>
      agentRequest(
        token,
        { id: task.id, action: 'archive' },
        'retired-archive-write',
      );
    const first = await PATCH(request());
    const second = await PATCH(request());
    expect(first.status).toBe(403);
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual(await first.json());
    expect(
      database.sqlite
        .prepare(
          'SELECT COUNT(*) AS count FROM task_agent_claims WHERE task_id = ?',
        )
        .get(task.id),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM task_events WHERE task_id = ? AND kind = 'task.archived'",
        )
        .get(task.id),
    ).toEqual({ count: 0 });
    expect(await listTasks('project-1', true)).toHaveLength(0);
  });
});
