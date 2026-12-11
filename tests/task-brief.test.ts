import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { POST as webBrief } from '@/app/api/task-brief/route';
import { PATCH as agentPatch } from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { getTaskById } from '@/lib/db';
import { activityVisibility, listTurnQueue } from '@/lib/turns';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

const projectId = 'project-1';
const id = 'task-00000001';

describe('card brief and structured progress', () => {
  let db: TestD1Database;
  let token: string;
  let sequence = 0;

  beforeEach(() => {
    db = createMigratedDatabase();
    configureEnvironment(db);
    seedProject(db);
    seedTask(db);
    token = seedAgentToken(
      db,
      '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
      'e'.repeat(48),
      'Codex',
    );
    db.sqlite.exec(`
      INSERT INTO users (id, login, name, created_at, updated_at) VALUES ('reviewer', 'bob', 'Bob', 1, 1);
      INSERT INTO project_members VALUES ('project-1', 'reviewer', 'member', 1);
    `);
  });
  afterEach(() => db.close());

  async function agent(body: Record<string, unknown>) {
    const response = await agentPatch(
      agentRequest(token, { id, ...body }, `brief-${++sequence}`),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        data?: Record<string, unknown>;
        error?: { code: string };
      },
    };
  }
  const events = (kind: string) =>
    db.sqlite
      .prepare(
        'SELECT id, summary, body, metadata FROM task_events WHERE task_id = ? AND kind = ? ORDER BY created_at',
      )
      .all(id, kind) as {
      id: string;
      summary: string;
      body: string | null;
      metadata: string | null;
    }[];

  it('lets an agent rewrite the brief without touching the card revision', async () => {
    const before = (await getTaskById(projectId, id))!.updatedAt;
    const written = await agent({
      action: 'brief',
      brief: '  接口已完成，等 @bob 确认文案。  ',
    });
    expect(written).toMatchObject({
      status: 200,
      body: {
        data: {
          changed: true,
          brief: {
            text: '接口已完成，等 @bob 确认文案。',
            updatedBy: 'Alice 的 Codex',
          },
        },
      },
    });
    const task = await getTaskById(projectId, id);
    expect(task?.updatedAt).toBe(before);
    expect(task?.brief?.text).toBe('接口已完成，等 @bob 确认文案。');
    expect(events('brief.updated')).toEqual([
      expect.objectContaining({
        summary: 'Alice 的 Codex 更新了当前状态',
        body: '接口已完成，等 @bob 确认文案。',
      }),
    ]);
    // The brief is part of the conversation agents read as unread.
    expect(activityVisibility('brief.updated')).toBe('conversation');

    // The same text again changes and records nothing.
    expect(
      (
        await agent({
          action: 'brief',
          brief: '接口已完成，等 @bob 确认文案。',
        })
      ).body.data,
    ).toMatchObject({ changed: false });
    expect(events('brief.updated')).toHaveLength(1);

    expect(
      await agent({ action: 'brief', brief: 'x'.repeat(1001) }),
    ).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_brief' } },
    });
    expect(await agent({ action: 'brief' })).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_brief' } },
    });
  });

  it('lets a member rewrite and clear the brief from the board', async () => {
    const session = await createSessionToken(
      { id: 'reviewer', login: 'bob', name: 'Bob', avatarUrl: null },
      sessionSecret,
    );
    const post = (body: Record<string, unknown>) =>
      webBrief(
        new Request(`${origin}/api/task-brief`, {
          method: 'POST',
          headers: {
            Cookie: `${SESSION_COOKIE}=${session}`,
            Origin: origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ projectId, taskId: id, ...body }),
        }),
      );
    const written = await post({ brief: '文案已确认' });
    expect(await written.json()).toEqual({
      brief: {
        text: '文案已确认',
        updatedBy: 'Bob',
        updatedAt: expect.any(Number),
      },
    });
    const cleared = await post({ brief: '' });
    expect(await cleared.json()).toEqual({ brief: null });
    expect((await getTaskById(projectId, id))?.brief).toBeUndefined();
    expect(events('brief.updated').map((event) => event.summary)).toEqual([
      'Bob 更新了当前状态',
      'Bob 清空了当前状态',
    ]);
    expect((await post({})).status).toBe(400);
    expect((await post({ brief: 'x', taskId: 'missing-task' })).status).toBe(
      404,
    );
  });

  it('records the conclusion, next step and who is needed, and notifies them', async () => {
    const recorded = await agent({
      action: 'progress',
      message: '接口和测试已完成',
      next: '补充文档',
      needs: '@bob 确认文案',
    });
    expect(recorded).toMatchObject({
      status: 200,
      body: {
        data: {
          message: '接口和测试已完成\n下一步：补充文档\n需要：@bob 确认文案',
          mentions: [{ kind: 'member', login: 'bob', userId: 'reviewer' }],
        },
      },
    });
    const [progress] = events('agent.progress');
    expect(progress?.body).toBe(
      '接口和测试已完成\n下一步：补充文档\n需要：@bob 确认文案',
    );
    expect(JSON.parse(progress!.metadata!)).toMatchObject({
      progress: {
        conclusion: '接口和测试已完成',
        next: '补充文档',
        needs: '@bob 确认文案',
      },
    });
    expect(
      db.sqlite
        .prepare(
          'SELECT target_user_id, event_id, resolved_at FROM task_mentions WHERE task_id = ?',
        )
        .all(id),
    ).toEqual([
      { target_user_id: 'reviewer', event_id: progress!.id, resolved_at: null },
    ]);
    // Bob is asked on his queue, quoting the progress.
    expect(await listTurnQueue({ projectId, userId: 'reviewer' })).toEqual([
      expect.objectContaining({
        type: 'mention',
        mention: expect.objectContaining({
          by: 'Alice 的 Codex',
          body: '接口和测试已完成\n下一步：补充文档\n需要：@bob 确认文案',
        }),
      }),
    ]);

    // Plain progress stays as it was.
    const plain = await agent({ action: 'progress', message: '只是进展' });
    expect(plain.body.data).toMatchObject({
      message: '只是进展',
      metadata: null,
      mentions: [],
    });
    expect(
      await agent({ action: 'progress', message: 'ok', next: 'x'.repeat(501) }),
    ).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_progress' } },
    });
    expect(
      await agent({ action: 'progress', message: 'ok', needs: 3 }),
    ).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_progress' } },
    });
  });
});
