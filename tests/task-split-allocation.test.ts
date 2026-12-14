import { beforeEach, afterEach, expect, it } from 'vitest';
import { POST } from '@/app/api/tasks/split/route';
import { PATCH } from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { getTaskById, updateTask, type TaskRecord } from '@/lib/db';
import { applyGitHubCompletion } from '@/lib/github-completion';
import { updateLinkedTasksFromGitHub } from '@/lib/github-db';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedProject,
  seedTask,
  seedAgentToken,
  agentRequest,
  origin,
  sessionSecret,
} from './support/fixtures';

let db: TestD1Database;
let session: string;
const revision = 1700000000000;
const user = { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null };
beforeEach(async () => {
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  seedTask(db);
  session = await createSessionToken(user, sessionSecret);
  db.exec(`INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES ('reviewer', 'reviewer', 'Reviewer', NULL, 1, 1);
    INSERT INTO project_members VALUES ('project-1', 'reviewer', 'member', 1);
    INSERT INTO task_acceptance_items (id, project_id, task_id, body, completed, verifier, position, created_by, created_at, updated_at)
    VALUES ('check-c', 'project-1', 'task-00000001', 'Review C', 1, 'human', 0, 'user-1', 1, 1),
    ('check-d', 'project-1', 'task-00000001', 'Review D', 0, 'human', 1, 'user-1', 1, 1);
    INSERT INTO task_delivery_evidence VALUES ('task-00000001', 'C tests passed');`);
});
afterEach(() => db.close());
const child = {
  title: 'Batch C',
  note: 'Verify C independently',
  acceptanceIds: ['check-c'],
  reviewerId: 'reviewer',
  evidence: ['C tests passed'],
};
function request(children: unknown[], extra: Record<string, unknown> = {}) {
  return new Request(`${origin}/api/tasks/split`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Cookie: `${SESSION_COOKIE}=${session}`,
    },
    body: JSON.stringify({
      projectId: 'project-1',
      parentTaskId: 'task-00000001',
      parentUpdatedAt: revision,
      children,
      ...extra,
    }),
  });
}
it('moves requirements without approval and records their original scope/results', async () => {
  const response = await POST(
    request([child, { title: 'Batch D', acceptanceIds: ['check-d'] }]),
  );
  expect(response.status).toBe(201);
  const result = (await response.json()) as {
    tasks: TaskRecord[];
    parent: TaskRecord;
  };
  expect(result.tasks).toHaveLength(2);
  expect(result.tasks[0]).toMatchObject({
    title: 'Batch C',
    note: child.note,
    reviewerId: 'reviewer',
    status: 'ideas',
    acceptanceCriteria: [
      { id: 'check-c', body: 'Review C', verifier: 'human', completed: false },
    ],
  });
  expect(result.tasks[0].submission).toBeUndefined();
  expect(result.parent.acceptanceCriteria).toEqual([]);
  expect(result.parent.status).toBe('ideas');
  expect(
    db.sqlite
      .prepare('SELECT value FROM task_delivery_evidence WHERE task_id = ?')
      .all(result.tasks[0].id),
  ).toEqual([{ value: 'C tests passed' }]);
  const event = db.sqlite
    .prepare(
      "SELECT metadata FROM task_events WHERE task_id = 'task-00000001' AND kind = 'task.split'",
    )
    .get() as { metadata: string };
  expect(JSON.parse(event.metadata).children[0].acceptance[0]).toMatchObject({
    id: 'check-c',
    completed: 1,
    verifier: 'human',
  });
});
it('rejects duplicate, foreign selections and reviewers without partially creating cards', async () => {
  for (const children of [
    [child, child],
    [{ ...child, acceptanceIds: ['foreign'] }],
    [{ ...child, reviewerId: 'outsider' }],
    [{ ...child, evidence: ['invented'] }],
  ]) {
    expect((await POST(request(children))).status).toBe(400);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
      n: 1,
    });
  }
});
it('commits only one concurrent allocation and preserves remaining parent requirements', async () => {
  const responses = await Promise.all([
    POST(request([child])),
    POST(request([child])),
  ]);
  expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([
    201, 409,
  ]);
  expect(
    (await getTaskById('project-1', 'task-00000001'))!.acceptanceCriteria.map(
      (c) => c.id,
    ),
  ).toEqual(['check-d']);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 2,
  });
});
it('invalidates even a historical pending submission while preserving its reviewer and history', async () => {
  db.exec(`UPDATE tasks SET turn_reason = 'awaiting_acceptance' WHERE id = 'task-00000001';
    INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, evidence, submitted_at)
    VALUES ('task-00000001', 'project-1', 'review-1', 'user-1', 'user-1', 'pending', NULL, '[]', 1);`);
  const response = await POST(request([child]));
  expect(response.status).toBe(201);
  const result = (await response.json()) as {
    tasks: TaskRecord[];
    parent: TaskRecord;
  };
  expect(result.parent.submission).toMatchObject({
    id: 'review-1',
    acceptorId: 'user-1',
    state: 'stale',
  });
});
it('does not let an agent redistribute a pending human acceptance contract', async () => {
  db.exec(`UPDATE tasks SET turn_reason = 'awaiting_acceptance' WHERE id = 'task-00000001';
    INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, evidence, submitted_at)
    VALUES ('task-00000001', 'project-1', 'review-1', 'user-1', 'user-1', 'pending', NULL, '[]', 1);`);
  const token = seedAgentToken(
    db,
    '11111111-1111-4111-8111-111111111111',
    's'.repeat(48),
    'Agent',
  );
  const response = await PATCH(
    agentRequest(
      token,
      {
        id: 'task-00000001',
        action: 'split',
        children: [child],
        updatedAt: revision,
      },
      'split-pending',
    ),
  );
  expect(response.status).toBe(403);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 1,
  });
});
it('does not let an agent split a pending card even without moving requirements', async () => {
  db.exec(`INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, evidence, submitted_at)
    VALUES ('task-00000001', 'project-1', 'review-1', 'user-1', 'user-1', 'pending', NULL, '[]', 1);`);
  const token = seedAgentToken(
    db,
    '11111111-1111-4111-8111-111111111111',
    's'.repeat(48),
    'Agent',
  );
  const response = await PATCH(
    agentRequest(
      token,
      {
        id: 'task-00000001',
        action: 'split',
        children: [{ ...child, acceptanceIds: [] }],
        updatedAt: revision,
      },
      'split-pending-titles',
    ),
  );
  expect(response.status).toBe(403);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 1,
  });
});
it('blocks whole-card completion until active children are accepted', async () => {
  const response = await POST(request([child]));
  expect(response.status).toBe(201);
  const { parent } = (await response.json()) as { parent: TaskRecord };
  await expect(
    updateTask('project-1', {
      ...parent,
      ownerId: 'user-1',
      status: 'shipped',
      expectedUpdatedAt: parent.updatedAt,
      activity: {
        actor: {
          actorId: 'user-1',
          actorName: 'Alice',
          actorLogin: 'alice',
          actorAvatarUrl: null,
        },
      },
    }),
  ).rejects.toMatchObject({ code: 'subtasks_incomplete' });
});
it('refuses to split a shipped parent', async () => {
  db.exec("UPDATE tasks SET status = 'shipped' WHERE id = 'task-00000001'");
  expect((await POST(request([child]))).status).toBe(409);
});

