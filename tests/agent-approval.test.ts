import { beforeEach, afterEach, expect, it } from 'vitest';
import { PATCH } from '@/app/api/v1/tasks/route';
import { POST as stagePost } from '@/app/api/v1/reviews/route';
import { getTaskById } from '@/lib/db';
import { approvalActorGuard } from '@/lib/review-actor';
import { runStageReview } from '@/lib/stage-reviews';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedProject,
  setAutonomy,
  seedTask,
  seedAgentToken,
  agentRequest,
  origin,
} from './support/fixtures';
let db: TestD1Database;
let ownerToken: string;
let reviewerToken: string;
const taskId = 'task-00000001';
const ownerKey = '11111111-1111-4111-8111-111111111111';
const reviewerKey = '22222222-2222-4222-8222-222222222222';
beforeEach(() => {
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  setAutonomy(db, 'peer');
  seedTask(db);
  db.exec(
    "INSERT INTO users(id,login,name,created_at,updated_at) VALUES ('reviewer','reviewer','Reviewer',1,1),('peer','peer','Peer',1,1); INSERT INTO project_members VALUES ('project-1','reviewer','member',1),('project-1','peer','member',1)",
  );
  ownerToken = seedAgentToken(db, ownerKey, 'a'.repeat(48), 'Builder');
  reviewerToken = seedAgentToken(db, reviewerKey, 'b'.repeat(48), 'review-bot');
  db.sqlite
    .prepare('UPDATE agent_tokens SET user_id=? WHERE id=?')
    .run('reviewer', reviewerKey);
  db.sqlite
    .prepare('UPDATE agents SET sponsor_user_id=? WHERE id=?')
    .run('reviewer', reviewerKey);
});
afterEach(() => db.close());
async function submit() {
  const result = await PATCH(
    agentRequest(
      ownerToken,
      {
        id: taskId,
        action: 'submit',
        to: '@reviewer',
        evidence: ['delivery proof'],
      },
      crypto.randomUUID(),
    ),
  );
  expect(result.status).toBe(200);
  return (await getTaskById('project-1', taskId))!;
}
async function approve(
  token = reviewerToken,
  extra: Record<string, unknown> = {},
  key = crypto.randomUUID(),
) {
  const task = (await getTaskById('project-1', taskId))!;
  return PATCH(
    agentRequest(
      token,
      {
        id: taskId,
        action: 'approve',
        updatedAt: task.updatedAt,
        submissionId: task.submission?.id,
        approval: {
          note: 'Verified current delivery',
          evidence: ['acceptance proof'],
        },
        ...extra,
      },
      key,
    ),
  );
}
function stage(body: Record<string, unknown>, token = reviewerToken) {
  return stagePost(
    new Request(`${origin}/api/v1/reviews`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ taskId, ...body }),
    }),
  );
}
it('allows the assigned member agent to approve a whole delivery and records the actual token identity', async () => {
  await submit();
  const result = await approve();
  expect(result.status).toBe(200);
  expect((await getTaskById('project-1', taskId))!.status).toBe('shipped');
  const row = db.sqlite
    .prepare(
      "SELECT source,actor_id,body,metadata FROM task_events WHERE kind='submission.accepted'",
    )
    .get() as { metadata: string };
  expect(row).toMatchObject({
    source: 'agent',
    actor_id: reviewerKey,
    body: 'Verified current delivery',
  });
  expect(JSON.parse(row.metadata)).toMatchObject({
    reviewerUserId: 'reviewer',
    approvalEvidence: ['acceptance proof'],
    takeover: false,
  });
});
it('allows the reviewer member agent to approve a stage while keeping development unchanged', async () => {
  const id = '33333333-3333-4333-8333-333333333333';
  const created = await stage(
    {
      action: 'create',
      id,
      title: 'C',
      scope: 'C dev abc',
      reviewerId: 'reviewer',
      evidence: ['dev proof'],
    },
    ownerToken,
  );
  expect(created.status).toBe(200);
  const before = db.sqlite.prepare('SELECT * FROM tasks').get();
  const result = await stage({
    action: 'approve',
    id,
    revision: 1,
    note: 'Verified C dev',
  });
  expect(result.status).toBe(200);
  expect(db.sqlite.prepare('SELECT * FROM tasks').get()).toEqual(before);
  expect(
    db.sqlite
      .prepare(
        "SELECT source,actor_id FROM task_events WHERE kind='stage.approve'",
      )
      .get(),
  ).toEqual({ source: 'agent', actor_id: reviewerKey });
});

