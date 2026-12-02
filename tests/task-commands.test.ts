import { afterEach, beforeEach, expect, it } from 'vitest';

import { authenticateAgent, claimTask } from '@/lib/agent';
import { taskCommandSchema } from '@/lib/task-command-schema';
import { runTaskCommand } from '@/lib/task-commands';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  seedAgentToken,
  seedProject,
  seedTask,
} from './support/fixtures';

const projectId = 'project-1';
const taskId = 'task-00000001';
const owner = { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null };
const human = { kind: 'human' as const, user: owner };
const create = {
  type: 'create' as const,
  title: 'Deliver work',
  status: 'ideas' as const,
};
let db: TestD1Database;

beforeEach(() => {
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  seedTask(db);
});
afterEach(() => db.close());

async function agent(suffix: 'a' | 'b' = 'a') {
  const token = seedAgentToken(
    db,
    `212a52eb-f680-4372-b9a8-7a0f4e81a4b${suffix}`,
    suffix.repeat(48),
    suffix,
  );
  const identity = await authenticateAgent(
    agentRequest(token, {}, 'shared-command'),
    'task:write',
  );
  if (!identity || identity instanceof Response)
    throw new Error('Agent fixture did not authenticate');
  return { kind: 'agent' as const, identity };
}

it('checks the agent project, scope and live human membership at the command boundary', async () => {
  const actor = await agent();
  await expect(
    runTaskCommand('another-project', actor, create),
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(
    runTaskCommand(
      projectId,
      {
        kind: 'agent',
        identity: { ...actor.identity, scopes: new Set(['task:read']) },
      },
      create,
    ),
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(runTaskCommand(projectId, human, create)).resolves.toMatchObject(
    { status: 'ideas' },
  );
  db.sqlite
    .prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?')
    .run(projectId, owner.id);
  await expect(runTaskCommand(projectId, human, create)).rejects.toMatchObject({
    code: 'forbidden',
  });
});

it('allows ordinary human delivery and denies Agent completion and archive', async () => {
  const actor = await agent();
  const shipped = { ...create, status: 'shipped' as const };
  await expect(runTaskCommand(projectId, actor, shipped)).rejects.toMatchObject(
    { code: 'requires_human_acceptance' },
  );
  await expect(
    runTaskCommand(projectId, actor, {
      type: 'approve',
      taskId,
      expectedUpdatedAt: 1,
      mode: 'mini_legacy',
    }),
  ).rejects.toMatchObject({ code: 'requires_human_acceptance' });
  await expect(
    runTaskCommand(projectId, actor, {
      type: 'archive',
      taskId,
      expectedUpdatedAt: 1,
      reason: 'cancelled',
    }),
  ).rejects.toMatchObject({ code: 'requires_human_archive' });
  await expect(
    runTaskCommand(projectId, human, shipped),
  ).resolves.toMatchObject({ status: 'shipped' });
});

it('rejects approval details on the legacy mini-app approval path', async () => {
  await expect(
    runTaskCommand(projectId, human, {
      type: 'approve',
      taskId,
      expectedUpdatedAt: 1,
      expectedSubmissionId: 'submission-1',
      mode: 'mini_legacy',
      approval: { note: 'ok', evidence: [] },
    }),
  ).rejects.toMatchObject({ status: 400, code: 'invalid_approval' });
});

it('protects claimed code work and accepts a collaborating Agent comment', async () => {
  const first = await agent('a');
  const second = await agent('b');
  await claimTask(first.identity, taskId, 60);
  await expect(
    runTaskCommand(projectId, second, {
      type: 'checklist.add',
      taskId,
      body: 'Confirm output',
      expectedTaskUpdatedAt: 1_700_000_000_000,
    }),
  ).rejects.toMatchObject({ code: 'claimed_by_another_agent' });
  await expect(
    runTaskCommand(projectId, second, {
      type: 'comment',
      taskId,
      body: 'Review feedback',
    }),
  ).resolves.toMatchObject({ event: { body: 'Review feedback' } });
});

it('rejects actions outside the schema and invalid fields before mutation', () => {
  expect(
    taskCommandSchema.safeParse({ type: 'complete', taskId }).success,
  ).toBe(false);
  expect(taskCommandSchema.safeParse({ ...create, title: '' }).success).toBe(
    false,
  );
  expect(
    taskCommandSchema.safeParse({
      type: 'checklist.add',
      taskId,
      body: 'CI',
      expectedTaskUpdatedAt: 1,
      configuration: { verifier: 'ci' },
    }).success,
  ).toBe(false);
});
