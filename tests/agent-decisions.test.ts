import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { POST as answerPOST } from '@/app/api/task-decisions/route';
import { POST as commentPOST } from '@/app/api/task-events/route';
import { GET as turnsGET } from '@/app/api/turns/route';
import { PATCH } from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { activityVisibility } from '@/lib/turns';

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

const agentId = '11111111-1111-4111-8111-111111111111';
const taskId = 'task-00000001';
const users = {
  alice: { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
  bob: { id: 'user-2', login: 'bob', name: 'Bob', avatarUrl: null },
};

describe('structured decisions', () => {
  let database: TestD1Database;
  let agent: string;
  let keys = 0;

  beforeEach(() => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    seedProject(database);
    seedTask(database);
    database.exec(
      "INSERT INTO users(id,login,name,created_at,updated_at) VALUES ('user-2','bob','Bob',1,1); INSERT INTO project_members VALUES ('project-1','user-2','member',1)",
    );
    agent = seedAgentToken(database, agentId, 'a'.repeat(48), 'builder');
  });
  afterEach(() => database.close());

  async function act(action: string, body: Record<string, unknown> = {}) {
    const response = await PATCH(
      agentRequest(agent, { id: taskId, action, ...body }, `key-${keys++}`),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        ok: boolean;
        data?: { decision?: { id: string; status: string } };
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

  async function answer(
    user: keyof typeof users,
    decisionId: string,
    text: string,
  ) {
    return answerPOST(
      await web(user, '/api/task-decisions', 'POST', {
        projectId: 'project-1',
        taskId,
        decisionId,
        answer: text,
      }),
    );
  }

  async function comment(user: keyof typeof users, body: string) {
    const response = await commentPOST(
      await web(user, '/api/task-events', 'POST', {
        projectId: 'project-1',
        taskId,
        body,
      }),
    );
    return (await response.json()) as { turnReturned: boolean };
  }

  const card = () =>
    database.sqlite
      .prepare(
        'SELECT turn_kind, turn_user_id, turn_token_id, turn_reason, turn_note FROM tasks WHERE id = ?',
      )
      .get(taskId) as Record<string, unknown>;
  const decision = (id: string) =>
    database.sqlite
      .prepare(
        'SELECT status, answer, answered_by FROM task_decisions WHERE id = ?',
      )
      .get(id) as Record<string, unknown>;

  it('hands the card to the sponsor and back once they pick an option', async () => {
    const asked = await act('ask', {
      question: 'CSV or XLSX?',
      options: ['CSV', 'XLSX', 'CSV'],
    });
    expect(asked.status).toBe(200);
    const id = asked.body.data!.decision!.id;
    expect(card()).toMatchObject({
      turn_kind: 'member',
      turn_user_id: 'user-1',
      turn_token_id: null,
      turn_reason: 'awaiting_decision',
    });
    expect(String(card().turn_note)).toContain('· XLSX');
    expect(activityVisibility('decision.asked')).toBe('conversation');
    expect(activityVisibility('decision.answered')).toBe('conversation');

    // Alice's inbox carries the question with its options, deduplicated.
    const queue = (await (
      await turnsGET(
        await web('alice', '/api/turns?projectId=project-1', 'GET'),
      )
    ).json()) as {
      items: Array<{ decision?: { id: string; options: string[] } | null }>;
    };
    expect(queue.items[0]?.decision).toMatchObject({
      id,
      options: ['CSV', 'XLSX'],
    });

    expect((await answer('alice', id, 'XLSX')).status).toBe(200);
    expect(decision(id)).toEqual({
      status: 'answered',
      answer: 'XLSX',
      answered_by: 'user-1',
    });
    expect(card()).toMatchObject({
      turn_kind: 'agent',
      turn_user_id: 'user-1',
      turn_token_id: agentId,
      turn_reason: 'developing',
    });
    expect(String(card().turn_note)).toContain('答复：XLSX');
    const kinds = database.sqlite
      .prepare('SELECT kind, source FROM task_events ORDER BY created_at, kind')
      .all();
    expect(kinds).toEqual(
      expect.arrayContaining([
        { kind: 'decision.asked', source: 'agent' },
        { kind: 'decision.answered', source: 'user' },
        { kind: 'turn.changed', source: 'user' },
      ]),
    );

    // Answering twice is refused and leaves the turn alone.
    expect((await answer('alice', id, 'CSV')).status).toBe(409);
  });

  it('lets the person asked or an owner answer, nobody else', async () => {
    const asked = await act('ask', { question: 'Ship today?', to: '@alice' });
    const id = asked.body.data!.decision!.id;
    expect((await answer('bob', id, 'yes')).status).toBe(403);
    expect(decision(id)).toMatchObject({ status: 'open' });

    const toBob = await act('ask', { question: 'Which API?', to: '@bob' });
    expect(toBob.status).toBe(200);
    // The newer question replaced the older one.
    expect(decision(id)).toMatchObject({ status: 'cancelled' });
    const bobQuestion = toBob.body.data!.decision!.id;
    expect(card()).toMatchObject({ turn_user_id: 'user-2' });
    // Alice owns the project and may answer for Bob; the turn Bob held returns.
    expect((await answer('alice', bobQuestion, 'v2')).status).toBe(200);
    expect(card()).toMatchObject({
      turn_kind: 'agent',
      turn_token_id: agentId,
    });

    expect(
      (await act('ask', { question: 'Which?', to: '@nobody' })).body.error
        ?.code,
    ).toBe('invalid_target');
    expect(
      (await act('ask', { question: 'Which?', options: ['', 'x'] })).body.error
        ?.code,
    ).toBe('invalid_decision');
  });

  it('takes a comment from the person asked as the answer, follow-ups included', async () => {
    const asked = await act('ask', { question: 'CSV or XLSX?' });
    const id = asked.body.data!.decision!.id;
    // Bob's comment answers nothing: the turn is Alice's.
    expect((await comment('bob', 'I would pick CSV')).turnReturned).toBe(false);
    expect(decision(id)).toMatchObject({ status: 'open', answer: null });
    expect(card()).toMatchObject({ turn_reason: 'awaiting_decision' });

    // Alice's follow-up still goes back: the agent judges what it means.
    expect((await comment('alice', '先别动，成本多少？')).turnReturned).toBe(
      true,
    );
    expect(decision(id)).toMatchObject({
      status: 'answered',
      answer: '先别动，成本多少？',
    });
    expect(card()).toMatchObject({
      turn_kind: 'agent',
      turn_token_id: agentId,
      turn_reason: 'developing',
    });
    expect(String(card().turn_note)).toContain(
      'Alice 在卡片上评论：先别动，成本多少？',
    );
    expect(String(card().turn_note)).toContain('问题：CSV or XLSX?');
    const answered = database.sqlite
      .prepare(
        "SELECT metadata FROM task_events WHERE task_id = ? AND kind = 'decision.answered'",
      )
      .get(taskId) as { metadata: string };
    expect(JSON.parse(answered.metadata)).toMatchObject({ via: 'comment' });
    // Once the turn is back, further comments change nothing.
    expect((await comment('alice', 'Thanks')).turnReturned).toBe(false);
  });

  it('returns a blocked handoff when the person replies on the card', async () => {
    expect(
      (
        await act('handoff', {
          to: '@bob',
          reason: 'blocked',
          note: 'Need the staging credentials',
        })
      ).status,
    ).toBe(200);
    expect(card()).toMatchObject({ turn_user_id: 'user-2' });
    expect((await comment('bob', 'Added them to the vault')).turnReturned).toBe(
      true,
    );
    expect(card()).toMatchObject({
      turn_kind: 'agent',
      turn_token_id: agentId,
      turn_reason: 'developing',
    });
    expect(String(card().turn_note)).toContain('Added them to the vault');
  });

  it('never takes back a newer turn with a comment', async () => {
    const id = (await act('ask', { question: 'CSV?' })).body.data!.decision!.id;
    database.exec('UPDATE tasks SET turn_since = turn_since + 5');
    expect((await comment('alice', 'CSV')).turnReturned).toBe(false);
    expect(decision(id)).toMatchObject({ status: 'open' });
    expect(card()).toMatchObject({ turn_reason: 'awaiting_decision' });
  });

  it('prevents a second agent stealing a decision or a stale answer reclaiming the turn', async () => {
    const id = (await act('ask', { question: 'CSV?' })).body.data!.decision!.id;
    const peer = seedAgentToken(
      database,
      '22222222-2222-4222-8222-222222222222',
      'b'.repeat(48),
      'reviewer',
    );
    expect(
      (
        await PATCH(
          agentRequest(
            peer,
            { id: taskId, action: 'ask', question: 'Keep API?' },
            'other-key',
          ),
        )
      ).status,
    ).toBe(409);
    database.exec('UPDATE tasks SET turn_since=1');
    expect((await answer('alice', id, 'CSV')).status).toBe(409);
    expect(decision(id)).toMatchObject({ status: 'open' });
  });

  it('does not return a turn a member handed over', async () => {
    database.sqlite
      .prepare(
        "UPDATE tasks SET turn_kind='member', turn_user_id='user-1', turn_reason='blocked', turn_since=5 WHERE id=?",
      )
      .run(taskId);
    expect((await comment('alice', 'Still blocked')).turnReturned).toBe(false);
    expect(card()).toMatchObject({ turn_kind: 'member' });
  });

  it('hands the turn to the sponsor when the agent stopped working', async () => {
    const id = (await act('ask', { question: 'Proceed?', to: '@bob' })).body
      .data!.decision!.id;
    database.sqlite
      .prepare("UPDATE agents SET status = 'paused' WHERE id = ?")
      .run(agentId);
    expect((await answer('bob', id, 'yes')).status).toBe(200);
    expect(card()).toMatchObject({
      turn_kind: 'member',
      turn_user_id: 'user-1',
      turn_token_id: null,
      turn_reason: 'developing',
    });
  });

  it('cancels open questions when the card is archived', async () => {
    const id = (await act('ask', { question: 'Proceed?' })).body.data!.decision!
      .id;
    database.sqlite
      .prepare('UPDATE tasks SET archived_at = 9, updated_at = 9 WHERE id = ?')
      .run(taskId);
    expect(decision(id)).toMatchObject({ status: 'cancelled' });
    expect((await answer('alice', id, 'yes')).status).toBe(409);
    expect(
      (await act('ask', { question: 'Again?' })).status,
    ).toBeGreaterThanOrEqual(400);
  });
});