it('allows an owner agent to explicitly take over approval, including its own submitted work', async () => {
  await submit();
  expect((await approve(ownerToken)).status).toBe(200);
  const event = db.sqlite
    .prepare(
      "SELECT metadata,actor_id FROM task_events WHERE kind='submission.accepted'",
    )
    .get() as { metadata: string; actor_id: string };
  expect(event.actor_id).toBe(ownerKey);
  expect(JSON.parse(event.metadata)).toMatchObject({
    takeover: true,
    reviewerUserId: 'user-1',
  });
});
it('records a regular member taking over through their Agent', async () => {
  await submit();
  db.sqlite
    .prepare('UPDATE agents SET sponsor_user_id=? WHERE id=?')
    .run('peer', reviewerKey);
  expect((await approve()).status).toBe(200);
  const row = db.sqlite
    .prepare(
      "SELECT actor_id, metadata FROM task_events WHERE kind='submission.accepted'",
    )
    .get() as { actor_id: string; metadata: string };
  expect(row.actor_id).toBe(reviewerKey);
  expect(JSON.parse(row.metadata)).toMatchObject({
    takeover: true,
    reviewerUserId: 'peer',
    credentialId: reviewerKey,
  });
});
it('denies nonmember agents and read-only, expired or revoked keys', async () => {
  await submit();
  db.sqlite
    .prepare('UPDATE agent_tokens SET user_id=? WHERE id=?')
    .run('former-member', reviewerKey);
  db.sqlite
    .prepare('UPDATE agents SET sponsor_user_id=? WHERE id=?')
    .run('former-member', reviewerKey);
  expect((await approve()).status).toBe(401);
  db.sqlite
    .prepare('UPDATE agents SET sponsor_user_id=? WHERE id=?')
    .run('reviewer', reviewerKey);
  for (const field of ["scopes='task:read'", 'expires_at=1', 'revoked_at=1']) {
    db.sqlite
      .prepare(
        `UPDATE agent_tokens SET user_id='reviewer', scopes='task:read,task:write',expires_at=NULL,revoked_at=NULL WHERE id=?`,
      )
      .run(reviewerKey);
    db.sqlite
      .prepare(`UPDATE agent_tokens SET ${field} WHERE id=?`)
      .run(reviewerKey);
    expect((await approve()).status).toBe(401);
  }
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind='submission.accepted'",
      )
      .get(),
  ).toEqual({ n: 0 });
});
it('requires an identified submission, nonempty note and exact task revision', async () => {
  await submit();
  for (const data of [
    { submissionId: null },
    { approval: {} },
    { approval: { note: ' ' } },
    { updatedAt: 0 },
  ])
    expect((await approve(reviewerToken, data)).status).toBe(400);
  expect(
    (await approve(reviewerToken, { submissionId: 'different' })).status,
  ).toBe(409);
  expect((await approve(reviewerToken, { updatedAt: 1 })).status).toBe(409);
  expect((await getTaskById('project-1', taskId))!.status).toBe('building');
});
it('does not bypass checklist or stale delivery requirements', async () => {
  await submit();
  db.sqlite
    .prepare(
      "INSERT INTO task_acceptance_items(id,project_id,task_id,body,completed,position,created_by,created_at,updated_at) VALUES ('required','project-1',?,'Check',0,0,'reviewer',1,1)",
    )
    .run(taskId);
  const incomplete = await approve();
  expect(incomplete.status).toBe(409);
  db.exec(
    "UPDATE task_acceptance_items SET completed=1; INSERT INTO task_delivery_evidence(task_id,value) VALUES ('task-00000001','new delivery')",
  );
  const stale = await approve();
  expect(stale.status).toBe(409);
  expect(((await stale.json()) as { error: { code: string } }).error.code).toBe(
    'submission_stale',
  );
});
it.each([
  'revoked_at=1',
  'expires_at=1',
  "scopes='task:read'",
  "agent:sponsor_user_id='peer'",
  "agent:status='paused'",
])('rechecks the approving token atomically: %s', async (change) => {
  await submit();
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    // Idempotency storage also uses batches; inject only at the task update.
    if (statements.some((s) => s.query.includes('UPDATE tasks SET title')))
      db.sqlite
        .prepare(
          `UPDATE ${change.startsWith('agent:') ? 'agents' : 'agent_tokens'} SET ${change.replace(/^agent:/, '')} WHERE id=?`,
        )
        .run(reviewerKey);
    return batch(statements);
  };
  expect((await approve()).status).toBe(409);
  expect((await getTaskById('project-1', taskId))!.status).toBe('building');
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind='submission.accepted'",
      )
      .get(),
  ).toEqual({ n: 0 });
});
it('rechecks reviewer membership atomically before whole approval', async () => {
  await submit();
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    if (statements.some((s) => s.query.includes('UPDATE tasks SET title')))
      db.exec("DELETE FROM project_members WHERE user_id='reviewer'");
    return batch(statements);
  };
  expect((await approve()).status).toBe(409);
});
it('replays an approved submission once and does not require the developer claim', async () => {
  const task = await submit();
  db.sqlite
    .prepare(
      "INSERT INTO task_agent_claims(task_id,project_id,token_id,agent_name,lease_expires_at,created_at,updated_at) VALUES (?,'project-1',?,'Builder',?,1,1)",
    )
    .run(taskId, ownerKey, Date.now() + 60000);
  const input = {
    updatedAt: task.updatedAt,
    submissionId: task.submission!.id,
  };
  const key = 'stable-approval-key';
  const first = await approve(reviewerToken, input, key);
  expect(first.status).toBe(200);
  const second = await approve(reviewerToken, input, key);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual(await first.json());
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind='submission.accepted'",
      )
      .get(),
  ).toEqual({ n: 1 });
});
it('peer takeover rejects stale revisions and scoped delivery changes', async () => {
  const id = '33333333-3333-4333-8333-333333333333';
  db.exec(
    "INSERT INTO task_acceptance_items(id,project_id,task_id,body,completed,verifier,position,created_by,created_at,updated_at) VALUES ('c','project-1','task-00000001','C',1,'human',0,'reviewer',1,1)",
  );
  expect(
    (
      await stage(
        {
          action: 'create',
          id,
          title: 'C',
          scope: 'dev',
          reviewerId: 'reviewer',
          acceptanceIds: ['c'],
          evidence: ['proof'],
        },
        ownerToken,
      )
    ).status,
  ).toBe(200);
  db.sqlite
    .prepare("UPDATE agent_tokens SET user_id='peer' WHERE id=?")
    .run(reviewerKey);
  db.sqlite
    .prepare('UPDATE agents SET sponsor_user_id=? WHERE id=?')
    .run('peer', reviewerKey);
  expect(
    (await stage({ action: 'approve', id, revision: 9, note: 'verified' }))
      .status,
  ).toBe(409);
  db.exec("UPDATE task_acceptance_items SET body='Changed scope' WHERE id='c'");
  expect(
    (await stage({ action: 'approve', id, revision: 1, note: 'verified' }))
      .status,
  ).toBe(409);
});
it('rechecks a stage approving key inside the decision transaction', async () => {
  const id = '33333333-3333-4333-8333-333333333333';
  await stage(
    {
      action: 'create',
      id,
      title: 'C',
      scope: 'dev',
      reviewerId: 'reviewer',
      evidence: ['proof'],
    },
    ownerToken,
  );
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    if (
      statements.some((s) => s.query.includes('UPDATE task_stage_reviews AS'))
    )
      db.sqlite
        .prepare('UPDATE agent_tokens SET revoked_at=1 WHERE id=?')
        .run(reviewerKey);
    return batch(statements);
  };
  expect(
    (await stage({ action: 'approve', id, revision: 1, note: 'verified' }))
      .status,
  ).toBe(409);
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind='stage.approve'",
      )
      .get(),
  ).toEqual({ n: 0 });
});

