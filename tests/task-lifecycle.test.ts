import { readFileSync } from 'node:fs';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DELETE as deleteTaskRoute,
  PATCH as updateTaskRoute,
} from '@/app/api/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import {
  createTask,
  createTaskAttachment,
  listTasks,
  permanentlyDeleteArchivedTask,
  setTaskArchived,
  TaskRevisionConflictError,
} from '@/lib/db';
import { appendTaskActivity } from '@/lib/task-activity';

import {
  applyMigrationFile,
  applyMigrations,
  createMigratedDatabase,
  TestD1Database,
} from './support/d1';
import {
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

describe('task archive and permanent deletion', () => {
  let database: TestD1Database;

  beforeEach(() => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    seedProject(database);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    database.close();
  });

  it('loads checklist rows only for the requested board or archive', async () => {
    for (const id of ['active', 'archived']) {
      seedTask(database, { id });
      database.sqlite
        .prepare(`INSERT INTO task_acceptance_items
        (id,project_id,task_id,body,created_by,created_at,updated_at)
        VALUES (?, 'project-1', ?, 'check', 'user-1', 1, 1)`)
        .run(id, id);
    }
    database.exec("UPDATE tasks SET archived_at=1 WHERE id='archived'");
    for (const archived of [false, true]) {
      database.queries.length = 0;
      const [visible] = await listTasks('project-1', archived);
      expect(visible.id).toBe(archived ? 'archived' : 'active');
      const query = database.queries.find((q) =>
        q.startsWith('SELECT id, task_id, body'),
      )!;
      const rows = database.sqlite
        .prepare(query)
        .all(...Array(query.split('?').length - 1).fill('project-1'));
      expect(rows.map((row) => row.task_id)).toEqual([visible.id]);
    }
  });

  it('requires an allowed archive reason for unfinished tasks and records it in activity', async () => {
    const task = seedTask(database);
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const archive = (reason?: string) =>
      updateTaskRoute(
        new Request(`${origin}/api/tasks`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `${SESSION_COOKIE}=${session}`,
            Origin: origin,
          },
          body: JSON.stringify({
            action: 'archive',
            projectId: 'project-1',
            id: task.id,
            updatedAt: task.updatedAt,
            reason,
          }),
        }),
      );
    expect((await archive()).status).toBe(400);
    expect((await archive('accepted')).status).toBe(409);
    expect((await archive('unknown')).status).toBe(400);
    expect((await listTasks('project-1'))[0]?.id).toBe(task.id);
    const archived = await archive('duplicate');
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({
      task: { archiveReason: 'duplicate' },
    });
    expect((await listTasks('project-1', true))[0]?.archiveReason).toBe(
      'duplicate',
    );
    expect(
      database.sqlite
        .prepare(
          "SELECT metadata FROM task_events WHERE kind = 'task.archived'",
        )
        .get(),
    ).toEqual({ metadata: '{"reason":"duplicate"}' });
  });

  it('defaults accepted cards to accepted and preserves the reason across restore and rearchive', async () => {
    const task = seedTask(database);
    database.sqlite
      .prepare("UPDATE tasks SET status = 'shipped' WHERE id = ?")
      .run(task.id);
    const actor = {
      actorId: 'user-1',
      actorName: 'Alice',
      actorLogin: 'alice',
      actorAvatarUrl: null,
    };
    const archived = await setTaskArchived(
      'project-1',
      task.id,
      true,
      task.updatedAt,
      actor,
    );
    expect(archived).toMatchObject({
      archiveReason: 'accepted',
      status: 'shipped',
    });
    const restored = await setTaskArchived(
      'project-1',
      task.id,
      false,
      archived!.updatedAt,
      actor,
    );
    expect(restored?.archiveReason).toBeUndefined();
    expect(
      database.sqlite
        .prepare('SELECT archive_reason FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ archive_reason: null });
    const rearchived = await setTaskArchived(
      'project-1',
      task.id,
      true,
      restored!.updatedAt,
      actor,
      'duplicate',
    );
    expect(rearchived).toMatchObject({
      archiveReason: 'duplicate',
      status: 'shipped',
    });
    expect(
      database.sqlite
        .prepare('SELECT kind, metadata FROM task_events ORDER BY created_at')
        .all(),
    ).toEqual([
      { kind: 'task.archived', metadata: '{"reason":"accepted"}' },
      { kind: 'task.restored', metadata: '{"reason":"accepted"}' },
      { kind: 'task.archived', metadata: '{"reason":"duplicate"}' },
    ]);
  });

  it('only commits one archive reason and event when the same revision races at a fixed clock', async () => {
    const task = seedTask(database);
    const agent = '11111111-1111-4111-8111-111111111111';
    seedAgentToken(database, agent, 'h'.repeat(48), 'Current worker');
    database.sqlite
      .prepare(`INSERT INTO task_agent_claims
      (task_id, project_id, token_id, agent_name, lease_expires_at, created_at, updated_at)
      VALUES (?, 'project-1', ?, 'Agent', ?, ?, ?)`)
      .run(
        task.id,
        agent,
        task.updatedAt + 1000,
        task.updatedAt,
        task.updatedAt,
      );
    const actor = {
      actorId: 'user-1',
      actorName: 'Alice',
      actorLogin: 'alice',
      actorAvatarUrl: null,
    };
    vi.spyOn(Date, 'now').mockReturnValue(task.updatedAt + 1);
    const batch = database.batch.bind(database);
    vi.spyOn(database, 'batch').mockImplementationOnce(async (statements) => {
      await setTaskArchived(
        'project-1',
        task.id,
        true,
        task.updatedAt,
        actor,
        'duplicate',
      );
      return batch(statements);
    });
    await expect(
      setTaskArchived(
        'project-1',
        task.id,
        true,
        task.updatedAt,
        actor,
        'cancelled',
      ),
    ).rejects.toBeInstanceOf(TaskRevisionConflictError);
    expect((await listTasks('project-1', true))[0]?.archiveReason).toBe(
      'duplicate',
    );
    expect(
      database.sqlite
        .prepare(
          "SELECT metadata FROM task_events WHERE kind = 'task.archived'",
        )
        .all(),
    ).toEqual([{ metadata: '{"reason":"duplicate"}' }]);
    expect(
      database.sqlite
        .prepare(
          'SELECT COUNT(*) AS count FROM task_agent_claims WHERE task_id = ?',
        )
        .get(task.id),
    ).toEqual({ count: 0 });
  });

  it('backfills only historical archived tasks with an unknown reason', async () => {
    database.close();
    database = new TestD1Database();
    applyMigrations(database, 29);
    configureEnvironment(database);
    seedProject(database);
    const active = seedTask(database);
    const archived = seedTask(database, { id: 'historical-0001' });
    database.sqlite
      .prepare(
        "UPDATE tasks SET status = 'shipped', archived_at = 123 WHERE id = ?",
      )
      .run(archived.id);
    database.exec(readFileSync('drizzle/0030_task_archive_reason.sql', 'utf8'));
    for (const file of [
      '0031_acceptance_verifiers.sql',
      '0032_task_event_outbox.sql',
      '0033_canonical_delivery_snapshots.sql',
      '0034_github_pr_delivery_roles.sql',
      '0035_subtask_reviewer.sql',
    ])
      database.exec(readFileSync(`drizzle/${file}`, 'utf8'));
    applyMigrationFile(database, '0040_agents.sql');
    applyMigrationFile(database, '0041_project_autonomy.sql');
    applyMigrationFile(database, '0046_task_agent_owner.sql');
    applyMigrationFile(database, '0048_task_dependencies.sql');
    applyMigrationFile(database, '0049_task_brief.sql');
    applyMigrationFile(database, '0050_report_attachments.sql');
    applyMigrationFile(database, '0051_task_relations.sql');
    applyMigrationFile(database, '0052_open_cards_have_a_turn.sql');
    applyMigrationFile(database, '0053_screenshot_evidence.sql');
    applyMigrationFile(database, '0055_releases.sql');
    expect((await listTasks('project-1'))[0]).toMatchObject({
      id: active.id,
      status: 'ideas',
    });
    expect((await listTasks('project-1'))[0]?.archiveReason).toBeUndefined();
    expect((await listTasks('project-1', true))[0]).toMatchObject({
      id: archived.id,
      archivedAt: 123,
      status: 'shipped',
      archiveReason: 'unknown',
    });
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM task_events WHERE kind = 'task.archived'",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it('hides archived tasks, rejects stale lifecycle writes, and restores them', async () => {
    const task = seedTask(database);
    const archived = await setTaskArchived(
      'project-1',
      task.id,
      true,
      task.updatedAt,
      undefined,
      'cancelled',
    );

    expect((await listTasks('project-1')).map((item) => item.id)).not.toContain(
      task.id,
    );
    expect((await listTasks('project-1', true)).map((item) => item.id)).toEqual(
      [task.id],
    );
    await expect(
      setTaskArchived('project-1', task.id, false, task.updatedAt),
    ).rejects.toBeInstanceOf(TaskRevisionConflictError);

    const restored = await setTaskArchived(
      'project-1',
      task.id,
      false,
      archived!.updatedAt,
    );
    expect(restored?.archivedAt).toBeUndefined();
    expect((await listTasks('project-1')).map((item) => item.id)).toContain(
      task.id,
    );
  });

  it('never reuses the number of a deleted highest-numbered task', async () => {
    const user = {
      id: 'user-1',
      login: 'alice',
      name: 'Alice',
      avatarUrl: null,
    };
    const first = await createTask(user, 'project-1', {
      title: 'One',
      status: 'ideas',
    });
    const second = await createTask(user, 'project-1', {
      title: 'Two',
      status: 'ideas',
    });
    expect([first.number, second.number]).toEqual([1, 2]);
    const archived = await setTaskArchived(
      'project-1',
      second.id,
      true,
      second.updatedAt,
      undefined,
      'cancelled',
    );
    await permanentlyDeleteArchivedTask(
      'project-1',
      second.id,
      archived!.updatedAt,
    );
    const third = await createTask(user, 'project-1', {
      title: 'Three',
      status: 'ideas',
    });
    expect(third.number).toBe(3);
  });

  it('permanently deletes only archived tasks and returns R2 cleanup keys', async () => {
    const task = seedTask(database);
    expect(
      await permanentlyDeleteArchivedTask('project-1', task.id, task.updatedAt),
    ).toBeNull();
    const attachment = await createTaskAttachment({
      projectId: 'project-1',
      taskId: task.id,
      objectKey: 'project-1/task-1/object-1',
      fileName: 'proof.png',
      contentType: 'image/png',
      size: 100,
      createdBy: 'user-1',
    });
    const tokenId = '11111111-1111-4111-8111-111111111111';
    seedAgentToken(database, tokenId, 's'.repeat(48), 'Agent One');
    database.sqlite
      .prepare(
        `INSERT INTO task_agent_claims
         (task_id, project_id, token_id, agent_name, lease_expires_at, created_at, updated_at)
         VALUES (?, 'project-1', ?, 'Agent One', ?, ?, ?)`,
      )
      .run(task.id, tokenId, Date.now() + 60_000, Date.now(), Date.now());
    database.sqlite
      .prepare(
        `INSERT INTO task_agent_updates
         (id, project_id, task_id, token_id, kind, message, metadata, created_at)
         VALUES ('update-1', 'project-1', ?, ?, 'progress', 'working', NULL, ?)`,
      )
      .run(task.id, tokenId, Date.now());
    await appendTaskActivity({
      projectId: 'project-1',
      taskId: task.id,
      source: 'user',
      kind: 'comment.created',
      actorId: 'user-1',
      actorName: 'Alice',
      body: 'Delete this with the task',
      summary: 'Alice commented',
    });
    database.sqlite
      .prepare(
        `INSERT INTO github_issue_imports
         (id, project_id, repository_id, item_number, task_id, created_by, created_at)
         VALUES ('import-1', 'project-1', 'repository-1', 12, ?, 'user-1', ?)`,
      )
      .run(task.id, Date.now());
    const archived = await setTaskArchived(
      'project-1',
      task.id,
      true,
      task.updatedAt,
      undefined,
      'cancelled',
    );
    await expect(
      permanentlyDeleteArchivedTask(
        'project-1',
        task.id,
        archived!.updatedAt - 1,
      ),
    ).rejects.toBeInstanceOf(TaskRevisionConflictError);

    const keys = await permanentlyDeleteArchivedTask(
      'project-1',
      task.id,
      archived!.updatedAt,
    );

    expect(keys).toEqual(['project-1/task-1/object-1']);
    expect(attachment).not.toBeNull();
    for (const table of [
      'tasks',
      'task_attachments',
      'task_agent_claims',
      'task_agent_updates',
      'task_events',
      'github_issue_imports',
    ]) {
      const row = database.sqlite
        .prepare(
          `SELECT COUNT(*) AS count FROM ${table} WHERE ${table === 'tasks' ? 'id' : 'task_id'} = ?`,
        )
        .get(task.id) as { count: number };
      expect(Number(row.count), table).toBe(0);
    }
  });

  it('permanently deletes through the owner route and cleans up R2', async () => {
    const task = seedTask(database);
    await createTaskAttachment({
      projectId: 'project-1',
      taskId: task.id,
      objectKey: 'project-1/task-1/route-object',
      fileName: 'route-proof.png',
      contentType: 'image/png',
      size: 100,
      createdBy: 'user-1',
    });
    const archived = await setTaskArchived(
      'project-1',
      task.id,
      true,
      task.updatedAt,
      undefined,
      'cancelled',
    );
    const deletedKeys: string[] = [];
    Object.assign(env, {
      ATTACHMENTS: {
        delete: async (objectKey: string) => {
          deletedKeys.push(objectKey);
        },
      },
    });
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const response = await deleteTaskRoute(
      new Request(`${origin}/api/tasks`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          id: task.id,
          updatedAt: archived!.updatedAt,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, cleanupPending: false });
    expect(deletedKeys).toEqual(['project-1/task-1/route-object']);
    expect(await listTasks('project-1', true)).toHaveLength(0);
  });

  it('rejects permanent deletion by a non-owner', async () => {
    const task = seedTask(database);
    const archived = await setTaskArchived(
      'project-1',
      task.id,
      true,
      task.updatedAt,
      undefined,
      'cancelled',
    );
    const now = Date.now();
    database.sqlite
      .prepare(
        'INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)',
      )
      .run('user-2', 'bob', 'Bob', now, now);
    database.sqlite
      .prepare(
        "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('project-1', 'user-2', 'member', ?)",
      )
      .run(now);
    Object.assign(env, {
      ATTACHMENTS: { delete: async () => undefined },
    });
    const session = await createSessionToken(
      { id: 'user-2', login: 'bob', name: 'Bob', avatarUrl: null },
      sessionSecret,
    );
    const response = await deleteTaskRoute(
      new Request(`${origin}/api/tasks`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          id: task.id,
          updatedAt: archived!.updatedAt,
        }),
      }),
    );

    expect(response.status).toBe(403);
    expect(await listTasks('project-1', true)).toHaveLength(1);
  });
});
