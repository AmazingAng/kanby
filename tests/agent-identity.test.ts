import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DELETE as deleteToken,
  GET as listTokens,
  PATCH as patchAgent,
  POST as createToken,
} from '@/app/api/agent-tokens/route';
import { GET as listAgentProjects } from '@/app/api/v1/projects/route';
import { PATCH as patchTask } from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  origin,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

describe('agents as first-class identities', () => {
  let database: TestD1Database;
  let session: string;

  beforeEach(async () => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    seedProject(database);
    seedTask(database);
    session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
  });
  afterEach(() => database.close());

  function browser(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    body?: Record<string, unknown>,
  ) {
    return new Request(`${origin}/api/agent-tokens?projectId=project-1`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE}=${session}`,
        Origin: origin,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body
        ? { body: JSON.stringify({ projectId: 'project-1', ...body }) }
        : {}),
    });
  }

  async function newAgent(name: string) {
    const response = await createToken(
      browser('POST', { name, description: 'Writes code', expiresInDays: 30 }),
    );
    expect(response.status).toBe(201);
    return (await response.json()) as {
      token: string;
      record: { id: string; agentId: string };
    };
  }

  function agentPatch(token: string, body: Record<string, unknown>) {
    return patchTask(
      new Request(`${origin}/api/v1/tasks`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  }

  const claims = () =>
    database.sqlite
      .prepare('SELECT token_id FROM task_agent_claims')
      .all() as Array<{ token_id: string }>;

  it('keeps the agent and its claims when a token is rotated', async () => {
    const first = await newAgent('codex');
    expect(first.record.agentId).not.toBe(first.record.id);
    const claim = await agentPatch(first.token, {
      id: 'task-00000001',
      action: 'claim',
      leaseMinutes: 30,
    });
    expect(claim.status).toBe(200);
    expect(claims()).toEqual([{ token_id: first.record.agentId }]);

    const rotated = await createToken(
      browser('POST', { agentId: first.record.agentId, expiresInDays: 30 }),
    );
    expect(rotated.status).toBe(201);
    const second = (await rotated.json()) as {
      token: string;
      record: { id: string; agentId: string };
    };
    expect(second.record.agentId).toBe(first.record.agentId);
    expect(
      (await deleteToken(browser('DELETE', { tokenId: first.record.id })))
        .status,
    ).toBe(200);

    // The old credential stops working, the identity and claim stay.
    expect(
      (
        await listAgentProjects(
          new Request(`${origin}/api/v1/projects`, {
            headers: { Authorization: `Bearer ${first.token}` },
          }),
        )
      ).status,
    ).toBe(401);
    expect(claims()).toEqual([{ token_id: first.record.agentId }]);
    expect(
      (
        await agentPatch(second.token, {
          id: 'task-00000001',
          action: 'heartbeat',
          leaseMinutes: 30,
        })
      ).status,
    ).toBe(200);

    const listing = (await (await listTokens(browser('GET'))).json()) as {
      agents: Array<{ id: string; status: string; tokens: unknown[] }>;
    };
    expect(listing.agents).toMatchObject([
      { id: first.record.agentId, status: 'active' },
    ]);
    expect(listing.agents[0]?.tokens).toHaveLength(2);
  });

  it('refuses a second live agent with the same name for one member', async () => {
    await newAgent('codex');
    expect(
      (await createToken(browser('POST', { name: 'codex', expiresInDays: 30 })))
        .status,
    ).toBe(409);
  });

  it('stops a paused agent and frees its claims until it is resumed', async () => {
    const agent = await newAgent('codex');
    await agentPatch(agent.token, {
      id: 'task-00000001',
      action: 'claim',
      leaseMinutes: 30,
    });
    expect(
      (
        await patchAgent(
          browser('PATCH', { agentId: agent.record.agentId, status: 'paused' }),
        )
      ).status,
    ).toBe(200);
    expect(claims()).toEqual([]);
    expect(
      (await agentPatch(agent.token, { id: 'task-00000001', action: 'claim' }))
        .status,
    ).toBe(401);
    await patchAgent(
      browser('PATCH', { agentId: agent.record.agentId, status: 'active' }),
    );
    expect(
      (await agentPatch(agent.token, { id: 'task-00000001', action: 'claim' }))
        .status,
    ).toBe(200);
  });

  it('hands a retired agent’s turns to its sponsor and revokes its tokens', async () => {
    const agent = await newAgent('codex');
    database.sqlite
      .prepare(
        "UPDATE tasks SET turn_kind = 'agent', turn_user_id = 'user-1', turn_token_id = ?, turn_reason = 'developing', turn_since = 1 WHERE id = 'task-00000001'",
      )
      .run(agent.record.agentId);
    expect(
      (
        await patchAgent(
          browser('PATCH', {
            agentId: agent.record.agentId,
            status: 'retired',
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      database.sqlite
        .prepare(
          "SELECT turn_kind, turn_user_id, turn_token_id FROM tasks WHERE id = 'task-00000001'",
        )
        .get(),
    ).toEqual({
      turn_kind: 'member',
      turn_user_id: 'user-1',
      turn_token_id: null,
    });
    expect(
      database.sqlite
        .prepare(
          'SELECT COUNT(*) AS n FROM agent_tokens WHERE revoked_at IS NULL',
        )
        .get(),
    ).toEqual({ n: 0 });
    // A retired agent cannot come back; its name is free again.
    expect(
      (
        await patchAgent(
          browser('PATCH', { agentId: agent.record.agentId, status: 'active' }),
        )
      ).status,
    ).toBe(404);
    await newAgent('codex');
  });
});
