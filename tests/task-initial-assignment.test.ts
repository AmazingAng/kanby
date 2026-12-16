import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as webCreate, PUT as webUpdate } from '@/app/api/tasks/route';
import {
  PATCH as agentUpdate,
  POST as agentCreate,
} from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { getTask, type TaskRecord } from '@/lib/db';
import { runTaskSubmissionNotifications } from '@/lib/task-submissions';
import { wechatProvider } from '@/lib/integrations/notifications/personal';
import { listTurnQueue } from '@/lib/turns';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

const projectId = 'project-1';
const primary = 'user-2';
const secondary = 'user-3';

describe('initial task assignment', () => {
  let db: TestD1Database;
  let session: string;
  let token: string;
  const sent = vi.fn(
    async (_user: string, _text: string): Promise<string | null> => null,
  );

  beforeEach(async () => {
    db = createMigratedDatabase();
    configureEnvironment(db);
    seedProject(db);
    for (const [id, login, name] of [
      [primary, 'bob', 'Bob'],
      [secondary, 'carol', 'Carol'],
      ['outsider', 'outsider', 'Outsider'],
    ]) {
      db.sqlite
        .prepare(
          'INSERT INTO users (id, login, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)',
        )
        .run(id!, login!, name!);
    }
    db.exec(
      "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('project-1', 'user-2', 'member', 1), ('project-1', 'user-3', 'member', 1)",
    );
    session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    token = seedAgentToken(
      db,
      '21111111-1111-4111-8111-111111111111',
      's'.repeat(48),
      'Test Agent',
    );
    sent.mockClear();
    vi.spyOn(wechatProvider, 'activeUsers').mockImplementation(
      async (ids) => new Set(ids),
    );
    vi.spyOn(wechatProvider, 'send').mockImplementation(sent);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  function web(method: string, body: Record<string, unknown>) {
    return new Request(`${origin}/api/tasks`, {
      method,
      headers: {
        Origin: origin,
        Cookie: `${SESSION_COOKIE}=${session}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ projectId, ...body }),
    });
  }

  function agent(method: string, body: Record<string, unknown>, key?: string) {
    return new Request(`${origin}/api/v1/tasks`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function legacyTaskWithoutTurn() {
    const { id } = seedTask(db);
    const task = await getTask(projectId, id);
    expect(task).not.toBeNull();
    return task!;
  }

  it.each(['web', 'agent'] as const)(
    'starts the default owner’s turn on %s creation',
    async (channel) => {
      const input = { title: 'New work', status: 'building' };
      const response =
        channel === 'web'
          ? await webCreate(web('POST', input))
          : await agentCreate(agent('POST', input));
      expect(response.status).toBe(201);
      const body = (await response.json()) as {
        task?: TaskRecord;
        data?: TaskRecord;
      };
      const task = (body.task ?? body.data)!;
      expect(task).toMatchObject({
        owner: { id: 'user-1' },
        turn: { kind: 'member', user: { id: 'user-1' }, reason: 'developing' },
      });
      expect(await listTurnQueue({ projectId, userId: 'user-1' })).toEqual([
        expect.objectContaining({ type: 'turn', taskId: task.id }),
      ]);
      expect(sent).not.toHaveBeenCalled();
    },
  );

  it('puts the primary owner in their queue and sends the correct card link', async () => {
    const response = await webCreate(
      web('POST', {
        title: 'Shared release',
        status: 'ideas',
        ownerIds: [primary, secondary],
      }),
    );
    expect(response.status).toBe(201);
    const { task } = (await response.json()) as { task: TaskRecord };
    expect(task).toMatchObject({
      number: 1,
      owner: { id: primary },
      owners: [{ id: primary }, { id: secondary }],
      turn: { kind: 'member', user: { id: primary }, reason: 'developing' },
    });
    const queue = await listTurnQueue({ projectId, userId: primary });
    expect(queue).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: task.id })]),
    );
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenCalledWith(
      'user-1',
      expect.stringContaining('交接回执'),
    );
    expect(sent).toHaveBeenCalledWith(
      primary,
      expect.stringContaining(`${origin}/project-one/board?task=KANBY-1`),
    );
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE kind = 'turn.changed'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it('honors an explicit first-turn member and replays the create without notification', async () => {
    const input = {
      title: 'Review setup',
      ownerId: primary,
      turnUserId: secondary,
    };
    const send = () =>
      agentCreate(agent('POST', input, 'same-assigned-create'));
    const first = await send();
    const repeat = await send();
    expect(first.status).toBe(201);
    expect(repeat.status).toBe(201);
    const data = (await first.json()) as { data: TaskRecord };
    expect(await repeat.json()).toEqual(data);
    expect(data.data).toMatchObject({
      owner: { id: primary },
      turn: { user: { id: secondary } },
    });
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenCalledWith(
      'user-1',
      expect.stringContaining('交接回执'),
    );
    expect(sent).toHaveBeenCalledWith(secondary, expect.any(String));
  });

  it('uses the first explicit assignment after creation and keeps that turn through reassignment', async () => {
    const task = await legacyTaskWithoutTurn();
    expect(task.owner.id).toBe('user-1');
    expect(task.turn).toBeUndefined();
    const first = await agentUpdate(
      agent('PATCH', { id: task.id, action: 'update', ownerId: primary }),
    );
    expect(first.status).toBe(200);
    expect(((await first.json()) as { data: TaskRecord }).data).toMatchObject({
      turn: { user: { id: primary } },
    });
    const later = await agentUpdate(
      agent('PATCH', { id: task.id, action: 'update', ownerId: secondary }),
    );
    expect(later.status).toBe(200);
    expect(((await later.json()) as { data: TaskRecord }).data).toMatchObject({
      owner: { id: secondary },
      turn: { user: { id: primary } },
    });
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenCalledWith(
      'user-1',
      expect.stringContaining('交接回执'),
    );
  });

  it('starts the first turn only once per card', async () => {
    const task = await legacyTaskWithoutTurn();
    // A card that already had turns (for example one cleared by an older
    // version) is not treated as new when its owner changes.
    db.sqlite
      .prepare(
        `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_name, summary, created_at)
         VALUES ('old-turn', 'project-1', ?, 'user', 'turn.changed', 'Alice', 'Alice 清除了轮次', 1)`,
      )
      .run(task.id);
    const response = await agentUpdate(
      agent('PATCH', { id: task.id, action: 'update', ownerId: primary }),
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { data: TaskRecord }).data.turn,
    ).toBeUndefined();
    expect(sent).not.toHaveBeenCalled();
  });

  it('refuses to clear the turn of an open card', async () => {
    const task = await legacyTaskWithoutTurn();
    const cleared = await agentUpdate(
      agent('PATCH', { id: task.id, action: 'handoff', to: 'none' }),
    );
    expect(cleared.status).toBe(400);
    expect(await cleared.json()).toMatchObject({
      error: { code: 'turn_required' },
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it('initializes a self-assigned card silently and leaves a shipped card without a turn', async () => {
    const self = await webCreate(
      web('POST', { title: 'Mine', status: 'ideas', ownerIds: ['user-1'] }),
    );
    expect(
      ((await self.json()) as { task: TaskRecord }).task.turn,
    ).toMatchObject({
      user: { id: 'user-1' },
    });
    const shipped = await webCreate(
      web('POST', {
        title: 'Already done',
        status: 'shipped',
        ownerIds: [primary],
      }),
    );
    const { task } = (await shipped.json()) as { task: TaskRecord };
    expect(task.owner.id).toBe(primary);
    expect(task.turn).toBeUndefined();
    expect(sent).not.toHaveBeenCalled();
  });

  it('rejects an owner or first-turn recipient outside the project without creating a card', async () => {
    const badOwner = await webCreate(
      web('POST', {
        title: 'Invalid owner',
        status: 'ideas',
        ownerIds: ['outsider'],
      }),
    );
    expect(badOwner.status).toBe(404);
    const badTurn = await agentCreate(
      agent('POST', {
        title: 'Invalid turn',
        ownerId: primary,
        turnUserId: 'outsider',
      }),
    );
    expect(badTurn.status).toBe(404);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
      n: 0,
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it('leaves the turn empty when adding a co-owner without changing the primary owner', async () => {
    const task = await legacyTaskWithoutTurn();
    const response = await agentUpdate(
      agent('PATCH', {
        id: task.id,
        action: 'update',
        ownerIds: ['user-1', primary],
      }),
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { data: TaskRecord }).data,
    ).toMatchObject({ owners: [{ id: 'user-1' }, { id: primary }] });
    expect(await listTurnQueue({ projectId, userId: primary })).toEqual([]);
    expect(sent).not.toHaveBeenCalled();
  });

  it('rolls back the assigned card when persisting the notification fails', async () => {
    db.exec(`CREATE TRIGGER abort_assignment_notice BEFORE INSERT ON task_event_outbox
             BEGIN SELECT RAISE(ABORT, 'outbox write failed'); END`);
    await expect(
      webCreate(
        web('POST', {
          title: 'Atomic card',
          status: 'ideas',
          ownerIds: [primary],
        }),
      ),
    ).rejects.toThrow('outbox write failed');
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({
      n: 0,
    });
    expect(
      db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_events').get(),
    ).toEqual({ n: 0 });
    const original = await legacyTaskWithoutTurn();
    await expect(
      agentUpdate(
        agent('PATCH', { id: original.id, action: 'update', ownerId: primary }),
      ),
    ).rejects.toThrow('outbox write failed');
    expect(
      db.sqlite
        .prepare('SELECT owner_id, turn_user_id FROM tasks WHERE id = ?')
        .get(original.id),
    ).toEqual({
      owner_id: 'user-1',
      turn_user_id: null,
    });
    expect(sent).not.toHaveBeenCalled();
  });

  it('does not retry an assignment notification after the card is complete', async () => {
    sent.mockResolvedValueOnce('temporary error');
    const response = await webCreate(
      web('POST', {
        title: 'Done promptly',
        status: 'ideas',
        ownerIds: [primary],
      }),
    );
    expect(response.status).toBe(201);
    const { task } = (await response.json()) as { task: TaskRecord };
    expect(sent).toHaveBeenCalledTimes(1);
    const completed = await webUpdate(
      web('PUT', {
        id: task.id,
        title: task.title,
        status: 'shipped',
        ownerIds: [primary],
        updatedAt: task.updatedAt,
        tag: '产品',
      }),
    );
    expect(completed.status).toBe(200);
    db.exec('UPDATE task_event_outbox SET next_attempt_at = 0');
    await runTaskSubmissionNotifications();
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenLastCalledWith(
      'user-1',
      expect.stringContaining('已停止投递'),
    );
    expect(
      db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_event_outbox').get(),
    ).toEqual({ n: 0 });
  });

  it('does not retry an assignment notification after the card is complete even with a retained legacy turn', async () => {
    sent.mockResolvedValueOnce('temporary error');
    const response = await webCreate(
      web('POST', {
        title: 'Legacy completion',
        status: 'ideas',
        ownerIds: [primary],
      }),
    );
    expect(response.status).toBe(201);
    expect(sent).toHaveBeenCalledTimes(1);
    // Older completions could retain their assignment. Independently enforce
    // completion suppression, even when turn-based suppression cannot help.
    const turn = db.sqlite
      .prepare(
        'SELECT turn_kind,turn_user_id,turn_reason,turn_since FROM tasks',
      )
      .get() as {
      turn_kind: string;
      turn_user_id: string;
      turn_reason: string;
      turn_since: number;
    };
    db.exec(
      "UPDATE tasks SET status='shipped'; UPDATE task_event_outbox SET next_attempt_at=0",
    );
    db.sqlite
      .prepare(
        'UPDATE tasks SET turn_kind=?,turn_user_id=?,turn_reason=?,turn_since=?',
      )
      .run(
        turn.turn_kind,
        turn.turn_user_id,
        turn.turn_reason,
        turn.turn_since,
      );
    await runTaskSubmissionNotifications();
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenLastCalledWith(
      'user-1',
      expect.stringContaining('已停止投递'),
    );
    expect(
      db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_event_outbox').get(),
    ).toEqual({ n: 0 });
  });

  it('atomically records just the winning assignment under concurrent edits', async () => {
    const task = await legacyTaskWithoutTurn();
    const change = (ownerId: string) =>
      webUpdate(
        web('PUT', {
          id: task.id,
          title: task.title,
          status: 'ideas',
          ownerIds: [ownerId],
          updatedAt: task.updatedAt,
          tag: '产品',
        }),
      );
    const responses = await Promise.all([change(primary), change(secondary)]);
    expect(
      responses.map((response) => response.status).sort((a, b) => a - b),
    ).toEqual([200, 409]);
    const { task: winner } = (await responses
      .find((response) => response.ok)!
      .json()) as { task: TaskRecord };
    expect(winner.turn?.user.id).toBe(winner.owner.id);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenCalledWith(
      'user-1',
      expect.stringContaining('交接回执'),
    );
    expect(sent).toHaveBeenCalledWith(winner.owner.id, expect.any(String));
  });
});
