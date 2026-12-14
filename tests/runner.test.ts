import { afterEach, beforeEach, expect, it } from 'vitest';
import { listTasks } from '@/lib/db';
import { POST } from '@/app/api/v1/runner/route';
import { PATCH } from '@/app/api/v1/tasks/route';
import { answerDecision } from '@/lib/task-decisions';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedProject,
  seedTask,
  seedAgentToken,
  origin,
  agentRequest,
} from './support/fixtures';
const agent = '11111111-1111-4111-8111-111111111111';
let token: string;
let db: TestD1Database;
beforeEach(() => {
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  seedTask(db);
  token = seedAgentToken(db, agent, 'a'.repeat(48), 'builder');
  db.sqlite
    .prepare(
      "UPDATE tasks SET task_number=7,agent_id=?,turn_kind='agent',turn_user_id='user-1',turn_reason='developing',turn_since=123,turn_token_id=?",
    )
    .run(agent, agent);
});
afterEach(() => db.close());
const call = async (extra: Record<string, unknown> = {}) => {
  const r = await POST(
    new Request(origin + '/api/v1/runner', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        project: 'project-one',
        ref: 'KANBY-7',
        action: 'take',
        ...extra,
      }),
    }),
  );
  const body = (await r.json()) as { data?: { state: string; runId?: string } };
  return { status: r.status, ...body.data };
};
it('takes a delegated turn once and fences old runner leases', async () => {
  const races = await Promise.all([call(), call(), call()]);
  expect(races.filter((r) => r.state === 'claimed')).toHaveLength(1);
  const runId = races.find((r) => r.runId)!.runId;
  expect(await call({ action: 'renew', runId })).toMatchObject({
    state: 'active',
  });
  expect(
    await call({ action: 'finish', runId: crypto.randomUUID(), success: true }),
  ).toMatchObject({ status: 409 });
  expect(await call({ action: 'finish', runId, success: true })).toMatchObject({
    state: 'finished',
  });
  expect(await call()).toMatchObject({ state: 'idle' });
  expect((await listTasks('project-1'))[0]?.agent?.runnerAttempted).toBe(true);
  db.exec('UPDATE tasks SET turn_since=456');
  expect((await listTasks('project-1'))[0]?.agent?.runnerAttempted).toBeFalsy();
  expect(await call()).toMatchObject({ state: 'claimed' });
  expect((await call({ action: 'finish', runId, success: true })).status).toBe(
    409,
  );
});
it('waits through a human decision then executes the answered turn', async () => {
  const first = await call();
  expect(first.state).toBe('claimed');
  const ask = await PATCH(
    agentRequest(
      token,
      { id: 'task-00000001', action: 'ask', question: 'CSV?' },
      'question-key',
    ),
  );
  const {
    data: { decision },
  } = (await ask.json()) as { data: { decision: { id: string } } };
  expect(
    (await call({ action: 'finish', runId: first.runId, success: true })).state,
  ).toBe('finished');
  expect((await call()).state).toBe('idle');
  await answerDecision({
    projectId: 'project-1',
    decisionId: decision.id,
    answer: 'CSV',
    user: { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
  });
  expect((await call()).state).toBe('claimed');
});
it.each([
  'turn_token_id=NULL',
  "turn_user_id='user-2'",
  "turn_reason='awaiting_review'",
  'agent_id=NULL',
  "status='shipped'",
  'archived_at=1',
])('requires live delegated development %s', async (sql) => {
  db.exec('UPDATE tasks SET ' + sql);
  expect(['idle', 'done']).toContain((await call()).state);
  expect(
    db.sqlite.prepare('SELECT * FROM task_agent_claims').get(),
  ).toBeUndefined();
});
it('rejects other projects, malformed targets and read-only credentials', async () => {
  expect((await call({ project: 'other' })).status).toBe(403);
  for (const ref of ['%', 'KANBY-0', 'KANBY-7;echo', '../7', null])
    expect((await call({ ref })).status).toBe(400);
  db.exec("UPDATE agent_tokens SET scopes='task:read'");
  expect((await call()).status).toBe(401);
});
it('refuses malformed requests, missing tasks and stale renewals', async () => {
  const malformed = (type: string) =>
    POST(
      new Request(origin + '/api/v1/runner', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': type },
        body: '{',
      }),
    );
  expect((await malformed('text/plain')).status).toBe(415);
  expect((await malformed('application/json')).status).toBe(400);
  expect((await call({ ref: 'KANBY-99' })).status).toBe(404);
  seedTask(db, { id: 'blocker' });
  db.exec(
    "INSERT INTO task_dependencies VALUES ('project-1','task-00000001','blocker','user-1',1,NULL)",
  );
  expect((await call()).state).toBe('idle');
  db.exec("UPDATE tasks SET status='shipped' WHERE id='blocker'");
  const { runId } = await call();
  expect(runId).toBeTruthy();
  db.exec('UPDATE tasks SET turn_since=555');
  expect((await call({ action: 'renew', runId })).status).toBe(409);
  expect((await call({ action: 'finish', runId, success: false })).state).toBe(
    'finished',
  );
});
