import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PATCH, POST } from '@/app/api/task-checklist/route';
import { PATCH as agentPATCH } from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';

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

type Criterion = {
  id: string;
  completed: boolean;
  requiresScreenshot?: true;
  evidence?: string;
  updatedAt: number;
};
type Payload = { acceptanceCriteria: Criterion[]; taskUpdatedAt: number };

describe('screenshot evidence for human checks', () => {
  let db: TestD1Database;
  let session: string;
  let revision = 1_700_000_000_000;

  beforeEach(async () => {
    db = createMigratedDatabase();
    configureEnvironment(db);
    seedProject(db);
    seedTask(db, { updatedAt: revision });
    seedTask(db, { id: 'task-other', updatedAt: revision });
    session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
  });
  afterEach(() => db.close());

  function call(method: 'POST' | 'PATCH', body: Record<string, unknown>) {
    const request = new Request(`${origin}/api/task-checklist`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${SESSION_COOKIE}=${session}`,
        Origin: origin,
      },
      body: JSON.stringify({
        projectId: 'project-1',
        taskId: 'task-00000001',
        taskUpdatedAt: revision,
        ...body,
      }),
    });
    return method === 'POST' ? POST(request) : PATCH(request);
  }
  async function ok(response: Response) {
    expect(response.status).toBeLessThan(300);
    const payload = (await response.json()) as Payload;
    revision = payload.taskUpdatedAt;
    return payload.acceptanceCriteria;
  }
  function attach(name: string, type = 'image/png', task = 'task-00000001') {
    const id = crypto.randomUUID();
    db.sqlite
      .prepare(
        "INSERT INTO task_attachments VALUES (?, 'project-1', ?, ?, ?, ?, 10, 'user-1', 1, 'report')",
      )
      .run(id, task, 'key-' + id, name + '.png', type);
    return `attachment:${id}`;
  }
  const check = (item: Criterion, evidence: string) =>
    call('PATCH', {
      id: item.id,
      completed: true,
      evidence,
      updatedAt: item.updatedAt,
    });
  async function error(response: Response) {
    return {
      status: response.status,
      ...((await response.json()) as Record<string, unknown>),
    };
  }

  it('requires an image on this card before a screenshot check passes', async () => {
    const [item] = await ok(
      await call('POST', {
        body: '手机上首页不溢出',
        verifier: 'human',
        requires: 'screenshot',
      }),
    );
    expect(item).toMatchObject({ requiresScreenshot: true });

    expect(await error(await check(item!, '看过了，没问题'))).toMatchObject({
      status: 400,
      code: 'screenshot_required',
    });
    const text = attach('notes', 'text/plain');
    expect(await error(await check(item!, text))).toMatchObject({
      code: 'screenshot_required',
    });
    const elsewhere = attach('elsewhere', 'image/png', 'task-other');
    expect(await error(await check(item!, elsewhere))).toMatchObject({
      code: 'unknown_attachment',
    });

    const shot = attach('shot-1');
    const [checked] = await ok(await check(item!, `390px 正常\n${shot}`));
    expect(checked).toMatchObject({
      completed: true,
      evidence: `390px 正常\n${shot}`,
    });
  });

  it('limits screenshots and still accepts text alone on an ordinary check', async () => {
    const [item] = await ok(
      await call('POST', { body: '导出正确', verifier: 'human' }),
    );
    expect(item?.requiresScreenshot).toBeUndefined();
    const many = Array.from({ length: 10 }, (_, i) => attach('many-' + i));
    expect(await error(await check(item!, many.join(' ')))).toMatchObject({
      code: 'too_many_screenshots',
    });
    expect(
      await error(await check(item!, `attachment:${crypto.randomUUID()}`)),
    ).toMatchObject({ code: 'unknown_attachment' });
    const [checked] = await ok(await check(item!, 'CSV 打开正常'));
    expect(checked?.completed).toBe(true);
  });

  it('reopens a checked item when its screenshot requirement is added', async () => {
    const [item] = await ok(
      await call('POST', { body: '登录页', verifier: 'human' }),
    );
    const [checked] = await ok(await check(item!, '可以登录'));
    const [changed] = await ok(
      await call('PATCH', {
        id: checked!.id,
        verifier: 'human',
        requires: 'screenshot',
        updatedAt: checked!.updatedAt,
      }),
    );
    expect(changed).toMatchObject({
      completed: false,
      requiresScreenshot: true,
    });
    expect(changed?.evidence).toBeUndefined();
  });

  it('only allows the requirement on human checks', async () => {
    for (const verifier of ['agent', 'ci'])
      expect(
        (
          await call('POST', {
            body: '不适用',
            verifier,
            workflow: verifier === 'ci' ? '123' : undefined,
            requires: 'screenshot',
          })
        ).status,
      ).toBe(400);
    expect(
      (await call('POST', { body: 'x', verifier: 'human', requires: 'video' }))
        .status,
    ).toBe(400);
  });

  it('lets an agent add a check that needs a screenshot', async () => {
    const token = seedAgentToken(
      db,
      '31111111-1111-4111-8111-111111111111',
      's'.repeat(48),
      'Builder',
    );
    const response = await agentPATCH(
      agentRequest(
        token,
        {
          id: 'task-00000001',
          action: 'checklist.add',
          body: '首页截图',
          verifier: 'human',
          requires: 'screenshot',
        },
        crypto.randomUUID(),
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { acceptanceCriteria: Criterion[] };
    };
    expect(body.data.acceptanceCriteria[0]).toMatchObject({
      requiresScreenshot: true,
    });
  });
});
