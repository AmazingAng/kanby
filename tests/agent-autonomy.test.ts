import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GET as getTasks, PATCH } from '@/app/api/v1/tasks/route';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
  setAutonomy,
} from './support/fixtures';

const builderId = '11111111-1111-4111-8111-111111111111';
const reviewerId = '22222222-2222-4222-8222-222222222222';
const taskId = 'task-00000001';

describe('agent autonomy levels', () => {
  let database: TestD1Database;
  let builder: string;
  let reviewer: string;
  let keys = 0;

  beforeEach(() => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    seedProject(database);
    seedTask(database);
    builder = seedAgentToken(database, builderId, 'b'.repeat(48), 'builder');
    reviewer = seedAgentToken(database, reviewerId, 'r'.repeat(48), 'reviewer');
  });
  afterEach(() => database.close());

  async function act(token: string, action: string, body = {}) {
    const response = await PATCH(
      agentRequest(token, { id: taskId, action, ...body }, `key-${keys++}`),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        ok: boolean;
        data?: Record<string, unknown>;
        error?: { code: string };
      },
    };
  }

  function addCheck(verifier: 'agent' | 'human', id = `check-${verifier}`) {
    database.sqlite
      .prepare(
        "INSERT INTO task_acceptance_items (id, project_id, task_id, body, completed, verifier, position, created_by, created_at, updated_at) VALUES (?, 'project-1', ?, ?, 0, ?, 0, 'user-1', 1, 1)",
      )
      .run(id, taskId, `${verifier} check`, verifier);
    return id;
  }

  async function verified() {
    const check = addCheck('agent');
    expect(
      (
        await act(builder, 'checklist.check', {
          criterionId: check,
          evidence: 'npm test: 12 passed',
        })
      ).status,
    ).toBe(200);
  }

  const card = () =>
    database.sqlite
      .prepare(
        'SELECT status, archived_at, archive_reason, turn_kind, turn_token_id, turn_reason FROM tasks WHERE id = ?',
      )
      .get(taskId) as Record<string, unknown>;

  it('lets one agent review another agent’s delivery in a peer project', async () => {
    setAutonomy(database, 'peer');
    await verified();
    const submitted = await act(builder, 'submit', {
      to: '@alice/reviewer',
      note: 'Please review',
    });
    expect(submitted.status).toBe(200);
    expect(card()).toMatchObject({
      status: 'building',
      turn_kind: 'agent',
      turn_token_id: reviewerId,
      turn_reason: 'awaiting_acceptance',
    });

    // An unrelated member's Agent cannot approve this delivery. The reviewer's
    // own Agent or a project-owner Agent may explicitly approve via CLI.
    database.exec(
      "INSERT INTO users(id,login,name,created_at,updated_at) VALUES ('peer','peer','Peer',1,1); INSERT INTO project_members VALUES ('project-1','peer','member',1)",
    );
    const outsiderId = '33333333-3333-4333-8333-333333333333';
    const outsider = seedAgentToken(
      database,
      outsiderId,
      'o'.repeat(48),
      'outsider',
    );
    database.sqlite
      .prepare('UPDATE agents SET sponsor_user_id=? WHERE id=?')
      .run('peer', outsiderId);
    expect((await act(outsider, 'accept')).body.error?.code).toBe(
      'requires_designated_acceptor',
    );
    const returned = await act(reviewer, 'return', {
      note: 'Add a test for the empty case',
    });
    expect(returned.status).toBe(200);
    expect(card()).toMatchObject({
      turn_kind: 'agent',
      turn_token_id: builderId,
      turn_reason: 'developing',
    });

    await act(builder, 'submit', { to: '@alice/reviewer' });
    const accepted = await act(reviewer, 'accept', { note: 'Looks right' });
    expect(accepted.status).toBe(200);
    expect(card()).toMatchObject({ status: 'shipped', turn_kind: null });
    const event = database.sqlite
      .prepare(
        "SELECT source, actor_id FROM task_events WHERE kind = 'submission.accepted'",
      )
      .get();
    expect(event).toEqual({ source: 'agent', actor_id: reviewerId });
  });

  it('keeps automatic Agent routing subject to supervised and distinct-reviewer policies', async () => {
    await verified();
    expect(
      (await act(builder, 'submit', { to: '@alice/reviewer' })).body.error
        ?.code,
    ).toBe('requires_human_acceptor');
    setAutonomy(database, 'peer');
    expect(
      (await act(builder, 'submit', { to: '@alice/builder' })).body.error?.code,
    ).toBe('invalid_acceptor');
  });

  it('lets the submitting agent withdraw a pending delivery', async () => {
    await verified();
    await act(builder, 'submit', { to: 'owner' });
    expect((await act(reviewer, 'withdraw')).body.error?.code).toBe(
      'requires_submitter',
    );
    const withdrawn = await act(builder, 'withdraw', {
      note: 'Found a regression',
    });
    expect(withdrawn.status).toBe(200);
    expect(card()).toMatchObject({
      status: 'building',
      turn_kind: 'agent',
      turn_token_id: builderId,
      turn_reason: 'developing',
    });
    const detail = await getTasks(
      new Request(`${origin}/api/v1/tasks?id=${taskId}&markRead=0`, {
        headers: { Authorization: `Bearer ${builder}` },
      }),
    );
    const payload = (await detail.json()) as {
      data: { thread: Array<{ kind: string }>; submission?: unknown };
    };
    expect(payload.data.thread.map((entry) => entry.kind)).toContain(
      'submission.withdrawn',
    );
    // A fresh submission is possible again.
    expect((await act(builder, 'submit', { to: 'owner' })).status).toBe(200);
  });

  it('accepts a machine-verified delivery on submit in an autonomous project', async () => {
    setAutonomy(database, 'autonomous');
    await verified();
    const submitted = await act(builder, 'submit', { to: 'owner' });
    expect(submitted.body.data?.autoAccepted).toBe(true);
    expect(card()).toMatchObject({ status: 'shipped' });
    expect(
      database.sqlite
        .prepare(
          "SELECT source, actor_id FROM task_events WHERE kind = 'submission.accepted'",
        )
        .get(),
    ).toEqual({ source: 'system', actor_id: 'kanby' });
  });

  it('leaves a delivery with a human check to its acceptor even when autonomous', async () => {
    setAutonomy(database, 'autonomous');
    await verified();
    addCheck('human');
    const submitted = await act(builder, 'submit', { to: 'owner' });
    expect(submitted.body.data?.autoAccepted).toBe(false);
    expect(card()).toMatchObject({
      status: 'building',
      turn_reason: 'awaiting_acceptance',
    });
  });

  it('lets agents archive unneeded cards only where agents may decide', async () => {
    expect(
      (await act(builder, 'archive', { reason: 'cancelled' })).status,
    ).toBe(403);
    setAutonomy(database, 'peer');
    expect((await act(builder, 'archive', { reason: 'accepted' })).status).toBe(
      400,
    );
    const archived = await act(builder, 'archive', {
      reason: 'duplicate',
      note: 'Same as KANBY-2',
    });
    expect(archived.status).toBe(200);
    expect(card()).toMatchObject({ archive_reason: 'duplicate' });
    expect(card().archived_at).not.toBeNull();
  });

  it('refuses to archive a card with a pending delivery', async () => {
    setAutonomy(database, 'peer');
    await verified();
    await act(builder, 'submit', { to: 'owner' });
    expect(
      (await act(reviewer, 'archive', { reason: 'cancelled' })).status,
    ).toBe(409);
    expect(card().archived_at).toBeNull();
  });
});