it('copies an existing PR to several children with independent roles and preserves the parent link', async () => {
  db.exec(`INSERT INTO github_repositories (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at)
    VALUES ('repo', 'install', 'service', 'acme/service', 'https://github.com/acme/service', 'main', 1, 1, 1);
    INSERT INTO github_task_links (task_id, project_id, repository_id, kind, item_number, url, title, state, head_sha, delivery_role, updated_at)
    VALUES ('task-00000001', 'project-1', 'repo', 'pull_request', 1, 'https://github.com/acme/service/pull/1', 'C PR', 'merged', 'abc123', 'required', 1);`);
  const url = 'https://github.com/acme/service/pull/1';
  const response = await POST(
    request([
      { ...child, pullRequests: [{ url, deliveryRole: 'required' }] },
      { title: 'D', pullRequests: [{ url, deliveryRole: 'reference' }] },
    ]),
  );
  expect(response.status).toBe(201);
  const result = (await response.json()) as {
    tasks: TaskRecord[];
    parent: TaskRecord;
  };
  expect(result.parent.githubLinks).toMatchObject([
    { deliveryRole: 'required', number: 1 },
  ]);
  expect(result.tasks[0].githubLinks).toMatchObject([
    { deliveryRole: 'required', number: 1 },
  ]);
  expect(result.tasks[1].githubLinks).toMatchObject([
    { deliveryRole: 'reference', number: 1 },
  ]);
  expect(
    db.sqlite
      .prepare('SELECT COUNT(*) AS n FROM github_task_links WHERE head_sha = ?')
      .get('abc123'),
  ).toEqual({ n: 3 });
});
it('uses the configured reviewer for a default agent submit and keeps explicit owner override', async () => {
  const split = await POST(
    request([child, { title: 'D', reviewerId: 'reviewer' }]),
  );
  expect(split.status).toBe(201);
  const { tasks } = (await split.json()) as { tasks: TaskRecord[] };
  const token = seedAgentToken(
    db,
    '11111111-1111-4111-8111-111111111111',
    's'.repeat(48),
    'Agent',
  );
  for (const [index, expected] of ['reviewer', 'user-1'].entries()) {
    const response = await PATCH(
      agentRequest(
        token,
        {
          id: tasks[index].id,
          action: 'submit',
          evidence: ['Verified independently'],
          ...(index ? { to: 'owner' } : {}),
        },
        `submit-${index}`,
      ),
    );
    expect(response.status).toBe(200);
    expect(
      (await getTaskById('project-1', tasks[index].id))?.submission?.acceptorId,
    ).toBe(expected);
  }
});
it('blocks a stale structured Agent plan and retains idempotency for a successful plan', async () => {
  const token = seedAgentToken(
    db,
    '11111111-1111-4111-8111-111111111111',
    's'.repeat(48),
    'Agent',
  );
  expect(
    (
      await PATCH(
        agentRequest(
          token,
          {
            id: 'task-00000001',
            action: 'split',
            children: [child],
            updatedAt: revision - 1,
          },
          'stale',
        ),
      )
    ).status,
  ).toBe(409);
  const input = {
    id: 'task-00000001',
    action: 'split',
    children: [child],
    updatedAt: revision,
  };
  const first = await PATCH(agentRequest(token, input, 'split-once-key'));
  expect(first.status).toBe(200);
  const second = await PATCH(agentRequest(token, input, 'split-once-key'));
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual(await first.json());
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 2,
  });
});
it('rejects source changes between validation and batch even without an editor revision bump', async () => {
  const original = db.batch.bind(db);
  db.batch = async (statements) => {
    db.exec(
      "UPDATE task_acceptance_items SET body = 'Changed requirement', updated_at = 2 WHERE id = 'check-c'",
    );
    return original(statements);
  };
  expect((await POST(request([child, { title: 'D' }]))).status).toBe(409);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 1,
  });
  expect(
    db.sqlite
      .prepare(
        "SELECT task_id, body FROM task_acceptance_items WHERE id = 'check-c'",
      )
      .get(),
  ).toEqual({ task_id: 'task-00000001', body: 'Changed requirement' });
});
it('rejects a reviewer membership change before the transaction', async () => {
  const original = db.batch.bind(db);
  db.batch = async (statements) => {
    db.exec("DELETE FROM project_members WHERE user_id = 'reviewer'");
    return original(statements);
  };
  expect((await POST(request([child]))).status).toBe(409);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 1,
  });
});
it('rolls back children and moved checks if an audit write fails', async () => {
  db.exec(
    "CREATE TRIGGER fail_split BEFORE INSERT ON task_events WHEN NEW.kind = 'task.split' BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;",
  );
  await expect(POST(request([child]))).rejects.toThrow(
    'injected audit failure',
  );
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 1,
  });
  expect(
    db.sqlite
      .prepare(
        "SELECT task_id, completed FROM task_acceptance_items WHERE id = 'check-c'",
      )
      .get(),
  ).toEqual({ task_id: 'task-00000001', completed: 1 });
});
it('rejects non-reviewer members moving pending requirements and permits the designated reviewer', async () => {
  db.exec(`UPDATE tasks SET turn_reason = 'awaiting_acceptance' WHERE id = 'task-00000001';
    INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, evidence, submitted_at)
    VALUES ('task-00000001', 'project-1', 'review-1', 'user-1', 'user-1', 'pending', NULL, '[]', 1);`);
  session = await createSessionToken(
    { id: 'reviewer', login: 'reviewer', name: 'Reviewer', avatarUrl: null },
    sessionSecret,
  );
  expect((await POST(request([child]))).status).toBe(403);
  db.exec("UPDATE task_submissions SET acceptor_user_id = 'reviewer'");
  expect((await POST(request([child]))).status).toBe(201);
});
it('rechecks claim ownership at the atomic write boundary', async () => {
  const token = seedAgentToken(
    db,
    '11111111-1111-4111-8111-111111111111',
    's'.repeat(48),
    'Agent',
  );
  const original = db.batch.bind(db);
  db.batch = async (statements) => {
    if (statements.some((s) => s.query.includes('INSERT INTO tasks'))) {
      db.sqlite
        .prepare(
          `INSERT INTO task_agent_claims (task_id, project_id, token_id, agent_name, lease_expires_at, created_at, updated_at) VALUES ('task-00000001', 'project-1', 'other', 'Other', ?, 1, 1)`,
        )
        .run(Date.now() + 60000);
    }
    return original(statements);
  };
  const result = await PATCH(
    agentRequest(
      token,
      {
        id: 'task-00000001',
        action: 'split',
        children: [child],
        updatedAt: revision,
      },
      'claim-race',
    ),
  );
  expect(result.status).toBe(409);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
    n: 1,
  });
});

