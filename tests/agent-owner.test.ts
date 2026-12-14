import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  GET as agentsGET,
  POST as assignPOST,
} from '@/app/api/task-agent/route';
import { POST as answerPOST } from '@/app/api/task-decisions/route';
import { GET as tasksGET, PATCH } from '@/app/api/v1/tasks/route';
import { authenticateAgent, setAgentStatus } from '@/lib/agent';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { listTasks } from '@/lib/db';
import { nextRecommendations } from '@/lib/next-recommendations';
import { runTaskCommand } from '@/lib/task-commands';

import {
  applyMigrationFile,
  applyMigrations,
  createMigratedDatabase,
  TestD1Database,
} from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

const builderId = '11111111-1111-4111-8111-111111111111';
const reviewerId = '22222222-2222-4222-8222-222222222222';
const taskId = 'task-00000001';
const users = {
  alice: { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
  bob: { id: 'user-2', login: 'bob', name: 'Bob', avatarUrl: null },
};

describe('responsible agent', () => {
  let database: TestD1Database;
  let builder: string;
  let reviewer: string;
  let keys = 0;

  beforeEach(() => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    seedProject(database);
    seedTask(database);
    database.exec(
      "INSERT INTO users(id,login,name,created_at,updated_at) VALUES ('user-2','bob','Bob',1,1); INSERT INTO project_members VALUES ('project-1','user-2','member',1)",
    );
    builder = seedAgentToken(database, builderId, 'a'.repeat(48), 'builder');
    reviewer = seedAgentToken(database, reviewerId, 'b'.repeat(48), 'reviewer');
  });
  afterEach(() => database.close());

  async function act(
    token: string,
    action: string,
    body: Record<string, unknown> = {},
    id = taskId,
  ) {
    const response = await PATCH(
      agentRequest(token, { id, action, ...body }, `key-${keys++}`),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        ok: boolean;
        data?: {
          claim?: { owned: boolean };
          task?: { agent?: { id: string; label: string } };
          decision?: { id: string };
        };
        error?: { code: string };
      },
    };
  }

  async function web(
    user: keyof typeof users,
    path: string,
    method: string,
    body?: unknown,
  ) {
    return new Request(`${origin}${path}`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE}=${await createSessionToken(users[user], sessionSecret)}`,
        Origin: origin,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function assign(user: keyof typeof users, agentId: unknown) {
    const response = await assignPOST(
      await web(user, '/api/task-agent', 'POST', {
        projectId: 'project-1',
        taskId,
        agentId,
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        agent?: { id: string } | null;
        code?: string;
      },
    };
  }

  async function next(token: string) {
    const identity = await authenticateAgent(
      new Request(`${origin}/api/v1/next`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      'task:read',
    );
    const result = await nextRecommendations(identity!);
    return [result.recommendation, ...result.alternatives]
      .filter(Boolean)
      .map((choice) => [choice!.taskId, choice!.action]);
  }

  const owner = (id = taskId) =>
    (
      database.sqlite
        .prepare('SELECT agent_id FROM tasks WHERE id = ?')
        .get(id) as { agent_id: string | null }
    ).agent_id;
  const assignedEvents = () =>
    database.sqlite
      .prepare(
        "SELECT source, metadata FROM task_events WHERE task_id = ? AND kind = 'task.agent_assigned' ORDER BY created_at, id",
      )
      .all(taskId) as Array<{ source: string; metadata: string }>;

  const delegate = async (tokenId = builderId, since: number | null = null) => {
    const { POST } = await import('@/app/api/task-turn/route');
    return POST(
      await web('bob', '/api/task-turn', 'POST', {
        taskId,
        projectId: 'project-1',
        to: { kind: 'agent', userId: 'user-1', tokenId },
        reason: 'developing',
        note: '实现搜索',
        delegate: { since, agentId: null },
      }),
    );
  };
  it.each(['ideas', 'building'])(
    'delegates %s to one exact agent across sponsors',
    async (status) => {
      database.exec(
        `UPDATE tasks SET status='${status}',turn_kind='member',turn_reason='developing',turn_user_id='user-2',turn_since=123`,
      );
      expect((await delegate(builderId, 123)).status).toBe(200);
      expect(owner()).toBe(builderId);
      expect(await next(builder)).toEqual([[taskId, 'turn']]);
      expect(await next(reviewer)).toEqual([]);
      expect((await listTasks('project-1'))[0]?.turn).toMatchObject({
        tokenId: builderId,
        note: '实现搜索',
      });
      expect(assignedEvents()).toHaveLength(1);
    },
  );
  it('commits just one racing delegation', async () => {
    const results = await Promise.all([delegate(), delegate(reviewerId)]);
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    expect(assignedEvents()).toHaveLength(1);
    expect((await listTasks('project-1'))[0]?.turn?.tokenId).toBe(owner());
  });
  it.each([
    "UPDATE agent_tokens SET scopes='task:read'",
    "UPDATE tasks SET status='shipped'",
    "UPDATE tasks SET turn_kind='member',turn_reason='blocked',turn_user_id='user-1'",
    "UPDATE tasks SET agent_id='" + reviewerId + "'",
    "UPDATE tasks SET turn_kind='member',turn_reason='awaiting_decision',turn_user_id='user-1'",
    'UPDATE agent_tokens SET revoked_at=1',
  ])('refuses unsafe delegation %s', async (sql) => {
    database.exec(sql);
    const before = owner();
    expect((await delegate()).status).toBe(409);
    expect(owner()).toBe(before);
    expect(assignedEvents()).toHaveLength(0);
  });
  it('does not take over a live claim or accept a malformed delegate', async () => {
    expect((await delegate('')).status).toBe(400);
    await act(reviewer, 'claim');
    expect((await delegate()).status).toBe(409);
    expect(owner()).toBe(reviewerId);
  });

  it('makes the first claiming agent responsible and keeps it after the lease', async () => {
    const claimed = await act(builder, 'claim');
    expect(claimed.status).toBe(200);
    expect(claimed.body.data?.claim?.owned).toBe(true);
    expect(claimed.body.data?.task?.agent).toMatchObject({
      id: builderId,
      label: 'Alice 的 builder',
    });
    expect(owner()).toBe(builderId);
    expect(assignedEvents()).toHaveLength(1);
    expect(JSON.parse(assignedEvents()[0]!.metadata)).toMatchObject({
      agentId: builderId,
      via: 'claim',
    });

    // The lease ends; another agent claims, but the owner stays.
    expect((await act(builder, 'release')).status).toBe(200);
    const again = await act(reviewer, 'claim');
    expect(again.body.data?.claim?.owned).toBe(false);
    expect(owner()).toBe(builderId);
    expect(assignedEvents()).toHaveLength(1);

    const [task] = await listTasks('project-1');
    expect(task?.agent).toMatchObject({
      id: builderId,
      status: 'active',
      available: true,
    });
    const read = await tasksGET(
      new Request(`${origin}/api/v1/tasks?id=${taskId}`, {
        headers: { Authorization: `Bearer ${builder}` },
      }),
    );
    expect(
      ((await read.json()) as { data: { agent?: { id: string } } }).data.agent
        ?.id,
    ).toBe(builderId);
  });

  it('lets any member reassign or clear the owner, but not an agent', async () => {
    const listing = (await (
      await agentsGET(
        await web('bob', '/api/task-agent?projectId=project-1', 'GET'),
      )
    ).json()) as { agents: Array<{ id: string; label: string }> };
    expect(listing.agents.map((agent) => agent.id).sort()).toEqual(
      [builderId, reviewerId].sort(),
    );

    expect(await assign('bob', reviewerId)).toMatchObject({
      status: 200,
      body: { agent: { id: reviewerId } },
    });
    expect(owner()).toBe(reviewerId);
    // Claiming an owned card does not take it over.
    expect((await act(builder, 'claim')).body.data?.claim?.owned).toBe(false);
    expect(owner()).toBe(reviewerId);

    expect((await assign('bob', 'missing-agent')).body.code).toBe(
      'invalid_agent',
    );
    expect((await assign('bob', 42)).status).toBe(400);
    await expect(
      runTaskCommand(
        'project-1',
        {
          kind: 'agent',
          identity: (await authenticateAgent(
            new Request(origin, {
              headers: { Authorization: `Bearer ${builder}` },
            }),
            'task:write',
          ))!,
        },
        { type: 'agent.assign', taskId, agentId: builderId },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'requires_human' });

    expect(await assign('alice', null)).toMatchObject({
      status: 200,
      body: { agent: null },
    });
    expect(owner()).toBeNull();
    expect(assignedEvents().map((event) => event.source)).toEqual([
      'user',
      'user',
    ]);

    // Outsiders cannot list or assign.
    database.exec("DELETE FROM project_members WHERE user_id = 'user-2'");
    expect(
      (
        await agentsGET(
          await web('bob', '/api/task-agent?projectId=project-1', 'GET'),
        )
      ).status,
    ).toBe(403);
    expect((await assign('bob', builderId)).status).toBe(403);
  });

  it('refuses finished cards and frees cards of a retired agent', async () => {
    expect((await assign('alice', builderId)).status).toBe(200);
    expect(
      await setAgentStatus({
        projectId: 'project-1',
        agentId: builderId,
        status: 'paused',
        actorUserId: 'user-1',
        canManageProject: true,
      }),
    ).toBe(true);
    expect(owner()).toBe(builderId);
    expect((await listTasks('project-1'))[0]?.agent).toMatchObject({
      status: 'paused',
      available: false,
    });

    expect(
      await setAgentStatus({
        projectId: 'project-1',
        agentId: builderId,
        status: 'retired',
        actorUserId: 'user-1',
        canManageProject: true,
      }),
    ).toBe(true);
    expect(owner()).toBeNull();
    expect((await assign('alice', builderId)).body.code).toBe('invalid_agent');

    database.exec(`UPDATE tasks SET status = 'shipped' WHERE id = '${taskId}'`);
    expect((await assign('alice', reviewerId)).body.code).toBe('task_finished');
  });

  it('queues owned cards and answered questions, and skips cards others own', async () => {
    seedTask(database, { id: 'task-00000002', title: 'Owned by reviewer' });
    seedTask(database, { id: 'task-00000003', title: 'Unowned' });
    database.exec(
      `UPDATE tasks SET agent_id = '${builderId}' WHERE id = '${taskId}';
       UPDATE tasks SET agent_id = '${reviewerId}' WHERE id = 'task-00000002';`,
    );
    const builderQueue = await next(builder);
    expect(builderQueue).toContainEqual([taskId, 'owned']);
    expect(builderQueue).toContainEqual(['task-00000003', 'claim']);
    expect(builderQueue.map(([id]) => id)).not.toContain('task-00000002');
    // Owned work comes before new claims.
    expect(builderQueue[0]).toEqual([taskId, 'owned']);

    // A card owned by an agent that can no longer act is open to others.
    database.exec(
      `UPDATE agents SET status = 'paused' WHERE id = '${reviewerId}'`,
    );
    expect(await next(builder)).toContainEqual(['task-00000002', 'claim']);

    // Asking hands the card to Alice; her answer returns it as 'answer'.
    const asked = await act(builder, 'ask', { question: 'CSV or XLSX?' });
    expect(asked.status).toBe(200);
    expect((await next(builder)).map(([id]) => id)).not.toContain(taskId);
    const answered = await answerPOST(
      await web('alice', '/api/task-decisions', 'POST', {
        projectId: 'project-1',
        taskId,
        decisionId: asked.body.data!.decision!.id,
        answer: 'CSV',
      }),
    );
    expect(answered.status).toBe(200);
    expect((await next(builder))[0]).toEqual([taskId, 'answer']);
  });
});

describe('responsible agent migration', () => {
  it('makes agents holding a claim on open cards their owners', () => {
    const database = new TestD1Database();
    applyMigrations(database, 45);
    seedProject(database);
    seedAgentToken(database, builderId, 'a'.repeat(48), 'builder');
    for (const [id, status] of [
      ['open-card', 'building'],
      ['shipped-card', 'shipped'],
      ['unclaimed', 'ideas'],
    ])
      database.exec(
        `INSERT INTO tasks (id, project_id, title, note, tag, owner_id, owner_login, owner_name, status, position, created_at, updated_at, created_by)
         VALUES ('${id}', 'project-1', '${id}', '', '产品', 'user-1', 'alice', 'Alice', '${status}', 0, 1, 1, 'user-1')`,
      );
    for (const id of ['open-card', 'shipped-card'])
      database.exec(
        `INSERT INTO task_agent_claims (task_id, project_id, token_id, agent_name, lease_expires_at, created_at, updated_at)
         VALUES ('${id}', 'project-1', '${builderId}', 'builder', 1, 1, 1)`,
      );
    applyMigrationFile(database, '0046_task_agent_owner.sql');
    const rows = database.sqlite
      .prepare('SELECT id, agent_id FROM tasks ORDER BY id')
      .all();
    expect(rows).toEqual([
      { id: 'open-card', agent_id: builderId },
      { id: 'shipped-card', agent_id: null },
      { id: 'unclaimed', agent_id: null },
    ]);
    database.close();
  });
});
