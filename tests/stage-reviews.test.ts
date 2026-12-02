import { beforeEach, afterEach, expect, it } from 'vitest';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedProject,
  seedTask,
} from './support/fixtures';
import { runStageReview, listStageReviews } from '@/lib/stage-reviews';
import { listTurnQueue } from '@/lib/turns';

let db: TestD1Database;
const actor = {
  kind: 'human' as const,
  userId: 'user-1',
  actorId: 'user-1',
  name: 'Owner',
};
const base = {
  taskId: 'task-00000001',
  id: '11111111-1111-4111-8111-111111111111',
  title: 'C dev',
  scope: 'dev SHA abc; verify C only',
  reviewerId: 'user-1',
  acceptanceIds: [],
  pullRequests: [],
  evidence: ['dev deployment abc'],
  required: true,
};
beforeEach(() => {
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  seedTask(db);
});
afterEach(() => db.close());
it('keeps development status and turn while adding an independently reviewable inbox request', async () => {
  const before = db.sqlite.prepare('SELECT * FROM tasks').get();
  const review = await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
  });
  expect(review.state).toBe('pending');
  expect(db.sqlite.prepare('SELECT * FROM tasks').get()).toEqual(before);
  expect(
    (await listTurnQueue({ projectId: 'project-1', userId: 'user-1' })).some(
      (x) => x.type === 'review',
    ),
  ).toBe(true);
  const approved = await runStageReview('project-1', actor, {
    action: 'approve',
    taskId: base.taskId,
    id: base.id,
    revision: review.revision,
    note: 'dev verified',
  });
  expect(approved.state).toBe('accepted');
  expect(db.sqlite.prepare('SELECT * FROM tasks').get()).toEqual(before);
  expect((await listStageReviews('project-1', base.taskId))[0].state).toBe(
    'accepted',
  );
});