it('rejects a child reopening between approval validation and the final write', async () => {
  const split = await POST(request([{ title: 'C' }]));
  expect(split.status).toBe(201);
  const { parent, tasks } = (await split.json()) as {
    parent: TaskRecord;
    tasks: TaskRecord[];
  };
  db.exec('UPDATE task_acceptance_items SET completed = 1');
  db.sqlite
    .prepare("UPDATE tasks SET status = 'shipped' WHERE id = ?")
    .run(tasks[0].id);
  const original = db.batch.bind(db);
  db.batch = async (statements) => {
    db.sqlite
      .prepare("UPDATE tasks SET status = 'building' WHERE id = ?")
      .run(tasks[0].id);
    return original(statements);
  };
  await expect(
    updateTask('project-1', {
      ...parent,
      ownerId: 'user-1',
      status: 'shipped',
      expectedUpdatedAt: parent.updatedAt,
      activity: {
        actor: {
          actorId: 'user-1',
          actorName: 'Alice',
          actorLogin: 'alice',
          actorAvatarUrl: null,
        },
      },
    }),
  ).rejects.toThrow();
  expect((await getTaskById('project-1', parent.id))?.status).toBe('ideas');
});
it('allows parent completion after its own requirements and all children are complete', async () => {
  const split = await POST(request([child]));
  expect(split.status).toBe(201);
  const { parent, tasks } = (await split.json()) as {
    parent: TaskRecord;
    tasks: TaskRecord[];
  };
  db.exec('UPDATE task_acceptance_items SET completed = 1');
  db.sqlite
    .prepare("UPDATE tasks SET status = 'shipped' WHERE id = ?")
    .run(tasks[0].id);
  const result = await updateTask('project-1', {
    ...parent,
    ownerId: 'user-1',
    status: 'shipped',
    expectedUpdatedAt: parent.updatedAt,
    activity: {
      actor: {
        actorId: 'user-1',
        actorName: 'Alice',
        actorLogin: 'alice',
        actorAvatarUrl: null,
      },
    },
  });
  expect(result?.status).toBe('shipped');
});
it('preserves CI workflow requirements while discarding approval proof for the old scope', async () => {
  db.exec(
    "UPDATE task_acceptance_items SET verifier = 'ci', workflow = '42', evidence = 'Old run', verified_by = 'github', ci_head_sha = 'old-head', ci_repository_id = 'repo', ci_updated_at = 1 WHERE id = 'check-c'",
  );
  const result = await POST(request([child]));
  expect(result.status).toBe(201);
  const { tasks } = (await result.json()) as { tasks: TaskRecord[] };
  expect(tasks[0].acceptanceCriteria[0]).toMatchObject({
    id: 'check-c',
    verifier: 'ci',
    workflow: '42',
    completed: false,
  });
  expect(
    db.sqlite
      .prepare(
        "SELECT evidence, verified_by, ci_head_sha, ci_repository_id FROM task_acceptance_items WHERE id = 'check-c'",
      )
      .get(),
  ).toEqual({
    evidence: null,
    verified_by: null,
    ci_head_sha: null,
    ci_repository_id: null,
  });
});
it('retains only one split audit event when concurrent callers share the same clock', async () => {
  const responses = await Promise.all([
    POST(request([child])),
    POST(request([child])),
  ]);
  expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind = 'task.split'",
      )
      .get(),
  ).toEqual({ n: 1 });
});