async function rotateReviewer() {
  const nextId = '44444444-4444-4444-8444-444444444444';
  const token = seedAgentToken(
    db,
    nextId,
    'd'.repeat(48),
    'Rotated credential',
  );
  db.sqlite
    .prepare('UPDATE agent_tokens SET agent_id=?,user_id=? WHERE id=?')
    .run(reviewerKey, 'reviewer', nextId);
  db.sqlite
    .prepare('UPDATE agent_tokens SET revoked_at=1 WHERE id=?')
    .run(reviewerKey);
  return { token, nextId };
}
it('approves through a rotated credential and audits the stable agent plus exact credential', async () => {
  await submit();
  const { token, nextId } = await rotateReviewer();
  expect((await approve(token)).status).toBe(200);
  const event = db.sqlite
    .prepare(
      "SELECT actor_id,metadata FROM task_events WHERE kind='submission.accepted'",
    )
    .get() as { actor_id: string; metadata: string };
  expect(event.actor_id).toBe(reviewerKey);
  expect(JSON.parse(event.metadata)).toMatchObject({
    reviewerUserId: 'reviewer',
    credentialId: nextId,
  });
});
it('does not substitute another active credential when the approving credential is revoked during approval', async () => {
  await submit();
  const { token, nextId } = await rotateReviewer();
  db.sqlite
    .prepare('UPDATE agent_tokens SET revoked_at=NULL WHERE id=?')
    .run(reviewerKey);
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    if (statements.some((s) => s.query.includes('UPDATE tasks SET title')))
      db.sqlite
        .prepare('UPDATE agent_tokens SET revoked_at=1 WHERE id=?')
        .run(nextId);
    return batch(statements);
  };
  expect((await approve(token)).status).toBe(409);
  expect((await getTaskById('project-1', taskId))!.status).toBe('building');
});
it('approves a stage through a rotated credential with stable agent audit', async () => {
  const id = '55555555-5555-4555-8555-555555555555';
  expect(
    (
      await stage(
        {
          action: 'create',
          id,
          title: 'C',
          scope: 'dev',
          reviewerId: 'reviewer',
          evidence: ['proof'],
        },
        ownerToken,
      )
    ).status,
  ).toBe(200);
  const { token, nextId } = await rotateReviewer();
  expect(
    (
      await stage(
        { action: 'approve', id, revision: 1, note: 'verified' },
        token,
      )
    ).status,
  ).toBe(200);
  const event = db.sqlite
    .prepare(
      "SELECT actor_id,metadata FROM task_events WHERE kind='stage.approve'",
    )
    .get() as { actor_id: string; metadata: string };
  expect(event.actor_id).toBe(reviewerKey);
  expect(JSON.parse(event.metadata)).toMatchObject({
    credentialId: nextId,
    reviewerUserId: 'reviewer',
  });
});

