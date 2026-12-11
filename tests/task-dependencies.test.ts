import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { POST as webDependency } from '@/app/api/task-dependencies/route';
import { GET as agentNext } from '@/app/api/v1/next/route';
import { PATCH as agentPatch } from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { getTaskById } from '@/lib/db';
import { releaseTaskDependencies } from '@/lib/task-dependencies';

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
const agentId = '212a52eb-f680-4372-b9a8-7a0f4e81a4be';
const later = (minutes: number) => Date.now() + minutes * 60_000;

describe('card dependencies', () => {
  let db: TestD1Database;
  let token: string;
  let sequence = 0;

  beforeEach(() => {
    db = createMigratedDatabase();
    configureEnvironment(db);
    seedProject(db);
    token = seedAgentToken(db, agentId, 'e'.repeat(48), 'Codex');
    for (const [id, number] of [
      ['task-a', 1],
      ['task-b', 2],
      ['task-c', 3],
      ['task-d', 4],
    ] as const) {
      seedTask(db, { id, title: `Card ${number}` });
      db.sqlite
        .prepare(
          "UPDATE tasks SET task_number = ?, status = 'building' WHERE id = ?",
        )
        .run(number, id);
    }
  });
  afterEach(() => db.close());

  async function depend(id: string, on: string, remove = false) {
    const response = await agentPatch(
      agentRequest(
        token,
        { action: 'depend', id, on, remove },
        `dep-${++sequence}`,
      ),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        data?: { changed: boolean; blockedBy: { ref: string }[] };
        error?: { code: string };
      },
    };
  }
  const task = (id: string) =>
    db.sqlite
      .prepare(
        'SELECT turn_kind, turn_user_id, turn_token_id, turn_reason, turn_note, turn_since FROM tasks WHERE id = ?',
      )
      .get(id) as Record<string, unknown>;
  const events = (id: string) =>
    db.sqlite
      .prepare(
        'SELECT kind, source, summary FROM task_events WHERE task_id = ? ORDER BY created_at, id',
      )
      .all(id) as { kind: string; source: string; summary: string }[];

  it('lets an agent mark what a card waits for, and refuses impossible waits', async () => {
    const added = await depend('KANBY-1', 'KANBY-2');
    expect(added).toMatchObject({
      status: 200,
      body: { data: { changed: true, blockedBy: [{ ref: 'KANBY-2' }] } },
    });
    expect((await getTaskById(projectId, 'task-a'))?.blockedBy).toEqual([
      {
        id: 'task-b',
        ref: 'KANBY-2',
        title: 'Card 2',
        status: 'building',
        done: false,
      },
    ]);
    expect(events('task-a').at(-1)).toMatchObject({
      kind: 'dependency.added',
      summary: 'Alice 的 Codex 标记这张卡等待 KANBY-2 完成',
    });
    // Repeating it changes nothing and records nothing.
    expect((await depend('KANBY-1', 'KANBY-2')).body.data?.changed).toBe(false);
    expect(events('task-a')).toHaveLength(1);

    expect(await depend('KANBY-2', 'KANBY-1')).toMatchObject({
      status: 409,
      body: { error: { code: 'dependency_cycle' } },
    });
    await depend('KANBY-2', 'KANBY-3');
    expect(await depend('KANBY-3', 'KANBY-1')).toMatchObject({
      status: 409,
      body: { error: { code: 'dependency_cycle' } },
    });
    expect(await depend('KANBY-1', 'KANBY-1')).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_dependency' } },
    });
    expect(await depend('KANBY-1', 'KANBY-99')).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_dependency' } },
    });
    db.sqlite.exec("UPDATE tasks SET status = 'shipped' WHERE id = 'task-d'");
    expect(await depend('KANBY-1', 'KANBY-4')).toMatchObject({
      status: 409,
      body: { error: { code: 'blocker_done' } },
    });

    const removed = await depend('KANBY-1', 'KANBY-2', true);
    expect(removed.body.data).toEqual({ changed: true, blockedBy: [] });
    expect(events('task-a').at(-1)).toMatchObject({
      kind: 'dependency.removed',
    });
  });

  it('hands the turn back to whoever was developing once every wait is over', async () => {
    db.sqlite
      .prepare(
        "UPDATE tasks SET turn_kind = 'agent', turn_user_id = 'user-1', turn_token_id = ?, turn_reason = 'developing', turn_since = 1 WHERE id = 'task-a'",
      )
      .run(agentId);
    const recommended = async () =>
      (
        (await (
          await agentNext(
            new Request(`${origin}/api/v1/next`, {
              headers: { Authorization: `Bearer ${token}` },
            }),
          )
        ).json()) as {
          data: { recommendation: { ref: string; action: string } | null };
        }
      ).data.recommendation;
    expect(await recommended()).toMatchObject({
      ref: 'KANBY-1',
      action: 'turn',
    });
    await depend('KANBY-1', 'KANBY-2');
    await depend('KANBY-1', 'KANBY-3');
    // While it waits, the card is not offered for development.
    expect((await recommended())?.ref).not.toBe('KANBY-1');

    expect(await releaseTaskDependencies()).toBe(0);
    db.sqlite.exec("UPDATE tasks SET status = 'shipped' WHERE id = 'task-b'");
    expect((await getTaskById(projectId, 'task-a'))?.blockedBy).toEqual([
      expect.objectContaining({ ref: 'KANBY-2', done: true }),
      expect.objectContaining({ ref: 'KANBY-3', done: false }),
    ]);
    // One wait is over, another remains: the turn stays where it is.
    expect(await releaseTaskDependencies(later(1))).toBe(1);
    expect(task('task-a')).toMatchObject({ turn_since: 1 });
    expect(events('task-a').at(-1)).toMatchObject({
      kind: 'dependency.released',
      source: 'system',
      summary: 'KANBY-2 已完成，这张卡还在等待其他卡',
    });

    db.sqlite.exec(
      "UPDATE tasks SET archived_at = 1, archive_reason = 'cancelled' WHERE id = 'task-c'",
    );
    const releasedAt = later(2);
    expect(await releaseTaskDependencies(releasedAt)).toBe(1);
    expect(task('task-a')).toEqual({
      turn_kind: 'agent',
      turn_user_id: 'user-1',
      turn_token_id: agentId,
      turn_reason: 'developing',
      turn_note: 'KANBY-3 已完成，这张卡不再等待，可以继续。',
      turn_since: releasedAt,
    });
    expect(events('task-a').at(-1)).toMatchObject({
      kind: 'turn.changed',
      source: 'system',
      summary: 'KANBY-3 已完成，Kanby 把轮次交还给 Alice 的 Codex · 开发中',
    });
    expect(
      db.sqlite
        .prepare('SELECT payload FROM task_event_outbox WHERE task_id = ?')
        .all('task-a')
        .map((row) => JSON.parse((row as { payload: string }).payload)),
    ).toEqual([
      expect.objectContaining({
        kind: 'turn.changed',
        recipients: [{ userId: 'user-1', name: 'Alice 的 Codex' }],
      }),
    ]);
    expect((await getTaskById(projectId, 'task-a'))?.blockedBy).toEqual([]);
    expect(await recommended()).toMatchObject({
      ref: 'KANBY-1',
      action: 'turn',
    });
    expect(await releaseTaskDependencies(later(3))).toBe(0);
  });

  it('gives an unheld card to its responsible agent, else its owner, and leaves a decision alone', async () => {
    db.sqlite
      .prepare("UPDATE tasks SET agent_id = ? WHERE id = 'task-a'")
      .run(agentId);
    db.sqlite.exec(
      "UPDATE tasks SET turn_kind = 'member', turn_user_id = 'user-1', turn_reason = 'awaiting_decision', turn_since = 1 WHERE id = 'task-c'",
    );
    await depend('KANBY-1', 'KANBY-4');
    await depend('KANBY-2', 'KANBY-4');
    await depend('KANBY-3', 'KANBY-4');
    db.sqlite.exec("UPDATE tasks SET status = 'shipped' WHERE id = 'task-d'");
    expect(await releaseTaskDependencies(later(1))).toBe(3);

    expect(task('task-a')).toMatchObject({
      turn_kind: 'agent',
      turn_token_id: agentId,
      turn_reason: 'developing',
    });
    expect(task('task-b')).toMatchObject({
      turn_kind: 'member',
      turn_user_id: 'user-1',
      turn_token_id: null,
      turn_reason: 'developing',
    });
    expect(task('task-c')).toMatchObject({
      turn_reason: 'awaiting_decision',
      turn_since: 1,
    });
    expect(events('task-c').at(-1)).toMatchObject({
      kind: 'dependency.released',
      summary: 'KANBY-4 已完成，这张卡不再等待',
    });
  });

  it('lets a member add and remove a wait from the board', async () => {
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const post = (body: Record<string, unknown>) =>
      webDependency(
        new Request(`${origin}/api/task-dependencies`, {
          method: 'POST',
          headers: {
            Cookie: `${SESSION_COOKIE}=${session}`,
            Origin: origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ projectId, taskId: 'task-a', ...body }),
        }),
      );
    const added = await post({ blocker: 'kanby-2' });
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual({
      blockedBy: [expect.objectContaining({ ref: 'KANBY-2' })],
    });
    expect(events('task-a').at(-1)).toMatchObject({
      kind: 'dependency.added',
      source: 'user',
      summary: 'Alice 标记这张卡等待 KANBY-2 完成',
    });
    expect((await post({ blocker: 'KANBY-404' })).status).toBe(404);
    expect((await post({ blocker: 'task-a' })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    const removed = await post({ blocker: 'KANBY-2', remove: true });
    expect(await removed.json()).toEqual({ blockedBy: [] });
  });
});