it('keeps an already accepted historical parent editable without reopening it', async () => {
  const split = await POST(request([{ title: 'Historical child' }]));
  expect(split.status).toBe(201);
  const { parent } = (await split.json()) as { parent: TaskRecord };
  db.sqlite
    .prepare("UPDATE tasks SET status = 'shipped' WHERE id = ?")
    .run(parent.id);
  const result = await updateTask('project-1', {
    ...parent,
    ownerId: 'user-1',
    status: 'shipped',
    note: 'Clarify the accepted release',
    expectedUpdatedAt: parent.updatedAt,
    activity: {
      actor: {
        actorId: 'user-1',
        actorName: 'Alice',
        actorLogin: 'alice',
        actorAvatarUrl: null,
      },
    },
  });
  expect(result).toMatchObject({
    status: 'shipped',
    note: 'Clarify the accepted release',
  });
});

it('submits a merged split child to its own reviewer, not its owner', async () => {
  const response = await POST(request([child]));
  expect(response.status).toBe(201);
  const { tasks } = (await response.json()) as { tasks: TaskRecord[] };
  const childId = tasks[0]!.id;
  db.sqlite
    .prepare(
      "INSERT INTO github_task_links (task_id,project_id,repository_id,kind,item_number,url,title,state,updated_at) VALUES (?,'project-1','repo','pull_request',1,'https://github.com/a/b/pull/1','PR','open',1)",
    )
    .run(childId);
  db.exec(
    "INSERT INTO github_project_repositories (project_id, repository_id, created_at) VALUES ('project-1', 'repo', 1)",
  );
  await updateLinkedTasksFromGitHub({
    repositoryId: 'repo',
    kind: 'pull_request',
    number: 1,
    title: 'PR',
    state: 'merged',
    url: 'https://github.com/a/b/pull/1',
    headSha: 'a'.repeat(40),
  });
  await applyGitHubCompletion({
    projectIds: ['project-1'],
    repositoryId: 'repo',
    kind: 'pull_request',
    number: 1,
    url: 'https://github.com/a/b/pull/1',
    actorLogin: 'alice',
    actorAvatarUrl: null,
  });
  expect(
    db.sqlite
      .prepare(
        "SELECT acceptor_user_id FROM task_submissions WHERE task_id = ? AND status = 'pending'",
      )
      .get(childId),
  ).toEqual({ acceptor_user_id: 'reviewer' });
});
it('lets only the acceptor or a project owner split a pending card, even by title', async () => {
  db.exec(`UPDATE tasks SET turn_reason = 'awaiting_acceptance' WHERE id = 'task-00000001';
    INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, evidence, submitted_at)
    VALUES ('task-00000001', 'project-1', 'review-1', 'user-1', 'user-1', 'pending', NULL, '[]', 1);`);
  session = await createSessionToken(
    { id: 'reviewer', login: 'reviewer', name: 'Reviewer', avatarUrl: null },
    sessionSecret,
  );
  const response = await POST(request([{ title: 'Only a title' }]));
  expect(response.status).toBe(403);
  expect(
    db.sqlite
      .prepare("SELECT snapshot FROM task_submissions WHERE id = 'review-1'")
      .get(),
  ).toEqual({ snapshot: null });
});
it('falls back to a current member when the inherited reviewer has left', async () => {
  db.exec(`INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES ('gone', 'gone', 'Gone', NULL, 1, 1);
    UPDATE tasks SET owner_id = 'gone', reviewer_id = 'gone' WHERE id = 'task-00000001';`);
  const response = await POST(
    request([], { children: undefined, titles: ['A', 'B'] }),
  );
  expect(response.status).toBe(201);
  const { tasks } = (await response.json()) as { tasks: TaskRecord[] };
  expect(tasks.map((t) => t.reviewerId)).toEqual(['user-1', 'user-1']);
});
it('submits to the owner when the stored reviewer has left the project', async () => {
  db.exec(`INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES ('gone', 'gone', 'Gone', NULL, 1, 1);
    UPDATE tasks SET reviewer_id = 'gone' WHERE id = 'task-00000001';`);
  const token = seedAgentToken(
    db,
    '11111111-1111-4111-8111-111111111111',
    's'.repeat(48),
    'Agent',
  );
  const response = await PATCH(
    agentRequest(
      token,
      { id: 'task-00000001', action: 'submit', evidence: ['done'] },
      'submit-departed',
    ),
  );
  expect(response.status).toBe(200);
  expect(
    db.sqlite
      .prepare(
        "SELECT acceptor_user_id FROM task_submissions WHERE task_id = 'task-00000001' AND status = 'pending'",
      )
      .get(),
  ).toEqual({ acceptor_user_id: 'user-1' });
});

