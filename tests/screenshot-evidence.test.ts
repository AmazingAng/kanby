import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DELETE as removeAttachment } from '@/app/api/attachments/route';
import { deleteTaskAttachment, updateTask } from '@/lib/db';
import { runStageReview, listStageReviews } from '@/lib/stage-reviews';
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

  const requiredItem = async () =>
    (
      await ok(
        await call('POST', {
          body: 'proof',
          verifier: 'human',
          requires: 'screenshot',
        }),
      )
    )[0]!;
  const remove = (ref: string) =>
    removeAttachment(
      new Request(origin + '/api/attachments', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Cookie: SESSION_COOKIE + '=' + session,
          Origin: origin,
        },
        body: JSON.stringify({ id: ref.slice(11), projectId: 'project-1' }),
      }),
    );
  const ship = () =>
    updateTask('project-1', {
      id: 'task-00000001',
      title: 'Original',
      note: '',
      tag: '产品',
      ownerId: 'user-1',
      status: 'shipped',
      expectedUpdatedAt: revision,
      requireCompleteChecklist: true,
    });
  const actor = {
    kind: 'human' as const,
    userId: 'user-1',
    actorId: 'user-1',
    name: 'Alice',
  };
  const stage = {
    taskId: 'task-00000001',
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Stage A',
    scope: 'verify stage A',
    reviewerId: 'user-1',
    pullRequests: [],
    evidence: ['dev build'],
    required: true,
  };
  async function approveStage(id: string) {
    const review = await runStageReview('project-1', actor, {
      action: 'create',
      ...stage,
      acceptanceIds: [id],
    });
    return runStageReview('project-1', actor, {
      action: 'approve',
      taskId: stage.taskId,
      id: stage.id,
      revision: review.revision,
      note: 'verified',
    });
  }
  const state = async () =>
    (await listStageReviews('project-1', stage.taskId))[0]!.state;
  it('protects a referenced screenshot until the last checked item is reopened', async () => {
    const item = await requiredItem();
    const shot = attach('proof');
    const [checked] = await ok(await check(item, shot.toUpperCase()));
    expect(await error(await remove(shot))).toMatchObject({
      status: 409,
      code: 'attachment_in_use',
    });
    expect(
      db.sqlite.prepare('SELECT COUNT(*) n FROM task_attachments').get(),
    ).toEqual({ n: 1 });
    await ok(
      await call('PATCH', {
        id: item.id,
        updatedAt: checked!.updatedAt,
        completed: false,
      }),
    );
    expect(
      await deleteTaskAttachment(shot.slice(11), 'project-1'),
    ).toBeTruthy();
  });
  it('blocks shipping and invalidates a stage if a required image was already lost', async () => {
    const item = await requiredItem();
    const shot = attach('proof');
    await ok(await check(item, shot));
    expect((await approveStage(item.id)).state).toBe('accepted');
    db.exec('DELETE FROM task_attachments');
    expect(await state()).toBe('stale');
    db.exec('DELETE FROM task_stage_reviews');
    await expect(ship()).rejects.toMatchObject({
      code: 'acceptance_incomplete',
    });
  });
  it('rechecks all attachment ids if deletion wins a concurrent check', async () => {
    const item = await requiredItem();
    const shot = attach('proof'),
      other = attach('other');
    const batch = db.batch.bind(db);
    db.batch = async (statements) => {
      if (statements[0].query.includes('UPDATE task_acceptance_items SET body'))
        db.sqlite
          .prepare('DELETE FROM task_attachments WHERE id=?')
          .run(shot.slice(11));
      return batch(statements);
    };
    expect((await check(item, shot + ' ' + other)).status).toBe(409);
    expect(
      db.sqlite.prepare('SELECT completed FROM task_acceptance_items').get(),
    ).toEqual({ completed: 0 });
  });
  it.each(['legacy', 'current'])(
    'requires new stage approval after the screenshot requirement changes and is rechecked (%s)',
    async (format) => {
      const item = await requiredItem();
      const [checked] = await ok(await check(item, attach('proof')));
      const accepted = await approveStage(item.id);
      expect(accepted.state).toBe('accepted');
      if (format === 'legacy') {
        // Before the fix, required and optional human checks looked identical.
        db.sqlite.prepare('UPDATE task_stage_reviews SET snapshot=?').run(
          JSON.stringify({
            checks: [[item.id, 'proof', 'human', null, null, null]],
            prs: [],
          }),
        );
        expect(await state()).toBe('stale');
      }
      const [changed] = await ok(
        await call('PATCH', {
          id: item.id,
          verifier: 'human',
          requires: 'any',
          updatedAt: checked!.updatedAt,
        }),
      );
      expect(await state()).toBe('stale');
      await ok(await check(changed!, 'text only'));
      expect(await state()).toBe('stale');
      await expect(ship()).rejects.toMatchObject({
        code: 'stage_reviews_incomplete',
      });
      const pending = await runStageReview('project-1', actor, {
        action: 'resubmit',
        evidence: ['new check'],
        taskId: stage.taskId,
        id: stage.id,
        revision: accepted.revision,
      });
      await runStageReview('project-1', actor, {
        action: 'approve',
        taskId: stage.taskId,
        id: stage.id,
        revision: pending.revision,
        note: 'verified again',
      });
      expect(await state()).toBe('accepted');
    },
  );
  it('matches existing optional screenshot snapshots and ignores changes to unselected checks', async () => {
    const [item] = await ok(
      await call('POST', { body: 'plain', verifier: 'human' }),
    );
    const [completed] = await ok(await check(item!, 'done'));
    await approveStage(item!.id);
    const snapshot = db.sqlite
      .prepare('SELECT snapshot FROM task_stage_reviews')
      .get()?.snapshot;
    expect(snapshot).toEqual(
      JSON.stringify({
        checks: [[item!.id, 'plain', 'human', null, null, null]],
        prs: [],
      }),
    );
    await requiredItem();
    expect(await state()).toBe('accepted');
    const [selected] = await ok(
      await call('PATCH', {
        id: item!.id,
        updatedAt: completed!.updatedAt,
        verifier: 'human',
        requires: 'screenshot',
      }),
    );
    await ok(await check(selected!, attach('fresh')));
    expect(await state()).toBe('stale');
  });
  it('rejects a missing image at the final ship write even after the readiness check', async () => {
    const item = await requiredItem();
    await ok(await check(item, attach('proof')));
    const batch = db.batch.bind(db);
    db.batch = async (statements) => {
      if (
        statements.some((stmt) => stmt.query.includes('UPDATE tasks SET title'))
      )
        db.exec('DELETE FROM task_attachments');
      return batch(statements);
    };
    await expect(ship()).rejects.toThrow();
    expect(
      db.sqlite
        .prepare('SELECT status FROM tasks WHERE id=?')
        .get(stage.taskId),
    ).toEqual({ status: 'ideas' });
    expect(
      db.sqlite.prepare('SELECT COUNT(*) n FROM task_attachments').get(),
    ).toEqual({ n: 0 });
  });
  it('accepts nine images and 600 characters but not excess text', async () => {
    const item = await requiredItem();
    const shots = Array.from({ length: 9 }, () => attach('test')).join('\n');
    expect((await check(item, '中'.repeat(1001) + '\n' + shots)).status).toBe(
      400,
    );
    const evidence = '中'.repeat(600) + '\n' + shots;
    expect((await ok(await check(item, evidence)))[0]).toMatchObject({
      completed: true,
      evidence,
    });
  });
});
