import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import {
  PATCH as agentPatch,
  POST as agentPost,
} from '@/app/api/v1/tasks/route';
import { PATCH as webPatch, PUT as webPut } from '@/app/api/tasks/route';
import { POST as setTurn } from '@/app/api/task-turn/route';
import { PATCH as setLinkRole } from '@/app/api/github/task-link/route';
import {
  DELETE as deleteChecklist,
  PATCH as patchChecklist,
  POST as createChecklist,
} from '@/app/api/task-checklist/route';
import { getTask, type TaskRecord } from '@/lib/db';
import { ReorderQueue } from '@/lib/task-reorder';
import { mergeLiveFields, rebaseDraft, syncOpenCard } from '@/lib/task-sync';
import { updateLinkedTasksFromGitHub } from '@/lib/github-db';
import { runTaskSubmissionNotifications } from '@/lib/task-submissions';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { revokeAgentToken } from '@/lib/agent';
import { listTurnQueue } from '@/lib/turns';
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

const projectId = 'project-1';
const id = 'task-00000001';
const evidence = 'https://example.test/delivery/42';

describe('agent submission and human acceptance', () => {
  let db: TestD1Database;
  let token: string;
  let sequence: number;

  beforeEach(() => {
    db = createMigratedDatabase();
    configureEnvironment(db);
    seedProject(db);
    seedTask(db);
    token = seedAgentToken(
      db,
      '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
      'e'.repeat(48),
      'Agent',
    );
    for (const [id, login] of [
      ['reviewer', 'bob'],
      ['peer', 'carol'],
    ]) {
      db.sqlite
        .prepare(
          'INSERT INTO users (id, login, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)',
        )
        .run(id, login, login);
      db.sqlite
        .prepare("INSERT INTO project_members VALUES (?, ?, 'member', 1)")
        .run(projectId, id);
    }
    sequence = 0;
  });

  afterEach(() => db.close());

  function agent(action: string, data: Record<string, unknown> = {}) {
    return agentPatch(
      agentRequest(token, { action, id, ...data }, `test-submit-${++sequence}`),
    );
  }

  async function human(
    userId: string,
    body: Record<string, unknown>,
    method: 'PATCH' | 'PUT' = 'PATCH',
  ) {
    const session = await createSessionToken(
      { id: userId, login: userId, name: userId, avatarUrl: null },
      sessionSecret,
    );
    const request = new Request(`${origin}/api/tasks`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE}=${session}`,
        Origin: origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id, projectId, ...body }),
    });
    return method === 'PATCH' ? webPatch(request) : webPut(request);
  }

  function task() {
    return db.sqlite
      .prepare(
        'SELECT status, turn_reason, turn_user_id, turn_token_id, turn_since, updated_at FROM tasks WHERE id = ?',
      )
      .get(id) as {
      status: string;
      turn_reason: string | null;
      turn_user_id: string | null;
      turn_token_id: string | null;
      turn_since: number | null;
      updated_at: number;
    };
  }

  async function approve() {
    return human('reviewer', {
      action: 'approve',
      updatedAt: task().updated_at,
    });
  }

  it('lets the member resubmit with another token once the submitting token is revoked', async () => {
    const otherId = '5a0e3c11-5d5b-4b38-9d8e-1c2f3a4b5c6d';
    const other = seedAgentToken(db, otherId, 'f'.repeat(48), 'Backup');
    const otherSubmit = () =>
      agentPatch(
        agentRequest(
          other,
          { action: 'submit', id, to: '@bob', evidence: ['backup proof'] },
          `other-submit-${++sequence}`,
        ),
      );
    expect(
      (await agent('submit', { to: '@bob', evidence: ['proof'] })).status,
    ).toBe(200);
    expect((await otherSubmit()).status).toBe(409);
    await revokeAgentToken(
      projectId,
      '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
      'user-1',
      true,
    );
    expect((await otherSubmit()).status).toBe(200);
    expect(
      db.sqlite
        .prepare(
          "SELECT submitter_token_id FROM task_submissions WHERE task_id = ? AND status = 'pending'",
        )
        .get(id),
    ).toEqual({ submitter_token_id: otherId });
  });

  it('lets the agent route a pending submission to a new acceptor after the old one leaves', async () => {
    expect(
      (await agent('submit', { to: '@bob', evidence: ['proof'] })).status,
    ).toBe(200);
    expect(
      (await agent('submit', { to: '@carol', evidence: ['proof'] })).status,
    ).toBe(409);
    db.sqlite
      .prepare(
        "DELETE FROM project_members WHERE project_id = ? AND user_id = 'reviewer'",
      )
      .run(projectId);
    expect(
      (await agent('submit', { to: '@carol', evidence: ['proof'] })).status,
    ).toBe(200);
    expect(task()).toMatchObject({
      turn_user_id: 'peer',
      turn_reason: 'awaiting_acceptance',
    });
  });

  it('replays a successful submit even after another agent claims the card', async () => {
    const body = { action: 'submit', id, to: '@bob', evidence: ['proof'] };
    expect((await agent('claim')).status).toBe(200);
    const first = await agentPatch(agentRequest(token, body, 'submit-replay'));
    expect(first.status).toBe(200);
    const other = seedAgentToken(
      db,
      '7c2a5e33-7f7d-4d5a-9fa0-3e4b5c6d7e8f',
      'h'.repeat(48),
      'Other',
    );
    expect(
      (
        await agentPatch(
          agentRequest(other, { action: 'claim', id }, 'other-claim'),
        )
      ).status,
    ).toBe(200);
    const retry = await agentPatch(agentRequest(token, body, 'submit-replay'));
    expect(retry.status).toBe(200);
  });

  it("frees a revoked token's claim for the project's other agents", async () => {
    expect((await agent('claim')).status).toBe(200);
    const other = seedAgentToken(
      db,
      '6b1f4d22-6e6c-4c49-8e9f-2d3a4b5c6d7e',
      'g'.repeat(48),
      'Other',
    );
    const otherUpdate = () =>
      agentPatch(
        agentRequest(
          other,
          { action: 'update', id, title: 'Renamed by the other agent' },
          `other-update-${++sequence}`,
        ),
      );
    expect((await otherUpdate()).status).toBe(409);
    await revokeAgentToken(
      projectId,
      '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
      'user-1',
      true,
    );
    expect((await otherUpdate()).status).toBe(200);
  });

  it('records reviewer notes and evidence on the exact approved submission', async () => {
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    const submit = db.sqlite
      .prepare(
        'SELECT id, snapshot, evidence FROM task_submissions WHERE task_id = ?',
      )
      .get(id) as { id: string; snapshot: string; evidence: string };
    const approvalEvidence = [
      'https://example.test/review/run-42',
      'Production health checks passed',
    ];
    const request = {
      action: 'approve',
      updatedAt: task().updated_at,
      submissionId: submit.id,
      approval: {
        note: ' Reviewed the production rollout. ',
        evidence: approvalEvidence,
      },
    };
    expect((await human('nonmember', request)).status).toBe(403);
    expect(
      (
        await human('reviewer', {
          ...request,
          submissionId: 'other-submission',
        })
      ).status,
    ).toBe(409);
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE kind = 'submission.accepted'",
        )
        .get(),
    ).toEqual({ n: 0 });

    db.queries.length = 0;
    const response = await human('reviewer', request);
    // Populate the returned detail once. Approval itself needs no attachment
    // list or Agent session history.
    expect(
      db.queries.filter((sql) =>
        sql.includes('FROM task_attachments a WHERE a.task_id'),
      ),
    ).toHaveLength(1);
    expect(
      db.queries.some((sql) => sql.includes('FROM interaction_sessions')),
    ).toBe(false);
    expect(response.status).toBe(200);
    expect(task().status).toBe('shipped');
    const activity = db.sqlite
      .prepare(`SELECT actor_id, body, metadata
      FROM task_events WHERE kind = 'submission.accepted'`)
      .get() as {
      actor_id: string;
      body: string;
      metadata: string;
    };
    expect(activity).toMatchObject({
      actor_id: 'reviewer',
      body: 'Reviewed the production rollout.',
    });
    expect(JSON.parse(activity.metadata)).toMatchObject({
      submissionId: submit.id,
      approvalEvidence,
    });
    expect(
      db.sqlite
        .prepare(
          'SELECT id, snapshot, evidence FROM task_submissions WHERE task_id = ?',
        )
        .get(id),
    ).toEqual(submit);
    expect((await human('reviewer', request)).status).toBe(409);
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE kind = 'submission.accepted'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it('rejects invalid approval evidence and requires a submission ID when recording details', async () => {
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    const submit = db.sqlite
      .prepare('SELECT id FROM task_submissions WHERE task_id = ?')
      .get(id) as { id: string };
    const request = { action: 'approve', updatedAt: task().updated_at };
    for (const approval of [
      { evidence: ['x'.repeat(501)] },
      { evidence: ['   '] },
      { note: 'x'.repeat(2001) },
    ]) {
      expect(
        (
          await human('reviewer', {
            ...request,
            submissionId: submit.id,
            approval,
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (await human('reviewer', { ...request, approval: { note: 'Reviewed' } }))
        .status,
    ).toBe(400);
    expect(task().status).toBe('building');
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE kind = 'submission.accepted'",
        )
        .get(),
    ).toEqual({ n: 0 });
    expect((await approve()).status).toBe(200);
  });

  it('does not apply a stale neighboring status while moving a different card', async () => {
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    const stale = task();
    const other = seedTask(db, { id: 'other-dragged' });
    expect((await approve()).status).toBe(200);
    expect(
      (
        await human('peer', {
          movedTaskId: other.id,
          items: [
            {
              id,
              status: 'building',
              position: 1,
              updatedAt: stale.updated_at,
            },
            { ...other, status: 'building', position: 0 },
          ],
        })
      ).status,
    ).toBe(200);
    expect(task().status).toBe('shipped');
    expect((await getTask(projectId, other.id))?.status).toBe('building');
  });

  it('rejects a direct cross-column drag using a stale revision', async () => {
    const stale = task().updated_at;
    expect((await agent('update', { title: 'Recently edited' })).status).toBe(
      200,
    );
    const response = await human('peer', {
      movedTaskId: id,
      items: [{ id, status: 'building', position: 0, updatedAt: stale }],
    });
    expect(response.status).toBe(409);
    expect(task().status).toBe('ideas');
  });

  it('skips the reorder and its activity when the dragged card changes before the write', async () => {
    const moving = seedTask(db, { id: 'card-drag-race' });
    const originalBatch = db.batch.bind(db);
    const race = vi.spyOn(db, 'batch').mockImplementationOnce((statements) => {
      db.sqlite
        .prepare('UPDATE tasks SET updated_at = updated_at + 1 WHERE id = ?')
        .run(moving.id);
      return originalBatch(statements);
    });
    const result = await human('peer', {
      movedTaskId: moving.id,
      items: [
        { ...moving, status: 'building', position: 0 },
        { id, status: 'ideas', position: 12, updatedAt: task().updated_at },
      ],
    });
    expect(race).toHaveBeenCalledOnce();
    expect(result.status).toBe(409);
    expect((await getTask(projectId, moving.id))?.status).toBe('ideas');
    expect((await getTask(projectId, id))?.position).toBe(0);
    expect(
      db.sqlite
        .prepare("SELECT id FROM task_events WHERE kind='task.moved'")
        .all(),
    ).toEqual([]);
  });

  it('returns the new revision so the same card can be dragged again, but not over another edit', async () => {
    const queue = new ReorderQueue();
    const shown = { id, position: 0, updatedAt: task().updated_at };
    const drag = (status: string) =>
      queue.enqueue([{ ...shown, status }], async (items) => {
        const response = await human('peer', { movedTaskId: id, items });
        if (!response.ok) throw new Error(String(response.status));
        return ((await response.json()) as { moved: typeof shown | null })
          .moved;
      });
    expect(await Promise.all([drag('building'), drag('ideas')])).toEqual([
      true,
      true,
    ]);
    expect(task().status).toBe('ideas');
    expect(queue.latestRevision(shown)).toBe(task().updated_at);

    expect((await agent('update', { title: 'Agent edit' })).status).toBe(200);
    await expect(drag('building')).rejects.toThrow('409');
    expect(task().status).toBe('ideas');

    const sameColumn = await human('peer', {
      movedTaskId: id,
      items: [{ ...shown, status: 'ideas', position: 3 }],
    });
    expect(await sameColumn.json()).toEqual({ ok: true, moved: null });
  });

  describe('a card left open in the Web editor', () => {
    const draftOf = (card: TaskRecord) => ({
      id: card.id,
      title: card.title,
      note: card.note,
      tag: card.tag,
      ownerIds: card.owners.map((owner) => owner.id),
      due: card.due ?? '',
      status: card.status,
      updatedAt: card.updatedAt,
    });
    const load = async () => (await getTask(projectId, id))!;
    const save = (
      draft: ReturnType<typeof draftOf>,
      updatedAt = draft.updatedAt,
    ) => human('peer', { ...draft, updatedAt }, 'PUT');

    it('keeps an Agent note when the person edits only the title', async () => {
      const opened = await load();
      const base = draftOf(opened);
      const current = { ...base, title: 'My title' };
      expect((await agent('update', { note: 'Agent note' })).status).toBe(200);
      const remote = await load();

      expect(mergeLiveFields(opened, remote)).toBe(opened);
      expect((await save(current)).status).toBe(409);
      const { draft } = rebaseDraft(base, current, draftOf(remote));
      expect((await save(draft)).status).toBe(200);
      expect(await load()).toMatchObject({
        title: 'My title',
        note: 'Agent note',
      });
    });

    it('rejects a save while the same note has conflicting edits', async () => {
      const base = draftOf(await load());
      const current = { ...base, note: 'My note' };
      expect((await agent('update', { note: 'Agent note' })).status).toBe(200);
      expect(
        syncOpenCard({
          base,
          current,
          remote: draftOf(await load()),
          revision: base.updatedAt,
        }),
      ).toEqual({ kind: 'conflict', conflicts: ['note'] });
      expect((await save(current)).status).toBe(409);
      expect((await load()).note).toBe('Agent note');
    });

    it('approves with the new revision only after the changed note is shown', async () => {
      expect(
        (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
      ).toBe(200);
      const opened = await load();
      const base = draftOf(opened);
      expect((await agent('update', { note: 'Late note' })).status).toBe(200);
      const remote = await load();
      expect(remote.submission?.id).toBe(opened.submission?.id);
      const decide = (updatedAt: number) =>
        human('reviewer', {
          action: 'approve',
          submissionId: opened.submission?.id,
          updatedAt,
        });
      expect(
        (await decide(mergeLiveFields(opened, remote).updatedAt)).status,
      ).toBe(409);
      const { draft, updated } = rebaseDraft(base, base, draftOf(remote));
      expect(draft.note).toBe('Late note');
      expect(updated).toEqual(['note']);
      expect((await decide(draft.updatedAt)).status).toBe(200);
    });

    it('checks a human criterion after an Agent submits', async () => {
      expect(
        (
          await agent('checklist.add', {
            body: 'Human review',
            verifier: 'human',
          })
        ).status,
      ).toBe(200);
      const base = draftOf(await load());
      expect(
        (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
      ).toBe(200);
      const remote = await load();
      const { draft } = rebaseDraft(base, base, draftOf(remote));
      const [criterion] = remote.acceptanceCriteria;
      const session = await createSessionToken(
        { id: 'reviewer', login: 'bob', name: 'bob', avatarUrl: null },
        sessionSecret,
      );
      const check = (taskUpdatedAt: number) =>
        patchChecklist(
          new Request(`${origin}/api/task-checklist`, {
            method: 'PATCH',
            headers: {
              Cookie: `${SESSION_COOKIE}=${session}`,
              Origin: origin,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              projectId,
              taskId: id,
              id: criterion.id,
              completed: true,
              evidence: 'Reviewed',
              updatedAt: criterion.updatedAt,
              taskUpdatedAt,
            }),
          }),
        );
      expect((await check(base.updatedAt)).status).toBe(409);
      expect((await check(draft.updatedAt)).status).toBe(200);
      expect((await approve()).status).toBe(200);
    });

    it.each(['POST', 'PATCH', 'DELETE'] as const)(
      '%s checklist returns its own checklist and revision when another writer follows',
      async (method) => {
        const pendingReview = method === 'PATCH';
        expect(
          (
            await agent('checklist.add', {
              body: 'Human review',
              verifier: 'human',
            })
          ).status,
        ).toBe(200);
        if (pendingReview)
          expect(
            (await agent('submit', { to: '@bob', evidence: [evidence] }))
              .status,
          ).toBe(200);
        const opened = await load();
        const base = draftOf(opened);
        const [criterion] = opened.acceptanceCriteria;
        const session = await createSessionToken(
          { id: 'reviewer', login: 'bob', name: 'bob', avatarUrl: null },
          sessionSecret,
        );
        const headers = {
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
          'Content-Type': 'application/json',
        };
        const update = { id: criterion.id, updatedAt: criterion.updatedAt };
        const body =
          method === 'POST'
            ? { body: 'Extra check', verifier: 'human' }
            : method === 'PATCH'
              ? { ...update, completed: true, evidence: 'Reviewed' }
              : update;
        const write = {
          POST: createChecklist,
          PATCH: patchChecklist,
          DELETE: deleteChecklist,
        }[method];
        const originalBatch = db.batch.bind(db);
        let committedRevision: number | undefined;
        const race = vi
          .spyOn(db, 'batch')
          .mockImplementationOnce(async (statements) => {
            const results = await originalBatch(statements);
            committedRevision = task().updated_at;
            db.sqlite
              .prepare(
                'UPDATE tasks SET note = ?, updated_at = updated_at + 1 WHERE id = ?',
              )
              .run('Concurrent note', id);
            db.sqlite
              .prepare(`INSERT INTO task_acceptance_items
              (id, project_id, task_id, body, completed, position, created_by, created_at, updated_at)
              VALUES ('another-item', ?, ?, 'Concurrent criterion', 1, 10, 'user-1', 1, 1)`)
              .run(projectId, id);
            return results;
          });

        const request: RequestInit = {
          method,
          headers,
          body: JSON.stringify({
            projectId,
            taskId: id,
            taskUpdatedAt: base.updatedAt,
            ...body,
          }),
        };
        const response = await write(
          new Request(`${origin}/api/task-checklist`, request),
        );
        expect(race).toHaveBeenCalledOnce();
        expect(response.status).toBe(method === 'POST' ? 201 : 200);
        const payload = (await response.json()) as {
          taskUpdatedAt: number;
          acceptanceCriteria: TaskRecord['acceptanceCriteria'];
        };
        const actual = await load();
        expect(payload.taskUpdatedAt).toBe(committedRevision);
        expect(payload.acceptanceCriteria.map((item) => item.body)).toEqual(
          method === 'POST'
            ? ['Human review', 'Extra check']
            : pendingReview
              ? ['Human review']
              : [],
        );
        expect(actual.updatedAt).toBeGreaterThan(payload.taskUpdatedAt);
        expect(
          actual.acceptanceCriteria.some((item) => item.id === 'another-item'),
        ).toBe(true);

        if (pendingReview) {
          expect(payload.acceptanceCriteria[0].completed).toBe(true);
          const decide = (updatedAt: number) =>
            human('reviewer', {
              action: 'approve',
              submissionId: opened.submission?.id,
              updatedAt,
            });
          expect((await decide(payload.taskUpdatedAt)).status).toBe(409);
          const current = { ...base, updatedAt: payload.taskUpdatedAt };
          expect(
            syncOpenCard({
              base,
              current,
              remote: draftOf(actual),
              revision: payload.taskUpdatedAt,
            }),
          ).toEqual({ kind: 'rebased', updated: ['note'] });
          expect((await decide(actual.updatedAt)).status).toBe(200);
        }
      },
    );

    it('returns the saved task version and rejects overwriting a write made before the response', async () => {
      const initial = draftOf(await load());
      const originalBatch = db.batch.bind(db);
      let committedRevision: number | undefined;
      vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
        const results = await originalBatch(statements);
        committedRevision = task().updated_at;
        db.sqlite
          .prepare(
            'UPDATE tasks SET note = ?, updated_at = updated_at + 1 WHERE id = ?',
          )
          .run('Concurrent note', id);
        db.sqlite
          .prepare('UPDATE task_assignees SET user_id = ? WHERE task_id = ?')
          .run('reviewer', id);
        return results;
      });

      const draft = { ...initial, title: 'My title', note: 'My note' };
      const response = await save(draft);
      expect(response.status).toBe(200);
      const payload = (await response.json()) as { task: TaskRecord };
      expect(payload.task).toMatchObject({
        title: 'My title',
        note: 'My note',
        updatedAt: committedRevision,
        owners: [{ id: initial.ownerIds[0] }],
      });
      expect(
        (
          await save(
            { ...draft, title: 'Another title' },
            payload.task.updatedAt,
          )
        ).status,
      ).toBe(409);
      expect(await load()).toMatchObject({
        title: 'My title',
        note: 'Concurrent note',
        owners: [{ id: 'reviewer' }],
      });
    });
  });

  it('marks only shipped cards that need a new submission after reopening', async () => {
    const drag = (status: string) =>
      human('user-1', {
        movedTaskId: id,
        items: [{ id, status, position: 0, updatedAt: task().updated_at }],
      });
    expect((await drag('shipped')).status).toBe(200);
    expect(
      (await getTask(projectId, id))?.reopenRequiresSubmission,
    ).toBeUndefined();
    expect((await drag('building')).status).toBe(200);
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    const approved = await approve();
    expect(await approved.json()).toMatchObject({
      task: { status: 'shipped', reopenRequiresSubmission: true },
    });
    expect((await drag('building')).status).toBe(200);
    expect(
      (await getTask(projectId, id))?.reopenRequiresSubmission,
    ).toBeUndefined();
  });

  it('protects human criterion contracts before submission', async () => {
    expect(
      (
        await agent('checklist.add', {
          body: 'Human review',
          verifier: 'human',
        })
      ).status,
    ).toBe(200);
    const [criterion] = (await getTask(projectId, id))!.acceptanceCriteria;
    expect(
      (
        await agent('checklist.edit', {
          criterionId: criterion.id,
          body: 'Bypass',
          verifier: 'agent',
        })
      ).status,
    ).toBe(403);
    expect(
      (await agent('checklist.remove', { criterionId: criterion.id })).status,
    ).toBe(403);
    expect(
      (
        await agent('checklist.add', {
          body: 'Unapproved workflow',
          verifier: 'ci',
          workflow: '42',
        })
      ).status,
    ).toBe(403);
    expect((await getTask(projectId, id))?.acceptanceCriteria).toMatchObject([
      { body: 'Human review', verifier: 'human', completed: false },
    ]);
  });

  it('freezes untyped legacy criteria while a submission is pending', async () => {
    expect(
      (await agent('checklist.add', { body: 'Legacy criterion' })).status,
    ).toBe(200);
    const [criterion] = (await getTask(projectId, id))!.acceptanceCriteria;
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    expect(
      (await agent('checklist.remove', { criterionId: criterion.id })).status,
    ).toBe(409);
    expect((await approve()).status).toBe(409);
  });

  it('allows Agent notes on an accepted card but prevents an Agent reopening it', async () => {
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    expect((await approve()).status).toBe(200);
    expect((await agent('update', { note: 'Follow-up context' })).status).toBe(
      200,
    );
    expect((await agent('update', { status: 'building' })).status).toBe(403);
    expect(task().status).toBe('shipped');
  });

  it('requires a new submission after return and intentional human reopening', async () => {
    const submit = () => agent('submit', { to: '@bob', evidence: [evidence] });
    const drag = (status: string) =>
      human('peer', {
        movedTaskId: id,
        items: [{ id, status, position: 0, updatedAt: task().updated_at }],
      });
    expect((await submit()).status).toBe(200);
    expect(
      (
        await human('reviewer', {
          action: 'request_changes',
          reason: 'Recheck',
          updatedAt: task().updated_at,
        })
      ).status,
    ).toBe(200);
    expect((await drag('shipped')).status).toBe(409);
    expect((await submit()).status).toBe(200);
    expect((await approve()).status).toBe(200);
    expect((await drag('building')).status).toBe(200);
    expect((await drag('shipped')).status).toBe(409);
    expect((await submit()).status).toBe(200);
    expect((await approve()).status).toBe(200);
  });

  it('keeps owner on the legacy acceptance handoff scoped to the token member', async () => {
    db.sqlite
      .prepare("UPDATE tasks SET owner_id = 'reviewer' WHERE id = ?")
      .run(id);
    expect(
      (
        await agent('handoff', {
          to: 'owner',
          reason: 'awaiting_acceptance',
          evidence: [evidence],
        })
      ).status,
    ).toBe(200);
    expect(task().turn_user_id).toBe('user-1');
  });

  it('rejects approval and return of a different submission even with the current revision', async () => {
    const submit = () => agent('submit', { to: '@bob', evidence: [evidence] });
    expect((await submit()).status).toBe(200);
    const original = (await getTask(projectId, id))!.submission!.id;
    expect(
      (await agent('evidence.add', { evidence: 'One more check' })).status,
    ).toBe(200);
    expect((await submit()).status).toBe(200);
    const current = (await getTask(projectId, id))!.submission!.id;
    expect(current).not.toBe(original);
    const decision = (action: string, submissionId: string) =>
      human('reviewer', {
        action,
        submissionId,
        reason: 'Verify the new version',
        updatedAt: task().updated_at,
      });
    expect((await decision('request_changes', original)).status).toBe(409);
    expect((await decision('approve', original)).status).toBe(409);
    expect(task().status).toBe('building');
    expect((await decision('approve', current)).status).toBe(200);
  });

  it('returns work to the current card owner if the submitter has left the project', async () => {
    db.sqlite
      .prepare("UPDATE tasks SET owner_id = 'peer' WHERE id = ?")
      .run(id);
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    db.sqlite
      .prepare(
        "DELETE FROM project_members WHERE project_id = ? AND user_id = 'user-1'",
      )
      .run(projectId);
    const returned = await human('reviewer', {
      action: 'request_changes',
      reason: 'Restore a missing check',
      updatedAt: task().updated_at,
    });
    expect(returned.status).toBe(200);
    expect(task()).toMatchObject({
      turn_user_id: 'peer',
      turn_reason: 'developing',
      turn_token_id: null,
    });
    expect(
      db.sqlite
        .prepare(
          "SELECT metadata FROM task_events WHERE kind = 'submission.changes_requested'",
        )
        .get(),
    ).toMatchObject({
      metadata: expect.stringContaining('"returnedToUserId":"peer"'),
    });
  });

  it('binds typed verifier checks to the right actor and lets a reviewer pass items separately', async () => {
    const add = async (body: string, verifier: string) => {
      const response = await agent('checklist.add', { body, verifier });
      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        data: {
          acceptanceCriteria: Array<{
            id: string;
            body: string;
            verifier: string;
          }>;
        };
      };
      const criterion = result.data.acceptanceCriteria.find(
        (item) => item.body === body,
      )!;
      expect(criterion.verifier).toBe(verifier);
      return criterion;
    };
    const delivery = await add('Automated tests pass', 'agent');
    const review = await add('Verify first flow', 'human');
    const remaining = await add('Verify second flow', 'human');
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(409);
    expect(
      (
        await agent('checklist.check', {
          criterionId: review.id,
          evidence: 'Verified',
        })
      ).status,
    ).toBe(403);
    expect(
      (await agent('checklist.check', { criterionId: delivery.id })).status,
    ).toBe(400);
    expect(
      (
        await agent('checklist.check', {
          criterionId: delivery.id,
          evidence: 'Tests 42/42',
        })
      ).status,
    ).toBe(200);
    expect(
      (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
    ).toBe(200);
    const { PATCH: checklist } = await import('@/app/api/task-checklist/route');
    const verify = async (userId: string, criterionId: string) => {
      const session = await createSessionToken(
        { id: userId, login: userId, name: userId, avatarUrl: null },
        sessionSecret,
      );
      const item = (await getTask(projectId, id))?.acceptanceCriteria.find(
        (criterion) => criterion.id === criterionId,
      )!;
      return checklist(
        new Request(`${origin}/api/task-checklist`, {
          method: 'PATCH',
          headers: {
            Cookie: `${SESSION_COOKIE}=${session}`,
            Origin: origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            projectId,
            taskId: id,
            id: criterionId,
            completed: true,
            evidence: 'Reviewed on device',
            taskUpdatedAt: task().updated_at,
            updatedAt: item.updatedAt,
          }),
        }),
      );
    };
    expect((await verify('peer', review.id)).status).toBe(200);
    expect(
      (
        await human('reviewer', {
          action: 'approve',
          updatedAt: task().updated_at,
        })
      ).status,
    ).toBe(409);
    expect(task().turn_reason).toBe('awaiting_acceptance');
    expect((await verify('reviewer', remaining.id)).status).toBe(200);
    expect(
      (
        await human('reviewer', {
          action: 'approve',
          updatedAt: task().updated_at,
        })
      ).status,
    ).toBe(200);
    expect(task().status).toBe('shipped');
  });

  it('blocks Agent status shortcuts to shipped without an explicit approval', async () => {
    const old = await agent('complete');
    expect(old.status).toBe(410);
    expect(await old.json()).toMatchObject({
      error: { code: 'complete_removed' },
    });
    const edit = await agent('update', { status: 'shipped' });
    const create = await agentPost(
      new Request(`${origin}/api/v1/tasks`, {
        method: 'POST',
        body: JSON.stringify({ title: 'Bypass', status: 'shipped' }),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      }),
    );
    for (const response of [edit, create]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: 'requires_human_acceptance' },
      });
    }
    expect(task().status).toBe('ideas');
  });

  it('requires evidence, leaves the card in the fixed reviewer queue, and only counts actual acceptance', async () => {
    expect((await agent('submit', { to: '@bob' })).status).toBe(409);
    const submitted = await agent('submit', {
      evidence: [evidence],
      to: '@bob',
    });
    expect(submitted.status).toBe(200);
    expect(task()).toMatchObject({
      status: 'building',
      turn_user_id: 'reviewer',
      turn_reason: 'awaiting_acceptance',
    });
    const since = task().turn_since;
    expect(
      (await listTurnQueue({ projectId, userId: 'reviewer' })).map(
        (item) => item.taskId,
      ),
    ).toContain(id);
    expect(
      (await agent('submit', { evidence: [evidence], to: '@bob' })).status,
    ).toBe(200);
    expect(task().turn_since).toBe(since);
    const denied = await human('nonmember', {
      action: 'approve',
      updatedAt: task().updated_at,
    });
    expect(denied.status).toBe(403);
    expect(task().status).toBe('building');
    const accepted = await human('reviewer', {
      action: 'approve',
      updatedAt: task().updated_at,
    });
    expect(accepted.status).toBe(200);
    expect(task()).toMatchObject({ status: 'shipped', turn_reason: null });
    expect(
      (await listTurnQueue({ projectId, userId: 'reviewer' })).map(
        (item) => item.taskId,
      ),
    ).not.toContain(id);
  });

  it('routes the old handoff through submission and returns the task to the submitting token with a reason', async () => {
    const sent = await agent('handoff', {
      reason: 'awaiting_acceptance',
      evidence: [evidence],
      to: '@bob',
    });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({
      data: { deprecated: 'use submit' },
    });
    const returned = await human('reviewer', {
      action: 'request_changes',
      reason: 'Add test results',
      updatedAt: task().updated_at,
    });
    expect(returned.status).toBe(200);
    expect(task()).toMatchObject({
      status: 'building',
      turn_reason: 'developing',
      turn_token_id: '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
    });
    expect(
      db.sqlite
        .prepare(
          "SELECT body FROM task_events WHERE kind = 'submission.changes_requested'",
        )
        .get(),
    ).toMatchObject({ body: 'Add test results' });
  });

  it('keeps direct human completion available and supports a peer takeover through drag', async () => {
    expect(
      (await agent('submit', { evidence: [evidence], to: '@bob' })).status,
    ).toBe(200);
    const edit = {
      title: 'Edit',
      note: '',
      tag: '产品',
      ownerId: 'user-1',
      status: 'shipped',
      updatedAt: task().updated_at,
    };
    expect((await human('nonmember', edit, 'PUT')).status).toBe(403);
    const items = [
      { id, status: 'shipped', position: 0, updatedAt: task().updated_at },
    ];
    expect((await human('nonmember', { items })).status).toBe(403);
    expect((await human('peer', { items, movedTaskId: id })).status).toBe(200);
    expect(task().status).toBe('shipped');
    expect(
      db.sqlite
        .prepare(
          "SELECT metadata FROM task_events WHERE kind = 'submission.accepted'",
        )
        .get(),
    ).toMatchObject({ metadata: expect.stringContaining('"takeover":true') });

    const other = seedTask(db, { id: 'manual-card' });
    expect((await human('peer', { ...edit, ...other }, 'PUT')).status).toBe(
      200,
    );
  });
  it('keeps the acceptor fixed and requires all acceptance criteria', async () => {
    expect(
      (await agent('submit', { evidence: [evidence], to: '@bob' })).status,
    ).toBe(200);
    const since = task().turn_since;
    expect(
      await (
        await agent('handoff', { reason: 'developing', to: 'self' })
      ).json(),
    ).toMatchObject({ error: { code: 'submission_pending' } });
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const attemptedHandoff = await setTurn(
      new Request(`${origin}/api/task-turn`, {
        method: 'POST',
        headers: {
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          projectId,
          taskId: id,
          to: { kind: 'member', userId: 'peer' },
          reason: 'awaiting_acceptance',
        }),
      }),
    );
    expect(attemptedHandoff.status).toBe(409);
    expect((await agent('archive')).status).toBe(403);
    expect(task()).toMatchObject({
      turn_user_id: 'reviewer',
      turn_since: since,
    });
    expect(
      (await agent('checklist.add', { body: 'Review delivery' })).status,
    ).toBe(200);
    const check = db.sqlite
      .prepare('SELECT id FROM task_acceptance_items WHERE task_id = ?')
      .get(id);
    const incomplete = await human('reviewer', {
      action: 'approve',
      updatedAt: task().updated_at,
    });
    expect(await incomplete.json()).toMatchObject({
      code: 'acceptance_incomplete',
    });
    expect(
      (await agent('checklist.check', { criterionId: check?.id })).status,
    ).toBe(200);
    expect(
      (
        await human('reviewer', {
          action: 'approve',
          updatedAt: task().updated_at,
        })
      ).status,
    ).toBe(200);
  });

  it.each(['open', 'merged'])(
    'submits and accepts a %s required PR as delivery evidence',
    async (state) => {
      db.sqlite
        .prepare(`INSERT INTO github_task_links
        (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
        VALUES (?, ?, 'repo', 'pull_request', 42, 'https://github.com/team/server/pull/42', 'PR', ?, 1, 'head')`)
        .run(id, projectId, state);
      expect((await agent('submit', { to: '@bob' })).status).toBe(200);
      expect((await approve()).status).toBe(200);
      expect(task().status).toBe('shipped');
    },
  );

  it('allows a reviewed open PR to merge without invalidating the same head', async () => {
    db.sqlite
      .prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
      VALUES (?, ?, 'repo', 'pull_request', 42, 'https://github.com/team/server/pull/42', 'PR', 'open', 1, 'head')`)
      .run(id, projectId);
    expect((await agent('submit', { to: '@bob' })).status).toBe(200);
    db.sqlite
      .prepare(
        "UPDATE github_task_links SET state = 'merged' WHERE task_id = ?",
      )
      .run(id);
    expect((await approve()).status).toBe(200);
  });

  it('blocks a closed required PR before approval even when the reviewed head is unchanged', async () => {
    db.sqlite
      .prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
      VALUES (?, ?, 'repo', 'pull_request', 42, 'https://github.com/team/server/pull/42', 'PR', 'open', 1, 'head')`)
      .run(id, projectId);
    expect((await agent('submit', { to: '@bob' })).status).toBe(200);
    const changeState = db.sqlite.prepare(
      'UPDATE github_task_links SET state = ? WHERE task_id = ?',
    );
    changeState.run('closed', id);
    const refused = await approve();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'required_pull_requests_inactive',
    });
    changeState.run('open', id);
    expect((await approve()).status).toBe(200);
  });

  it('checks required PR state when a human completes a card without a submission', async () => {
    db.sqlite
      .prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
      VALUES (?, ?, 'repo', 'pull_request', 42, 'https://github.com/team/server/pull/42', 'PR', 'closed', 1, 'head')`)
      .run(id, projectId);
    const complete = () =>
      human('user-1', {
        items: [
          { id, status: 'shipped', position: 0, updatedAt: task().updated_at },
        ],
        movedTaskId: id,
      });
    const refused = await complete();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'required_pull_requests_inactive',
    });
    db.sqlite
      .prepare("UPDATE github_task_links SET state = 'open' WHERE task_id = ?")
      .run(id);
    expect((await complete()).status).toBe(200);
    expect(task().status).toBe('shipped');
  });

  it('blocks a closed required PR and keeps reference PRs outside the delivery snapshot', async () => {
    const add = db.sqlite.prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
      VALUES (?, ?, ?, 'pull_request', ?, ?, ?, 'open', 1, ?)`);
    const requiredUrl = 'https://github.com/team/server/pull/8';
    const referenceUrl = 'https://github.com/team/client/pull/3';
    add.run(id, projectId, 'server', 8, requiredUrl, 'Server', 'required-head');
    add.run(id, projectId, 'client', 3, referenceUrl, 'Client', null);
    db.sqlite
      .prepare("UPDATE github_task_links SET state = 'closed' WHERE url = ?")
      .run(requiredUrl);
    const submit = () => agent('submit', { to: '@bob', evidence: [evidence] });
    const notReady = await submit();
    expect(notReady.status).toBe(409);
    expect(await notReady.json()).toMatchObject({
      error: { code: 'required_pull_requests_inactive' },
    });

    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const setRole = (requestOrigin: string) =>
      setLinkRole(
        new Request(`${origin}/api/github/task-link`, {
          method: 'PATCH',
          headers: {
            Cookie: `${SESSION_COOKIE}=${session}`,
            Origin: requestOrigin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            projectId,
            taskId: id,
            url: referenceUrl,
            deliveryRole: 'reference',
          }),
        }),
      );
    expect((await setRole('https://other.test')).status).toBe(403);
    expect((await setRole(origin)).status).toBe(200);
    expect((await submit()).status).toBe(409);
    db.sqlite
      .prepare("UPDATE github_task_links SET state = 'open' WHERE url = ?")
      .run(requiredUrl);
    expect((await submit()).status).toBe(200);
    const snapshot = db.sqlite
      .prepare('SELECT snapshot FROM task_submissions WHERE task_id = ?')
      .get(id) as { snapshot: string };
    expect(JSON.parse(snapshot.snapshot).pullRequests).toEqual([
      ['server', 8, 'required-head'],
    ]);

    db.sqlite
      .prepare(
        "UPDATE github_task_links SET head_sha = 'new-reference' WHERE url = ?",
      )
      .run(referenceUrl);
    expect((await getTask(projectId, id))?.submission?.state).toBe('pending');
    db.sqlite
      .prepare(
        "UPDATE github_task_links SET head_sha = 'new-required' WHERE url = ?",
      )
      .run(requiredUrl);
    expect((await getTask(projectId, id))?.submission?.state).toBe('stale');
  });

  it('rejects a required PR closed while committing a submission', async () => {
    db.sqlite
      .prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
      VALUES (?, ?, 'repo', 'pull_request', 42, 'https://github.com/team/server/pull/42', 'PR', 'open', 1, 'head')`)
      .run(id, projectId);
    const batch = db.batch.bind(db);
    const observed = vi
      .spyOn(db, 'batch')
      .mockImplementation(async (statements) => {
        if (
          statements.some((statement) =>
            String(Reflect.get(statement, 'query')).includes(
              "SET status = 'building',",
            ),
          )
        ) {
          db.sqlite
            .prepare(
              "UPDATE github_task_links SET state = 'closed' WHERE task_id = ?",
            )
            .run(id);
        }
        return batch(statements);
      });
    try {
      expect(
        (await agent('submit', { to: '@bob', evidence: [evidence] })).status,
      ).toBe(409);
      expect(
        db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_submissions').get(),
      ).toEqual({ n: 0 });
      expect(observed).toHaveBeenCalled();
    } finally {
      observed.mockRestore();
    }
  });

  it('rejects a required PR closed while committing an approval', async () => {
    db.sqlite
      .prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
      VALUES (?, ?, 'repo', 'pull_request', 42, 'https://github.com/team/server/pull/42', 'PR', 'open', 1, 'head')`)
      .run(id, projectId);
    expect((await agent('submit', { to: '@bob' })).status).toBe(200);
    const batch = db.batch.bind(db);
    const race = vi.spyOn(db, 'batch').mockImplementationOnce((statements) => {
      db.sqlite
        .prepare(
          "UPDATE github_task_links SET state = 'closed' WHERE task_id = ?",
        )
        .run(id);
      return batch(statements);
    });
    try {
      expect((await approve()).status).toBe(409);
      expect(task().status).toBe('building');
      expect(race).toHaveBeenCalled();
    } finally {
      race.mockRestore();
    }
  });

  it('projects only the required PRs in a mixed delivery regardless of ordering', () => {
    const insert = db.sqlite.prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha, delivery_role)
      VALUES (?, ?, ?, 'pull_request', ?, ?, 'PR', 'merged', 1, ?, ?)`);
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            repo: fc.constantFrom('api', 'web', 'worker'),
            role: fc.constantFrom('required', 'reference'),
          }),
          { maxLength: 14 },
        ),
        (pullRequests) => {
          db.sqlite
            .prepare('DELETE FROM github_task_links WHERE task_id = ?')
            .run(id);
          pullRequests.forEach(({ repo, role }, index) =>
            insert.run(
              id,
              projectId,
              repo,
              index + 1,
              `https://github.com/team/${repo}/pull/${index + 1}`,
              `head-${index}`,
              role,
            ),
          );
          const expected = pullRequests
            .flatMap(({ repo, role }, index) =>
              role === 'required'
                ? [{ repo, number: index + 1, head: `head-${index}` }]
                : [],
            )
            .sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number)
            .map(({ repo, number, head }) => [repo, number, head]);
          const record = db.sqlite
            .prepare(
              'SELECT snapshot FROM task_delivery_inputs WHERE task_id = ?',
            )
            .get(id) as { snapshot: string };
          expect(JSON.parse(record.snapshot).pullRequests).toEqual(expected);
        },
      ),
      { seed: 4438, numRuns: 50 },
    );
  });

  it('invalidates approval when a linked PR changes and queues exactly one reminder to the submitting Agent', async () => {
    const tokenId = '212a52eb-f680-4372-b9a8-7a0f4e81a4be';
    db.sqlite
      .prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha, head_updated_at)
      VALUES (?, ?, 'repo', 'pull_request', 42, 'https://github.com/a/b/pull/42', 'PR', 'merged', 1, ?, 100)`)
      .run(id, projectId, 'a'.repeat(40));
    expect((await agent('submit', { to: '@bob' })).status).toBe(200);
    const before = (await getTask(projectId, id))?.submission;
    const since = task().turn_since;
    const update = (headSha: string, headUpdatedAt: number) =>
      updateLinkedTasksFromGitHub({
        projectIds: [projectId],
        repositoryId: 'repo',
        kind: 'pull_request',
        number: 42,
        title: 'PR',
        state: 'merged',
        url: 'https://github.com/a/b/pull/42',
        headSha,
        headUpdatedAt,
      });
    await update('b'.repeat(40), 200);
    await update('a'.repeat(40), 100);
    expect(task()).toMatchObject({
      status: 'building',
      turn_user_id: 'reviewer',
      turn_since: since,
    });
    expect((await getTask(projectId, id))?.submission).toMatchObject({
      id: before?.id,
      state: 'stale',
    });
    const refused = await human('reviewer', {
      action: 'approve',
      updatedAt: task().updated_at,
    });
    expect(await refused.json()).toMatchObject({ code: 'submission_stale' });
    await runTaskSubmissionNotifications({ scan: true });
    await runTaskSubmissionNotifications({ scan: true });
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE kind = 'submission.stale'",
        )
        .get(),
    ).toEqual({ n: 1 });
    // The stale notice is a mention of the agent; its queue lists the card
    // once, as a delivery to resubmit.
    expect(
      await listTurnQueue({ projectId, userId: 'user-1', tokenId }),
    ).toEqual([expect.objectContaining({ type: 'resubmit', taskId: id })]);
    expect(
      await listTurnQueue({
        projectId,
        userId: 'user-1',
        tokenId,
        resubmits: false,
      }),
    ).toEqual([expect.objectContaining({ type: 'mention', taskId: id })]);
    const oldRevision = task().updated_at;
    expect((await agent('submit', { to: '@bob' })).status).toBe(200);
    expect(task().turn_since).toBe(since);
    const wrongVersion = await human('reviewer', {
      items: [{ id, status: 'shipped', position: 0, updatedAt: oldRevision }],
    });
    expect(wrongVersion.status).toBe(409);
    expect(
      await listTurnQueue({ projectId, userId: 'user-1', tokenId }),
    ).toEqual([]);
    expect(
      (
        await human('reviewer', {
          action: 'approve',
          updatedAt: task().updated_at,
        })
      ).status,
    ).toBe(200);
    await update('c'.repeat(40), 300);
    expect(task().status).toBe('shipped');
  });

  it('rechecks the delivery inside the approval batch', async () => {
    expect(
      (await agent('submit', { evidence: [evidence], to: '@bob' })).status,
    ).toBe(200);
    const originalBatch = db.batch.bind(db);
    const race = vi
      .spyOn(db, 'batch')
      .mockImplementationOnce(async (statements) => {
        db.sqlite
          .prepare('INSERT INTO task_delivery_evidence VALUES (?, ?)')
          .run(id, 'Late evidence');
        return originalBatch(statements);
      });
    try {
      expect(
        (
          await human('reviewer', {
            action: 'approve',
            updatedAt: task().updated_at,
          })
        ).status,
      ).toBe(409);
      expect(task().status).toBe('building');
      expect(
        db.sqlite
          .prepare(
            "SELECT id FROM task_events WHERE kind = 'submission.accepted'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      race.mockRestore();
    }
  });

  it('lets collaborators add evidence during acceptance and requires a new version before approval', async () => {
    expect(
      (await agent('submit', { evidence: [evidence], to: '@bob' })).status,
    ).toBe(200);
    const collaborator = seedAgentToken(
      db,
      '34422c38-1781-4389-825c-94c54d81c4ab',
      'a'.repeat(48),
      'Other Agent',
    );
    const comment = await agentPatch(
      agentRequest(
        collaborator,
        { id, action: 'comment', body: 'Retested' },
        'peer-comment',
      ),
    );
    expect(comment.status).toBe(200);
    const add = await agentPatch(
      agentRequest(
        collaborator,
        { id, action: 'evidence.add', evidence: 'Verified report' },
        'peer-evidence',
      ),
    );
    expect(add.status).toBe(200);
    expect((await getTask(projectId, id))?.submission?.state).toBe('stale');
    expect((await agent('submit', { to: '@bob' })).status).toBe(200);
    expect((await getTask(projectId, id))?.submission?.evidence).toEqual([
      'Verified report',
      evidence,
    ]);
  });

  it('normalizes quoted arrays without replacing historical evidence or refreshing a stale snapshot', async () => {
    db.close();
    db = new TestD1Database();
    applyMigrations(db, 32);
    configureEnvironment(db);
    seedProject(db);
    seedTask(db);
    const original = {
      pullRequests: [],
      attachments: [],
      evidence: ['Original delivery'],
      checks: [['check-id', 1, 'Original proof', null]],
    };
    const quoted = Object.fromEntries(
      Object.entries(original).map(([field, value]) => [
        field,
        JSON.stringify(value),
      ]),
    );
    db.sqlite
      .prepare(`INSERT INTO task_submissions
      (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, submitted_at)
      VALUES (?, ?, 'old-snapshot', 'user-1', 'user-1', 'pending', ?, 1)`)
      .run(id, projectId, JSON.stringify(quoted));
    db.sqlite
      .prepare(
        "UPDATE tasks SET status='building', turn_reason='awaiting_acceptance' WHERE id=?",
      )
      .run(id);
    db.sqlite
      .prepare(
        "INSERT INTO task_delivery_evidence (task_id, value) VALUES (?, 'More recent evidence')",
      )
      .run(id);

    db.exec(
      readFileSync('drizzle/0033_canonical_delivery_snapshots.sql', 'utf8'),
    );

    const migrated = db.sqlite
      .prepare('SELECT snapshot FROM task_submissions WHERE task_id=?')
      .get(id) as { snapshot: string };
    expect(JSON.parse(migrated.snapshot)).toEqual(original);
    db.exec(readFileSync('drizzle/0034_github_pr_delivery_roles.sql', 'utf8'));
    db.exec(readFileSync('drizzle/0035_subtask_reviewer.sql', 'utf8'));
    applyMigrationFile(db, '0040_agents.sql');
    applyMigrationFile(db, '0041_project_autonomy.sql');
    applyMigrationFile(db, '0046_task_agent_owner.sql');
    applyMigrationFile(db, '0048_task_dependencies.sql');
    applyMigrationFile(db, '0049_task_brief.sql');
    applyMigrationFile(db, '0050_report_attachments.sql');
    applyMigrationFile(db, '0051_task_relations.sql');
    applyMigrationFile(db, '0052_open_cards_have_a_turn.sql');
    applyMigrationFile(db, '0053_screenshot_evidence.sql');
    applyMigrationFile(db, '0055_releases.sql');
    expect((await getTask(projectId, id))?.submission).toMatchObject({
      id: 'old-snapshot',
      state: 'stale',
      evidence: ['Original delivery'],
    });
    const fresh = db.sqlite
      .prepare('SELECT snapshot FROM task_delivery_inputs WHERE task_id=?')
      .get(id) as { snapshot: string };
    expect(JSON.parse(fresh.snapshot)).toEqual({
      pullRequests: [],
      attachments: [],
      evidence: ['More recent evidence'],
    });
  });

  it('migrates existing PRs as required without changing submitted delivery versions', () => {
    db.close();
    db = new TestD1Database();
    applyMigrations(db, 33);
    seedProject(db);
    seedTask(db);
    db.sqlite
      .prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha)
      VALUES (?, ?, 'repo', 'pull_request', 1, 'https://github.com/team/api/pull/1', 'API', 'merged', 1, 'head')`)
      .run(id, projectId);
    const input = db.sqlite.prepare(
      'SELECT snapshot FROM task_delivery_inputs WHERE task_id = ?',
    );
    const before = input.get(id);
    db.exec(readFileSync('drizzle/0034_github_pr_delivery_roles.sql', 'utf8'));
    expect(input.get(id)).toEqual(before);
    expect(
      db.sqlite
        .prepare(
          'SELECT delivery_role FROM github_task_links WHERE task_id = ?',
        )
        .get(id),
    ).toEqual({ delivery_role: 'required' });
  });

  it('backfills only active historical acceptance and keeps its original wait', async () => {
    db.close();
    db = new TestD1Database();
    applyMigrations(db, 27);
    configureEnvironment(db);
    seedProject(db);
    for (const taskId of [id, 'archived', 'already-accepted'])
      seedTask(db, { id: taskId });
    db.sqlite
      .exec(`UPDATE tasks SET turn_kind = 'member', turn_user_id = 'user-1',
      turn_reason = 'awaiting_acceptance', turn_since = 100;
      UPDATE tasks SET archived_at = 99 WHERE id = 'archived';
      UPDATE tasks SET status = 'shipped' WHERE id = 'already-accepted';`);
    const migration = await import('node:fs/promises').then((fs) =>
      fs.readFile('drizzle/0028_task_submissions.sql', 'utf8'),
    );
    db.exec(migration);
    expect(
      db.sqlite
        .prepare('SELECT task_id, snapshot, submitted_at FROM task_submissions')
        .all(),
    ).toEqual([{ task_id: id, snapshot: null, submitted_at: 100 }]);
    expect(task()).toMatchObject({ status: 'building', turn_since: 100 });
    for (const file of [
      '0029_github_completion_submission.sql',
      '0030_task_archive_reason.sql',
      '0031_acceptance_verifiers.sql',
      '0032_task_event_outbox.sql',
      '0033_canonical_delivery_snapshots.sql',
      '0034_github_pr_delivery_roles.sql',
      '0035_subtask_reviewer.sql',
      '0036_review_integrity.sql',
      '0037_review_hardening.sql',
      '0038_stage_reviews.sql',
      '0039_finished_task_cleanup.sql',
      '0040_agents.sql',
      '0041_project_autonomy.sql',
      '0046_task_agent_owner.sql',
      '0048_task_dependencies.sql',
      '0049_task_brief.sql',
      '0050_report_attachments.sql',
      '0051_task_relations.sql',
      '0052_open_cards_have_a_turn.sql',
      '0053_screenshot_evidence.sql',
      '0055_releases.sql',
    ]) {
      const sql = await import('node:fs/promises').then((fs) =>
        fs.readFile(`drizzle/${file}`, 'utf8'),
      );
      db.exec(sql);
    }
    expect(
      (
        await human('user-1', {
          action: 'approve',
          updatedAt: task().updated_at,
        })
      ).status,
    ).toBe(200);
  });
});