import { seedAgentToken, origin, sessionSecret } from './support/fixtures';
import { prepareTaskReview, statusReviewGuard } from '@/lib/task-submissions';
import { POST as agentPost, GET as agentGet } from '@/app/api/v1/reviews/route';
import { POST as webPost } from '@/app/api/task-reviews/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { groupTurnQueue } from '@/miniprogram/utils/turn-queue';
import fc from 'fast-check';
function agentRequest(token: string, body: unknown) {
  return new Request(`${origin}/api/v1/reviews`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}
const agentActor = {
  kind: 'agent' as const,
  userId: 'user-1',
  actorId: 'token-stage',
  name: 'Agent',
};
function member(id: string) {
  db.sqlite
    .prepare(
      'INSERT INTO users (id, login, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)',
    )
    .run(id, id, id);
  db.sqlite
    .prepare("INSERT INTO project_members VALUES ('project-1', ?, 'member', 1)")
    .run(id);
  return { kind: 'human' as const, userId: id, actorId: id, name: id };
}
function check(id: string, completed = 1, verifier: string | null = 'human') {
  db.sqlite
    .prepare(
      "INSERT INTO task_acceptance_items (id, project_id, task_id, body, completed, verifier, position, created_by, created_at, updated_at) VALUES (?, 'project-1', ?, ?, ?, ?, 0, 'user-1', 1, 1)",
    )
    .run(id, base.taskId, id, completed, verifier);
}
function pr(number: number, head = 'sha-c') {
  db.sqlite.exec(
    "INSERT OR IGNORE INTO github_repositories (id, installation_id, html_url, name, full_name, private, default_branch, updated_at) VALUES (1, 1, 'https://github.com/test/repo', 'repo', 'test/repo', 1, 'main', 1)",
  );
  const url = `https://github.com/test/repo/pull/${number}`;
  db.sqlite
    .prepare(
      "INSERT INTO github_task_links (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha, delivery_role) VALUES (?, 'project-1', 1, 'pull_request', ?, ?, 'PR', 'open', 1, ?, 'required')",
    )
    .run(base.taskId, number, url, head);
  return url;
}
const decision = (
  action: 'approve' | 'request_changes' | 'resubmit',
  revision = 1,
) => ({
  action,
  taskId: base.taskId,
  id: base.id,
  revision,
  note: 'checked',
  evidence: ['fresh proof'],
});
it('rejects agent approval even when token owner is the reviewer', async () => {
  await runStageReview('project-1', agentActor, { action: 'create', ...base });
  await expect(
    runStageReview('project-1', agentActor, decision('approve')),
  ).rejects.toMatchObject({ code: 'requires_designated_acceptor' });
});
it('limits decisions to reviewer or owner, including after project membership removal', async () => {
  const peer = member('peer');
  const reviewer = member('reviewer');
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    reviewerId: 'reviewer',
  });
  await expect(
    runStageReview('project-1', peer, decision('approve')),
  ).rejects.toMatchObject({ status: 403 });
  db.sqlite
    .prepare("DELETE FROM project_members WHERE user_id='reviewer'")
    .run();
  await expect(
    runStageReview('project-1', reviewer, decision('approve')),
  ).rejects.toMatchObject({ status: 403 });
});
it('isolates snapshots to selected PRs and check contracts and rejects changed delivery', async () => {
  check('c');
  check('d');
  const c = pr(1);
  pr(2);
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    acceptanceIds: ['c'],
    pullRequests: [c],
  });
  db.sqlite.exec(
    "UPDATE github_task_links SET head_sha='other' WHERE item_number=2; UPDATE task_acceptance_items SET body='other' WHERE id='d'",
  );
  expect((await listStageReviews('project-1', base.taskId))[0].state).toBe(
    'pending',
  );
  db.sqlite.exec(
    "UPDATE github_task_links SET head_sha='changed' WHERE item_number=1",
  );
  expect((await listStageReviews('project-1', base.taskId))[0].state).toBe(
    'stale',
  );
  await expect(
    runStageReview('project-1', actor, decision('approve')),
  ).rejects.toMatchObject({ code: 'stage_stale' });
  const fresh = await runStageReview('project-1', actor, decision('resubmit'));
  expect(fresh.state).toBe('pending');
  await runStageReview('project-1', actor, decision('approve', 2));
  db.sqlite.exec(
    "UPDATE github_task_links SET head_sha='again' WHERE item_number=1",
  );
  expect((await listStageReviews('project-1', base.taskId))[0].state).toBe(
    'stale',
  );
  expect(
    (await listTurnQueue({ projectId: 'project-1', userId: 'user-1' })).some(
      (x) => x.type === 'review',
    ),
  ).toBe(true);
});
it('enforces selected human checks without automatically completing them', async () => {
  check('c', 0);
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    acceptanceIds: ['c'],
  });
  await expect(
    runStageReview('project-1', actor, decision('approve')),
  ).rejects.toMatchObject({ code: 'stage_checks_incomplete' });
  db.sqlite.exec("UPDATE task_acceptance_items SET completed=1 WHERE id='c'");
  expect((await listStageReviews('project-1', base.taskId))[0].state).toBe(
    'pending',
  );
  await runStageReview('project-1', actor, decision('approve'));
});
it('blocks whole-card completion until required stage is accepted and current', async () => {
  const c = pr(1);
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    pullRequests: [c],
  });
  const dbActor = {
    source: 'user' as const,
    actorId: actor.userId,
    actorName: actor.name,
    actorLogin: 'alice',
    actorAvatarUrl: null,
  };
  await expect(
    prepareTaskReview(
      db as unknown as D1Database,
      'project-1',
      base.taskId,
      dbActor,
      'approve',
    ),
  ).rejects.toMatchObject({ code: 'stage_reviews_incomplete' });
  const guard = statusReviewGuard('shipped', null);
  expect(
    db.sqlite
      .prepare(`SELECT id FROM tasks WHERE id=? AND (${guard.sql})`)
      .get(base.taskId, ...guard.values),
  ).toBeUndefined();
  await runStageReview('project-1', actor, decision('approve'));
  expect(
    await prepareTaskReview(
      db as unknown as D1Database,
      'project-1',
      base.taskId,
      dbActor,
      'approve',
    ),
  ).toBeNull();
  db.sqlite.exec("UPDATE github_task_links SET head_sha='new'");
  await expect(
    prepareTaskReview(
      db as unknown as D1Database,
      'project-1',
      base.taskId,
      dbActor,
      'approve',
    ),
  ).rejects.toMatchObject({ code: 'stage_reviews_incomplete' });
});
it('rejects foreign checklist IDs, absent PRs and unknown reviewer without partial events', async () => {
  for (const data of [
    { acceptanceIds: ['foreign'] },
    { pullRequests: ['https://github.com/test/repo/pull/99'] },
    { reviewerId: 'stranger' },
  ]) {
    await expect(
      runStageReview('project-1', actor, {
        action: 'create',
        ...base,
        ...data,
      }),
    ).rejects.toBeTruthy();
  }
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_stage_reviews').get(),
  ).toEqual({ n: 0 });
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind LIKE 'stage.%'",
      )
      .get(),
  ).toEqual({ n: 0 });
});
it('replays identical creates without duplicate events and rejects reused identifiers', async () => {
  const first = await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
  });
  expect(
    await runStageReview('project-1', actor, { action: 'create', ...base }),
  ).toEqual(first);
  await expect(
    runStageReview('project-1', actor, {
      action: 'create',
      ...base,
      title: 'other',
    }),
  ).rejects.toMatchObject({ code: 'review_id_conflict' });
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_event_outbox').get(),
  ).toEqual({ n: 1 });
});
it('returns and resubmits without handing off the development turn', async () => {
  const peer = member('peer');
  const before = db.sqlite.prepare('SELECT * FROM tasks').get();
  await runStageReview('project-1', agentActor, { action: 'create', ...base });
  const returned = await runStageReview(
    'project-1',
    actor,
    decision('request_changes'),
  );
  expect(returned.state).toBe('returned');
  await expect(
    runStageReview('project-1', peer, decision('resubmit', 2)),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    runStageReview('project-1', agentActor, decision('resubmit', 1)),
  ).rejects.toMatchObject({ code: 'review_conflict' });
  expect(
    (await runStageReview('project-1', agentActor, decision('resubmit', 2)))
      .state,
  ).toBe('pending');
  expect(db.sqlite.prepare('SELECT * FROM tasks').get()).toEqual(before);
});
it('atomically rejects delivery changes arriving between read and decision write', async () => {
  const c = pr(1);
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    pullRequests: [c],
  });
  const original = db.batch.bind(db);
  db.batch = async (statements) => {
    db.sqlite.exec("UPDATE github_task_links SET head_sha='race'");
    return original(statements);
  };
  await expect(
    runStageReview('project-1', actor, decision('approve')),
  ).rejects.toMatchObject({ code: 'review_conflict' });
  expect(
    db.sqlite.prepare('SELECT status,revision FROM task_stage_reviews').get(),
  ).toEqual({ status: 'pending', revision: 1 });
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind='stage.approve'",
      )
      .get(),
  ).toEqual({ n: 0 });
});
it('retains multiple review entries alongside the developer turn in inbox grouping', () => {
  const rows = [
    {
      type: 'turn',
      taskId: 't',
      since: 1,
      turn: { kind: 'agent', reason: 'developing' },
    },
    { type: 'review', taskId: 't', since: 2, review: { id: 'a' } },
    { type: 'review', taskId: 't', since: 3, review: { id: 'b' } },
  ];
  const grouped = groupTurnQueue(rows);
  expect(grouped.find((g) => g.id === 'acceptance')?.items).toHaveLength(2);
  expect(grouped.find((g) => g.id === 'agent')?.items).toHaveLength(1);
});
it('authenticates API and rejects agent review decisions at the server', async () => {
  const token = seedAgentToken(
    db,
    '22222222-2222-4222-8222-222222222222',
    's'.repeat(48),
    'Agent',
  );
  expect(
    (
      await agentGet(
        new Request(`${origin}/api/v1/reviews?taskId=${base.taskId}`),
      )
    ).status,
  ).toBe(401);
  const create = await agentPost(
    agentRequest(token, { action: 'create', ...base }),
  );
  expect(create.status).toBe(200);
  const response = await agentPost(agentRequest(token, decision('approve')));
  expect(response.status).toBe(403);
  const session = await createSessionToken(
    { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    sessionSecret,
  );
  const request = new Request(`${origin}/api/task-reviews`, {
    method: 'POST',
    headers: {
      cookie: `${SESSION_COOKIE}=${session}`,
      origin: 'https://evil.example',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ projectId: 'project-1', ...decision('approve') }),
  });
  expect((await webPost(request)).status).toBe(403);
});
it('canonical selected-check snapshots are invariant to selection order', async () => {
  check('a');
  check('b');
  check('c');
  await fc.assert(
    fc.asyncProperty(
      fc.shuffledSubarray(['a', 'b', 'c'], { minLength: 3, maxLength: 3 }),
      async (acceptanceIds) => {
        const id = crypto.randomUUID();
        await runStageReview('project-1', actor, {
          action: 'create',
          ...base,
          id,
          acceptanceIds,
        });
        const snapshots = db.sqlite
          .prepare('SELECT DISTINCT snapshot FROM task_stage_reviews')
          .all();
        expect(snapshots).toHaveLength(1);
      },
    ),
    { numRuns: 10 },
  );
});

