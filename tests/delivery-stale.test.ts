import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as agentNext } from '@/app/api/v1/next/route';
import { PATCH as agentPatch } from '@/app/api/v1/tasks/route';
import { PATCH as webPatch, PUT as webPut } from '@/app/api/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { getTask } from '@/lib/db';
import {
  deliveryVersion,
  describeDeliveryChanges,
} from '@/lib/delivery-changes';
import { autoLinkPullRequest } from '@/lib/github-automation';
import { runTaskSubmissionNotifications } from '@/lib/task-submissions';
import { listTurnQueue } from '@/lib/turns';
import { groupTurnQueue } from '@/miniprogram/utils/turn-queue';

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

describe('delivery changes', () => {
  it('names what changed between two snapshots', () => {
    const submitted = JSON.stringify({
      pullRequests: [
        ['repo', 940, 'a1'],
        ['repo', 950, 'c1'],
      ],
      attachments: ['att-1'],
      evidence: ['tests passed'],
    });
    const current = JSON.stringify({
      pullRequests: [
        ['repo', 940, 'a2'],
        ['repo', 941, 'b1'],
      ],
      attachments: ['att-1', 'att-2'],
      evidence: ['tests passed', 'https://ci.example/run/1'],
      checks: [['check-1', 1, 'ok', null]],
    });
    expect(describeDeliveryChanges(submitted, current)).toEqual([
      '必需 PR #940 有新提交',
      '新增必需 PR #941',
      '移除必需 PR #950',
      '新增 1 个附件',
      '新增证据：https://ci.example/run/1',
      '1 个 Agent/CI 验收项有变化',
    ]);
    // Snapshots that match differ only in a linked Issue's state.
    expect(describeDeliveryChanges(submitted, submitted)).toEqual([
      '关联的 Issue 状态有变化',
    ]);
    expect(describeDeliveryChanges('not json', null)).toEqual([
      '关联的 Issue 状态有变化',
    ]);
  });

  it('gives each submission and snapshot pair a stable version', () => {
    const version = deliveryVersion('first', '{"a":1}');
    expect(version).toBe(deliveryVersion('first', '{"a":1}'));
    expect(version).not.toBe(deliveryVersion('first', '{"a":2}'));
    expect(version).not.toBe(deliveryVersion('second', '{"a":1}'));
    expect(version).toMatch(/^[0-9a-z]{8,40}$/);
  });
});

