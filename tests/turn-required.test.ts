import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { POST as turnPOST } from '@/app/api/task-turn/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';

import {
  applyMigrationFile,
  createMigratedDatabase,
  type TestD1Database,
} from './support/d1';
import {
  configureEnvironment,
  origin,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

const projectId = 'project-1';

describe('an open card always has a turn', () => {
  let db: TestD1Database;

  beforeEach(() => {
    db = createMigratedDatabase();
    configureEnvironment(db);
    seedProject(db);
    db.exec(
      "INSERT INTO users (id, login, name, created_at, updated_at) VALUES ('user-2', 'bob', 'Bob', 1, 1)",
    );
    db.exec(
      "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('project-1', 'user-2', 'member', 1)",
    );
  });
  afterEach(() => db.close());

  const turn = (id: string) =>
    db.sqlite
      .prepare(
        'SELECT turn_kind, turn_user_id, turn_reason, turn_since IS NOT NULL AS since FROM tasks WHERE id = ?',
      )
      .get(id);
  const clearTurn = (id: string) =>
    db.sqlite
      .prepare(
        'UPDATE tasks SET turn_kind = NULL, turn_user_id = NULL, turn_token_id = NULL, turn_reason = NULL, turn_note = NULL, turn_since = NULL WHERE id = ?',
      )
      .run(id);

  async function handoff(taskId: string, to: unknown) {
    const cookie = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    return turnPOST(
      new Request(`${origin}/api/task-turn`, {
        method: 'POST',
        headers: {
          Cookie: `${SESSION_COOKIE}=${cookie}`,
          Origin: origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ projectId, taskId, to, reason: 'developing' }),
      }),
    );
  }

  it('refuses to clear the turn of an open card on the web', async () => {
    const { id } = seedTask(db);
    expect(
      (await handoff(id, { kind: 'member', userId: 'user-2' })).status,
    ).toBe(200);
    const cleared = await handoff(id, null);
    expect(cleared.status).toBe(400);
    expect(await cleared.json()).toMatchObject({ code: 'turn_required' });
    expect(turn(id)).toMatchObject({
      turn_kind: 'member',
      turn_user_id: 'user-2',
    });
  });

  it('hands a reopened or restored card to its owner', () => {
    const { id } = seedTask(db);
    db.sqlite
      .prepare(
        "UPDATE tasks SET status = 'shipped', updated_at = 2 WHERE id = ?",
      )
      .run(id);
    expect(turn(id)).toMatchObject({ turn_kind: null });
    db.sqlite
      .prepare(
        "UPDATE tasks SET status = 'building', updated_at = 3 WHERE id = ?",
      )
      .run(id);
    expect(turn(id)).toEqual({
      turn_kind: 'member',
      turn_user_id: 'user-1',
      turn_reason: 'developing',
      since: 1,
    });

    db.sqlite
      .prepare('UPDATE tasks SET archived_at = 4, updated_at = 4 WHERE id = ?')
      .run(id);
    expect(turn(id)).toMatchObject({ turn_kind: null });
    // The owner left: the project owner (still a member) takes the turn.
    db.sqlite
      .prepare(
        "UPDATE tasks SET owner_id = 'gone', archived_at = NULL, updated_at = 5 WHERE id = ?",
      )
      .run(id);
    expect(turn(id)).toMatchObject({
      turn_kind: 'member',
      turn_user_id: 'user-1',
    });
  });

  it('leaves an existing turn alone when a card is restored', () => {
    const { id } = seedTask(db);
    db.sqlite
      .prepare(
        "UPDATE tasks SET archived_at = 2, turn_kind = 'member', turn_user_id = 'user-2', turn_reason = 'blocked', turn_since = 2 WHERE id = ?",
      )
      .run(id);
    // Archiving clears it through 0039; set it again as a legacy row would.
    db.sqlite
      .prepare(
        "UPDATE tasks SET turn_kind = 'member', turn_user_id = 'user-2', turn_reason = 'blocked', turn_since = 2 WHERE id = ?",
      )
      .run(id);
    db.sqlite
      .prepare(
        'UPDATE tasks SET archived_at = NULL, updated_at = 3 WHERE id = ?',
      )
      .run(id);
    expect(turn(id)).toMatchObject({
      turn_user_id: 'user-2',
      turn_reason: 'blocked',
    });
  });

  it('backfills open legacy cards only', () => {
    const open = seedTask(db, { id: 'task-open' }).id;
    const left = seedTask(db, { id: 'task-left' }).id;
    const shipped = seedTask(db, { id: 'task-shipped' }).id;
    const pending = seedTask(db, { id: 'task-pending' }).id;
    for (const id of [open, left, shipped, pending]) clearTurn(id);
    db.sqlite
      .prepare("UPDATE tasks SET owner_id = 'user-2' WHERE id = ?")
      .run(open);
    db.sqlite
      .prepare("UPDATE tasks SET owner_id = 'gone' WHERE id = ?")
      .run(left);
    db.sqlite
      .prepare(
        "UPDATE tasks SET status = 'shipped', turn_kind = NULL WHERE id = ?",
      )
      .run(shipped);
    db.sqlite
      .prepare(
        `INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, submitted_at)
         VALUES (?, 'project-1', 'sub-1', 'user-2', 'user-1', 'pending', 'x', 1)`,
      )
      .run(pending);

    applyMigrationFile(db, '0052_open_cards_have_a_turn.sql');

    expect(turn(open)).toEqual({
      turn_kind: 'member',
      turn_user_id: 'user-2',
      turn_reason: 'developing',
      since: 1,
    });
    expect(turn(left)).toMatchObject({ turn_user_id: 'user-1' });
    expect(turn(shipped)).toMatchObject({ turn_kind: null });
    expect(turn(pending)).toMatchObject({ turn_kind: null });
  });

  it('cannot clear a turn assigned by a concurrent reopen', async () => {
    const { id } = seedTask(db);
    db.exec("UPDATE tasks SET status='shipped'");
    const batch = db.batch.bind(db);
    db.batch = async (statements) => {
      if (statements[0].query.includes('turn_kind = ?, turn_user_id = ?')) {
        db.exec("UPDATE tasks SET status='building', updated_at=updated_at+1");
        expect(turn(id)).toMatchObject({ turn_kind: 'member' });
      }
      return batch(statements);
    };
    const res = await handoff(id, null);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'turn_required' });
    expect(turn(id)).toMatchObject({
      turn_kind: 'member',
      turn_user_id: 'user-1',
    });
    expect(
      db.sqlite.prepare('SELECT count(*) n FROM task_events').get(),
    ).toEqual({ n: 0 });
  });
});