it('converts a pending whole submission atomically without failing the delivery or losing requirements', async () => {
  seedAgentToken(db, 'token-stage', 'z'.repeat(48), 'Agent');
  check('c', 0);
  db.sqlite
    .exec(`UPDATE tasks SET status='building', turn_kind='member', turn_user_id='user-1', turn_reason='awaiting_acceptance', turn_since=100;
    INSERT INTO task_submissions (task_id,project_id,id,submitter_user_id,submitter_token_id,acceptor_user_id,status,snapshot,evidence,evidence_hash,submitted_at)
    VALUES ('${base.taskId}','project-1','whole','user-1','token-stage','user-1','pending',NULL,'[]','old',100)`);
  const checklist = db.sqlite
    .prepare('SELECT * FROM task_acceptance_items')
    .all();
  await expect(
    runStageReview(
      'project-1',
      { ...agentActor, actorId: 'other' },
      { action: 'create', ...base, convertSubmissionId: 'whole' },
    ),
  ).rejects.toMatchObject({ status: 403 });
  const result = await runStageReview('project-1', agentActor, {
    action: 'create',
    ...base,
    acceptanceIds: ['c'],
    convertSubmissionId: 'whole',
  });
  expect(result.state).toBe('pending');
  expect(
    db.sqlite
      .prepare('SELECT status,turn_kind,turn_token_id,turn_reason FROM tasks')
      .get(),
  ).toEqual({
    status: 'building',
    turn_kind: 'agent',
    turn_token_id: 'token-stage',
    turn_reason: 'developing',
  });
  expect(
    db.sqlite.prepare('SELECT status FROM task_submissions').get(),
  ).toEqual({ status: 'returned' });
  expect(
    db.sqlite.prepare('SELECT * FROM task_acceptance_items').all(),
  ).toEqual(checklist);
  const event = db.sqlite
    .prepare("SELECT metadata FROM task_events WHERE kind='stage.create'")
    .get() as { metadata: string };
  expect(JSON.parse(event.metadata).convertedSubmissionId).toBe('whole');
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind='submission.changes_requested'",
      )
      .get(),
  ).toEqual({ n: 0 });
});
it('rolls back conversion if notification insertion fails', async () => {
  db.sqlite.exec(`UPDATE tasks SET turn_reason='awaiting_acceptance';
    INSERT INTO task_submissions (task_id,project_id,id,submitter_user_id,submitter_token_id,acceptor_user_id,status,snapshot,evidence,evidence_hash,submitted_at)
    VALUES ('${base.taskId}','project-1','whole','user-1',NULL,'user-1','pending',NULL,'[]','old',100);
    CREATE TRIGGER fail_outbox BEFORE INSERT ON task_event_outbox BEGIN SELECT RAISE(ABORT,'outbox unavailable'); END;`);
  await expect(
    runStageReview('project-1', actor, {
      action: 'create',
      ...base,
      convertSubmissionId: 'whole',
    }),
  ).rejects.toThrow('outbox unavailable');
  expect(
    db.sqlite.prepare('SELECT status FROM task_submissions').get(),
  ).toEqual({ status: 'pending' });
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_stage_reviews').get(),
  ).toEqual({ n: 0 });
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind LIKE 'stage.%'",
      )
      .get(),
  ).toEqual({ n: 0 });
});
it('rejects claim conflicts and never releases the active agent claim', async () => {
  db.sqlite
    .prepare(
      "INSERT INTO task_agent_claims (task_id,project_id,token_id,agent_name,created_at,lease_expires_at,updated_at) VALUES (?, 'project-1','other','Other',1,?,1)",
    )
    .run(base.taskId, Date.now() + 60_000);
  await expect(
    runStageReview('project-1', agentActor, { action: 'create', ...base }),
  ).rejects.toMatchObject({ code: 'review_conflict' });
  expect(
    db.sqlite.prepare('SELECT token_id FROM task_agent_claims').get(),
  ).toEqual({ token_id: 'other' });
});
it('rechecks reviewer privileges and request revision inside the write batch', async () => {
  const reviewer = member('reviewer');
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    reviewerId: 'reviewer',
  });
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    db.sqlite.exec("DELETE FROM project_members WHERE user_id='reviewer'");
    return batch(statements);
  };
  await expect(
    runStageReview('project-1', reviewer, decision('approve')),
  ).rejects.toMatchObject({ code: 'review_conflict' });
  expect((await listStageReviews('project-1', base.taskId))[0].status).toBe(
    'pending',
  );
});
it('rejects missing selected PR/checks and changing agent verification evidence', async () => {
  check('ci', 1, 'agent');
  db.sqlite.exec("UPDATE task_acceptance_items SET evidence='proof'");
  const c = pr(1);
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    acceptanceIds: ['ci'],
    pullRequests: [c],
  });
  db.sqlite.exec("UPDATE task_acceptance_items SET evidence='changed'");
  await expect(
    runStageReview('project-1', actor, decision('approve')),
  ).rejects.toMatchObject({ code: 'stage_stale' });
  await runStageReview('project-1', actor, decision('resubmit'));
  db.sqlite.exec('DELETE FROM github_task_links');
  await expect(
    runStageReview('project-1', actor, decision('resubmit', 2)),
  ).rejects.toMatchObject({ code: 'invalid_stage_scope' });
  db.sqlite.exec('DELETE FROM task_acceptance_items');
  expect((await listStageReviews('project-1', base.taskId))[0].state).toBe(
    'stale',
  );
});