describe('accepting a changed delivery as it is now', () => {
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
    link(940, 'a1');
  });
  afterEach(() => db.close());

  function link(number: number, head: string, role = 'required') {
    db.sqlite
      .prepare(
        `INSERT INTO github_task_links
        (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha, delivery_role)
        VALUES (?, ?, 'repo', 'pull_request', ?, ?, 'PR', 'merged', 1, ?, ?)`,
      )
      .run(
        id,
        projectId,
        number,
        `https://github.com/team/server/pull/${number}`,
        head,
        role,
      );
  }
  const row = () =>
    db.sqlite
      .prepare(
        'SELECT t.status, t.updated_at, s.status AS submission, s.snapshot FROM tasks t JOIN task_submissions s ON s.task_id = t.id WHERE t.id = ?',
      )
      .get(id) as {
      status: string;
      updated_at: number;
      submission: string;
      snapshot: string;
    };
  async function human(
    body: Record<string, unknown>,
    method: 'PATCH' | 'PUT' = 'PATCH',
  ) {
    const session = await createSessionToken(
      { id: 'reviewer', login: 'bob', name: 'Bob', avatarUrl: null },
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
    const response = await (method === 'PATCH'
      ? webPatch(request)
      : webPut(request));
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  }
  const approve = (extra: Record<string, unknown> = {}) =>
    human({ action: 'approve', updatedAt: row().updated_at, ...extra });

  async function submitThenChange() {
    const submitted = await agentPatch(
      agentRequest(
        token,
        { action: 'submit', id, to: '@bob' },
        `s-${++sequence}`,
      ),
    );
    expect(submitted.status).toBe(200);
    // KANBY-151: the same branch merged into staging after submission.
    link(941, 'b1');
    const submission = (await getTask(projectId, id))?.submission;
    expect(submission).toMatchObject({
      state: 'stale',
      changes: ['新增必需 PR #941'],
    });
    expect(submission).not.toHaveProperty('submittedSnapshot');
    return submission!.currentVersion!;
  }

  it("puts a stale delivery back in its submitter's queues until resubmitted", async () => {
    await submitThenChange();
    const next = async () => {
      const response = await agentNext(
        new Request(`${origin}/api/v1/next`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      return (
        (await response.json()) as {
          data: {
            recommendation: { ref: string; action: string } | null;
            mentions: unknown[];
            resubmits: { ref: string; submission: unknown }[];
          };
        }
      ).data;
    };

    // The acceptor still holds the turn; the submitting agent is told to
    // resubmit, before Kanby's periodic scan has noticed the change.
    let data = await next();
    expect(data.recommendation).toMatchObject({
      ref: 'task-000',
      action: 'resubmit',
    });
    expect(data.resubmits).toEqual([
      expect.objectContaining({
        ref: 'task-000',
        submission: expect.objectContaining({ agentName: 'Codex' }),
      }),
    ]);

    // The scan's stale notice is a mention of the agent; the resubmit entry
    // replaces it rather than listing the card twice.
    await runTaskSubmissionNotifications({ scan: true });
    data = await next();
    expect(data.mentions).toEqual([]);
    expect(data.resubmits).toHaveLength(1);

    // The member sees it with their agent's work; released mini program
    // versions keep the mention, and WeChat /next lists only personal ones.
    const member = await listTurnQueue({ projectId, userId: 'user-1' });
    expect(member.map((item) => item.type)).toEqual(['resubmit']);
    expect(
      groupTurnQueue(member).find((group) => group.id === 'agent')?.items,
    ).toHaveLength(1);
    expect(
      (
        await listTurnQueue({
          projectId,
          userId: 'user-1',
          resubmits: false,
        })
      ).map((item) => item.type),
    ).toEqual(['mention']);
    expect(
      await listTurnQueue({ projectId, userId: 'user-1', humanOnly: true }),
    ).toEqual([]);
    expect(await listTurnQueue({ projectId, userId: 'reviewer' })).toEqual([
      expect.objectContaining({ type: 'turn' }),
    ]);

    const resubmitted = await agentPatch(
      agentRequest(
        token,
        { action: 'submit', id, to: '@bob' },
        `s-${++sequence}`,
      ),
    );
    expect(resubmitted.status).toBe(200);
    data = await next();
    expect(data.resubmits).toEqual([]);
    expect(data.recommendation?.action).not.toBe('resubmit');
  });

  it('shows what changed and accepts exactly the version the reviewer saw', async () => {
    const version = await submitThenChange();

    // Without the version, or with another one, it stays refused.
    expect(await approve()).toMatchObject({
      status: 409,
      body: { code: 'submission_stale' },
    });
    expect(
      await approve({ acceptCurrentVersion: 'zzzzzzzzzzzzzz1' }),
    ).toMatchObject({ status: 409, body: { code: 'submission_stale' } });
    expect((await approve({ acceptCurrentVersion: 'BAD!' })).status).toBe(400);

    const accepted = await approve({ acceptCurrentVersion: version });
    expect(accepted.status).toBe(200);
    expect(row()).toMatchObject({ status: 'shipped', submission: 'accepted' });
    const event = db.sqlite
      .prepare(
        "SELECT summary, body, metadata FROM task_events WHERE task_id = ? AND kind = 'submission.accepted'",
      )
      .get(id) as { summary: string; body: string; metadata: string };
    expect(event.summary).toContain('按当前内容通过了验收');
    expect(event.body).toContain('新增必需 PR #941');
    expect(JSON.parse(event.metadata)).toMatchObject({
      acceptedCurrentVersion: true,
      deliveryChanges: ['新增必需 PR #941'],
    });
  });

  it('refuses when the delivery changes again after the reviewer looked', async () => {
    const version = await submitThenChange();
    const before = row().snapshot;
    link(948, 'c1');
    expect(await approve({ acceptCurrentVersion: version })).toMatchObject({
      status: 409,
      body: { code: 'submission_stale' },
    });
    expect(row()).toMatchObject({
      status: 'building',
      submission: 'pending',
      snapshot: before,
    });
  });

  it('rejects the pinned version if the original snapshot returns just before writing', async () => {
    const version = await submitThenChange();
    const before = row().snapshot;
    const batch = db.batch.bind(db);
    const race = vi.spyOn(db, 'batch').mockImplementationOnce((statements) => {
      db.sqlite
        .prepare(
          'DELETE FROM github_task_links WHERE task_id = ? AND item_number = 941',
        )
        .run(id);
      return batch(statements);
    });

    expect(await approve({ acceptCurrentVersion: version })).toMatchObject({
      status: 409,
      body: { code: 'submission_stale' },
    });
    expect(race).toHaveBeenCalledOnce();
    expect(row()).toMatchObject({
      status: 'building',
      submission: 'pending',
      snapshot: before,
    });
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND kind = 'submission.accepted'",
        )
        .get(id),
    ).toEqual({ n: 0 });
  });

  it('keeps the submitted snapshot when the approval itself fails', async () => {
    const version = await submitThenChange();
    const before = row().snapshot;
    // A stale card revision makes the approval write a no-op.
    const failed = await human({
      action: 'approve',
      updatedAt: row().updated_at - 1,
      acceptCurrentVersion: version,
    });
    expect(failed.status).toBe(409);
    expect(row()).toMatchObject({
      status: 'building',
      submission: 'pending',
      snapshot: before,
    });
    // The reviewer can still accept it afterwards.
    expect((await approve({ acceptCurrentVersion: version })).status).toBe(200);
  });

  it('accepts the current version when completing through the card form', async () => {
    const version = await submitThenChange();
    const card = (await getTask(projectId, id))!;
    const completed = await human(
      {
        title: card.title,
        note: card.note,
        tag: card.tag,
        ownerIds: card.owners.map((owner) => owner.id),
        status: 'shipped',
        updatedAt: row().updated_at,
        acceptCurrentVersion: version,
      },
      'PUT',
    );
    expect(completed.status).toBe(200);
    expect(row()).toMatchObject({ status: 'shipped', submission: 'accepted' });
  });
});