it('requires an exact matching credential in the atomic guard, including internal callers', async () => {
  for (const credentialId of [undefined, ownerKey, reviewerKey]) {
    const guard = approvalActorGuard(
      'project-1',
      reviewerKey,
      'reviewer',
      true,
      credentialId,
    );
    const result = await db
      .prepare(`UPDATE tasks SET note='guarded' WHERE id=? AND (${guard.sql})`)
      .bind(taskId, ...guard.values)
      .run();
    expect(result.meta.changes).toBe(credentialId === reviewerKey ? 1 : 0);
  }
});

it.each(['supervised', 'peer', 'autonomous'] as const)(
  'allows explicit reviewer-agent approval in %s projects',
  async (mode) => {
    setAutonomy(db, mode);
    await submit();
    expect((await approve()).status).toBe(200);
  },
);
it('allows explicit reviewer-agent stage approval in supervised mode', async () => {
  const id = '66666666-6666-4666-8666-666666666666';
  await stage(
    {
      action: 'create',
      id,
      title: 'D',
      scope: 'dev',
      reviewerId: 'reviewer',
      evidence: ['proof'],
    },
    ownerToken,
  );
  setAutonomy(db, 'supervised');
  expect(
    (await stage({ action: 'approve', id, revision: 1, note: 'verified' }))
      .status,
  ).toBe(200);
});
it('keeps human stage approval available in supervised mode', async () => {
  const id = '77777777-7777-4777-8777-777777777777';
  await stage(
    {
      action: 'create',
      id,
      title: 'D',
      scope: 'dev',
      reviewerId: 'reviewer',
      evidence: ['proof'],
    },
    ownerToken,
  );
  setAutonomy(db, 'supervised');
  const result = await runStageReview(
    'project-1',
    {
      kind: 'human',
      actorId: 'reviewer',
      userId: 'reviewer',
      name: 'Reviewer',
    },
    { action: 'approve', taskId, id, revision: 1, note: 'Human verified' },
  );
  expect(result.state).toBe('accepted');
});
it('keeps explicit stage approval valid across an autonomy setting change', async () => {
  const id = '88888888-8888-4888-8888-888888888888';
  await stage(
    {
      action: 'create',
      id,
      title: 'D',
      scope: 'dev',
      reviewerId: 'reviewer',
      evidence: ['proof'],
    },
    ownerToken,
  );
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    if (
      statements.some((s) => s.query.includes('UPDATE task_stage_reviews AS'))
    )
      setAutonomy(db, 'supervised');
    return batch(statements);
  };
  expect(
    (await stage({ action: 'approve', id, revision: 1, note: 'verified' }))
      .status,
  ).toBe(200);
});