import { GET as webGet } from '@/app/api/task-reviews/route';
import { vi } from 'vitest';
import * as notifications from '@/lib/notifications';
import { runTaskEventOutbox } from '@/lib/task-event-outbox';
async function webRequest(body?: unknown, userId = 'user-1') {
  const session = await createSessionToken(
    { id: userId, login: userId, name: userId, avatarUrl: null },
    sessionSecret,
  );
  return new Request(
    `${origin}/api/task-reviews?projectId=project-1&taskId=${base.taskId}`,
    {
      method: body ? 'POST' : 'GET',
      headers: {
        cookie: `${SESSION_COOKIE}=${session}`,
        origin,
        'Content-Type': 'application/json',
      },
      ...(body
        ? {
            body: JSON.stringify({
              projectId: 'project-1',
              ...(body as object),
            }),
          }
        : {}),
    },
  );
}
it('web API supports read/create/review and validates hostile inputs without writes', async () => {
  expect((await webGet(new Request(`${origin}/api/task-reviews`))).status).toBe(
    403,
  );
  expect(
    (
      await webPost(
        new Request(`${origin}/api/task-reviews`, {
          method: 'POST',
          body: 'x',
        }),
      )
    ).status,
  ).toBe(415);
  for (const body of ['{', JSON.stringify({ value: 'x'.repeat(70 * 1024) })]) {
    const response = await webPost(
      new Request(`${origin}/api/task-reviews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }),
    );
    expect([400, 413]).toContain(response.status);
  }
  expect(
    (await webPost(await webRequest({ action: 'create', ...base, scope: '' })))
      .status,
  ).toBe(400);
  expect(
    (
      await webPost(
        await webRequest({ action: 'create', ...base, taskId: 'missing' }),
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await webPost(
        await webRequest({ action: 'create', ...base, projectId: 'foreign' }),
      )
    ).status,
  ).toBe(403);
  const created = await webPost(
    await webRequest({ action: 'create', ...base }),
  );
  expect(created.status).toBe(200);
  const response = await webGet(await webRequest());
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toHaveLength(1);
  expect((await webPost(await webRequest(decision('approve')))).status).toBe(
    200,
  );
});
it('explicitly refuses missing conversions, unknown requests and resubmission of current accepted work', async () => {
  await expect(
    runStageReview('project-1', actor, {
      action: 'create',
      ...base,
      convertSubmissionId: 'missing',
    }),
  ).rejects.toMatchObject({ code: 'submission_changed' });
  await expect(
    runStageReview('project-1', actor, decision('resubmit')),
  ).rejects.toMatchObject({ code: 'not_found' });
  await runStageReview('project-1', actor, { action: 'create', ...base });
  await runStageReview('project-1', actor, decision('approve'));
  await expect(
    runStageReview('project-1', actor, decision('resubmit', 2)),
  ).rejects.toMatchObject({ code: 'already_accepted' });
  await expect(
    runStageReview('project-1', actor, decision('approve', 2)),
  ).rejects.toMatchObject({ code: 'not_pending' });
});
it('outbox suppresses obsolete review requests and delivers the current decision to its submitter', async () => {
  const reviewer = member('reviewer');
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    reviewerId: 'reviewer',
  });
  await runStageReview('project-1', reviewer, decision('approve'));
  const send = vi
    .spyOn(notifications, 'sendTaskNotification')
    .mockResolvedValue(true);
  try {
    await runTaskEventOutbox(async () => []);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      kind: 'stage.review',
      recipients: [{ userId: 'user-1' }],
    });
    expect(
      db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_event_outbox').get(),
    ).toEqual({ n: 0 });
  } finally {
    send.mockRestore();
  }
});
it('ordinary stage submission does not alter or release a matching development claim', async () => {
  db.sqlite
    .prepare(
      "INSERT INTO task_agent_claims (task_id,project_id,token_id,agent_name,created_at,lease_expires_at,updated_at) VALUES (?, 'project-1','token-stage','Agent',1,?,1)",
    )
    .run(base.taskId, Date.now() + 60_000);
  const before = db.sqlite.prepare('SELECT * FROM task_agent_claims').get();
  await runStageReview('project-1', agentActor, { action: 'create', ...base });
  expect(db.sqlite.prepare('SELECT * FROM task_agent_claims').get()).toEqual(
    before,
  );
});

it('safely replays concurrent identical creates with one request/event/outbox', async () => {
  const batch = db.batch.bind(db);
  let first = true;
  db.batch = async (statements) => {
    if (first) {
      first = false;
      await runStageReview('project-1', actor, { action: 'create', ...base });
    }
    return batch(statements);
  };
  expect(
    (await runStageReview('project-1', actor, { action: 'create', ...base }))
      .state,
  ).toBe('pending');
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_stage_reviews').get(),
  ).toEqual({ n: 1 });
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind='stage.create'",
      )
      .get(),
  ).toEqual({ n: 1 });
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_event_outbox').get(),
  ).toEqual({ n: 1 });
});

it('allows the project owner to finish review if the assigned reviewer left', async () => {
  member('reviewer');
  await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    reviewerId: 'reviewer',
  });
  db.exec("DELETE FROM project_members WHERE user_id='reviewer'");
  expect(
    (await runStageReview('project-1', actor, decision('approve'))).state,
  ).toBe('accepted');
});

import { applyMigrations, TestD1Database as IncrementalDb } from './support/d1';
import { readFileSync } from 'node:fs';
it('adds stage storage to a populated 0037 database without changing existing acceptance data', () => {
  const legacy = new IncrementalDb();
  try {
    applyMigrations(legacy, 37);
    seedProject(legacy);
    seedTask(legacy);
    legacy.exec(
      "UPDATE tasks SET status='building', turn_reason='awaiting_acceptance', turn_since=100;",
    );
    const before = legacy.sqlite.prepare('SELECT * FROM tasks').all();
    legacy.exec(readFileSync('drizzle/0038_stage_reviews.sql', 'utf8'));
    expect(legacy.sqlite.prepare('SELECT * FROM tasks').all()).toEqual(before);
    expect(
      legacy.sqlite
        .prepare('SELECT COUNT(*) AS n FROM task_stage_reviews')
        .get(),
    ).toEqual({ n: 0 });
    expect(legacy.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    legacy.close();
  }
});
it('lets the reviewer waive a required stage whose inputs are gone so the card can finish', async () => {
  check('gone');
  const review = await runStageReview('project-1', actor, {
    action: 'create',
    ...base,
    acceptanceIds: ['gone'],
  });
  db.sqlite.exec("DELETE FROM task_acceptance_items WHERE id = 'gone'");
  const dbActor = {
    source: 'user' as const,
    actorId: actor.userId,
    actorName: actor.name,
    actorLogin: 'alice',
    actorAvatarUrl: null,
  };
  const approveCard = () =>
    prepareTaskReview(
      db as unknown as D1Database,
      'project-1',
      base.taskId,
      dbActor,
      'approve',
    );
  await expect(approveCard()).rejects.toMatchObject({
    code: 'stage_reviews_incomplete',
  });
  await expect(
    runStageReview('project-1', agentActor, {
      ...decision('request_changes', review.revision),
      action: 'waive',
    }),
  ).rejects.toMatchObject({ code: 'requires_designated_acceptor' });
  await expect(
    runStageReview('project-1', member('user-9'), {
      ...decision('request_changes', review.revision),
      action: 'waive',
    }),
  ).rejects.toMatchObject({ code: 'requires_designated_acceptor' });
  const waived = await runStageReview('project-1', actor, {
    ...decision('request_changes', review.revision),
    action: 'waive',
    note: '清单已拆到子卡',
  });
  expect(waived).toMatchObject({ required: false, revision: 2 });
  expect(await approveCard()).toBeNull();
  expect(
    db.sqlite
      .prepare("SELECT body FROM task_events WHERE kind = 'stage.waive'")
      .get(),
  ).toEqual({ body: '清单已拆到子卡' });
  await expect(
    runStageReview('project-1', actor, {
      ...decision('request_changes', 2),
      action: 'waive',
    }),
  ).rejects.toMatchObject({ code: 'not_required' });
});