it('lets an agent move requirements once the pending submission is stale', async () => {
  db.exec(`UPDATE tasks SET turn_reason = 'awaiting_acceptance' WHERE id = 'task-00000001';
    INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, evidence, submitted_at)
    VALUES ('task-00000001', 'project-1', 'review-1', 'user-1', 'reviewer', 'pending', '{"pullRequests":[],"attachments":[],"evidence":[]}', '[]', 1);`);
  expect(
    (await getTaskById('project-1', 'task-00000001'))?.submission,
  ).toMatchObject({ state: 'stale' });
  const token = seedAgentToken(
    db,
    '11111111-1111-4111-8111-111111111111',
    's'.repeat(48),
    'Agent',
  );
  const response = await PATCH(
    agentRequest(
      token,
      {
        id: 'task-00000001',
        action: 'split',
        children: [child],
        updatedAt: revision,
      },
      'split-stale',
    ),
  );
  expect(response.status).toBeLessThan(300);
  expect(
    db.sqlite
      .prepare("SELECT task_id FROM task_acceptance_items WHERE id = 'check-c'")
      .get(),
  ).not.toEqual({ task_id: 'task-00000001' });
});

it.each([true, false])(
  'rechecks restored submission validity before split writes (move checks: %s)',
  async (moveChecks) => {
    db.exec(`UPDATE tasks SET turn_reason = 'awaiting_acceptance' WHERE id = 'task-00000001';
    INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, evidence, submitted_at)
    SELECT task_id, 'project-1', 'review-1', 'user-1', 'reviewer', 'pending', snapshot, '[]', 1 FROM task_delivery_inputs WHERE task_id = 'task-00000001';
    INSERT INTO task_attachments VALUES ('new-proof', 'project-1', 'task-00000001', 'key', 'proof.txt', 'text/plain', 1, 'user-1', 1, 'file');`);
    expect(
      (await getTaskById('project-1', 'task-00000001'))?.submission?.state,
    ).toBe('stale');
    const token = seedAgentToken(
      db,
      '11111111-1111-4111-8111-111111111111',
      's'.repeat(48),
      'Agent',
    );
    const original = db.batch.bind(db);
    db.batch = async (statements) => {
      if (statements.some((s) => s.query.includes('INSERT INTO tasks'))) {
        db.exec("DELETE FROM task_attachments WHERE id = 'new-proof'");
      }
      return original(statements);
    };
    const response = await PATCH(
      agentRequest(
        token,
        {
          id: 'task-00000001',
          action: 'split',
          updatedAt: revision,
          children: [
            { ...child, acceptanceIds: moveChecks ? child.acceptanceIds : [] },
          ],
        },
        'restored-before-split',
      ),
    );
    expect(response.status).toBe(409);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
      n: 1,
    });
    expect(
      db.sqlite
        .prepare(
          "SELECT task_id FROM task_acceptance_items WHERE id = 'check-c'",
        )
        .get(),
    ).toEqual({ task_id: 'task-00000001' });
  },
);