describe('pull requests opened by bots', () => {
  let db: TestD1Database;
  beforeEach(() => {
    db = createMigratedDatabase();
    configureEnvironment(db);
    seedProject(db);
    seedTask(db);
    db.sqlite.exec(`
      UPDATE tasks SET task_number = 151 WHERE id = '${id}';
      INSERT INTO github_installations
        (id, account_id, account_login, account_type, repository_selection, created_at, updated_at)
      VALUES ('77', '88', 'xapi-labs', 'Organization', 'selected', 1, 1);
      INSERT INTO github_project_installations (project_id, installation_id, connected_by, created_at)
      VALUES ('project-1', '77', 'user-1', 1);
      INSERT INTO github_repositories
        (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at)
      VALUES ('1', '77', 'backend', 'xapi-labs/backend', 'https://github.com/xapi-labs/backend', 'dev', 1, 1, 1);
      INSERT INTO github_project_repositories (project_id, repository_id, created_at)
      VALUES ('project-1', '1', 1);
    `);
  });
  afterEach(() => db.close());

  const link = (number: number, authorIsBot: boolean) =>
    autoLinkPullRequest({
      authorIsBot,
      repositoryId: '1',
      number,
      title: 'chore(branches): sync release into dev',
      state: 'open',
      url: `https://github.com/xapi-labs/backend/pull/${number}`,
      branch: 'sync/release-a74847adcbc4',
      body: '',
      commits: ['fix(test): keep fixtures\n\nKanby-Task: KANBY-151'],
      deliveryId: `delivery-${number}`,
      actorLogin: authorIsBot ? 'xapi-release-backsync[bot]' : 'glacier',
      actorAvatarUrl: null,
    });
  const role = (number: number) =>
    (
      db.sqlite
        .prepare(
          'SELECT delivery_role FROM github_task_links WHERE item_number = ?',
        )
        .get(number) as { delivery_role: string }
    ).delivery_role;

  it('links a bot PR carrying a copied trailer for reference only', async () => {
    expect(await link(948, true)).toBe(1);
    expect(role(948)).toBe('reference');
    expect(
      db.sqlite
        .prepare(
          "SELECT summary FROM task_events WHERE kind = 'github.pull_request.auto_linked'",
        )
        .get(),
    ).toEqual({
      summary: 'xapi-release-backsync[bot] 创建的 PR 已自动关联为参考',
    });
    // A person's PR with the same trailer still delivers the card.
    expect(await link(949, false)).toBe(1);
    expect(role(949)).toBe('required');
  });
});
