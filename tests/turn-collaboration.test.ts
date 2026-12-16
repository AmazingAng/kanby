import { PATCH as webTaskPATCH } from '@/app/api/tasks/route';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DELETE as channelsDELETE,
  GET as channelsGET,
  POST as channelsPOST,
} from '@/app/api/notification-channels/route';
import { POST as commentPOST } from '@/app/api/task-events/route';
import { POST as turnPOST } from '@/app/api/task-turn/route';
import { GET as turnsGET } from '@/app/api/turns/route';
import type { nextRecommendations } from '@/lib/next-recommendations';
import { GET as nextGET } from '@/app/api/v1/next/route';
import { GET as tasksGET, PATCH } from '@/app/api/v1/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { wechatProvider } from '@/lib/integrations/notifications/personal';
import { runTaskSubmissionNotifications } from '@/lib/task-submissions';
import {
  maskWebhookUrl,
  validateWebhookUrl,
  webhookPayload,
} from '@/lib/notifications';
import {
  activityVisibility,
  parseMentions,
  parseTargetSpec,
} from '@/lib/turns';

import { createMigratedDatabase, TestD1Database } from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

const aliceTokenId = '11111111-1111-4111-8111-111111111111';
const bobTokenId = '22222222-2222-4222-8222-222222222222';
const tokenSecret = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN';
const feishuUrl =
  'https://open.feishu.cn/open-apis/bot/v2/hook/test-feishu-hook-0001';
const wecomUrl =
  'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-wecom-key-0002';

let database: TestD1Database;
let aliceToken: string;
let bobToken: string;
let fetchMock: ReturnType<typeof vi.fn>;

function seedBob(db: TestD1Database) {
  const now = 1_700_000_000_000;
  db.sqlite
    .prepare(
      'INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('user-2', 'bob', 'Bob', null, now, now);
  db.sqlite
    .prepare(
      'INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
    )
    .run('project-1', 'user-2', 'member', now);
  const token = `kby_${bobTokenId}_${tokenSecret}`;
  db.sqlite
    .prepare(
      `INSERT INTO agent_tokens
      (id, project_id, user_id, name, token_hash, token_prefix, scopes, expires_at, last_used_at, revoked_at, created_at)
     VALUES (?, 'project-1', 'user-2', 'claude', ?, ?, 'task:read,task:write', NULL, NULL, NULL, ?)`,
    )
    .run(
      bobTokenId,
      createHash('sha256').update(token).digest('hex'),
      token.slice(0, 13),
      now,
    );
  return token;
}

function seedChannel(
  db: TestD1Database,
  id: string,
  userId: string | null,
  kind: 'feishu' | 'wecom',
  url: string,
  channelSecret: string | null = null,
) {
  db.sqlite
    .prepare(
      `INSERT INTO notification_channels (id, project_id, user_id, kind, webhook_url, secret, enabled, created_by, created_at, updated_at)
       VALUES (?, 'project-1', ?, ?, ?, ?, 1, 'user-1', 1, 1)`,
    )
    .run(id, userId, kind, url, channelSecret);
}

async function session(user: 'alice' | 'bob') {
  return createSessionToken(
    user === 'alice'
      ? { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null }
      : { id: 'user-2', login: 'bob', name: 'Bob', avatarUrl: null },
    sessionSecret,
  );
}

async function webRequest(
  user: 'alice' | 'bob',
  path: string,
  method: string,
  body?: unknown,
) {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      Cookie: `${SESSION_COOKIE}=${await session(user)}`,
      Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function agentGet(token: string, path: string) {
  return new Request(`${origin}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

let keyCounter = 0;
function patch(token: string, body: Record<string, unknown>) {
  keyCounter += 1;
  return PATCH(agentRequest(token, body, `turn-test-key-${keyCounter}`));
}

function sentBodies() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse((init as RequestInit).body as string) as Record<
      string,
      unknown
    >,
  }));
}

beforeEach(() => {
  database = createMigratedDatabase();
  configureEnvironment(database);
  seedProject(database);
  aliceToken = seedAgentToken(database, aliceTokenId, tokenSecret, 'codex');
  bobToken = seedBob(database);
  seedTask(database, { id: 'task-00000001', title: 'Ship turns' });
  fetchMock = vi.fn(async () => Response.json({ code: 0, errcode: 0 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  database.close();
});

describe('turn parsing helpers', () => {
  it('parses handoff targets and mentions', () => {
    expect(parseTargetSpec('@alice')).toEqual({ login: 'alice', agent: null });
    expect(parseTargetSpec('bob/agent')).toEqual({
      login: 'bob',
      agent: 'agent',
    });
    expect(parseTargetSpec('@bad login')).toBeNull();
    expect(
      parseMentions(
        '请 @alice 看一下，@bob/claude 复核，邮件 a@b.com 不算，@alice 重复',
      ),
    ).toEqual([
      { login: 'alice', agent: null },
      { login: 'bob', agent: 'claude' },
    ]);
    expect(activityVisibility('comment.created')).toBe('conversation');
    expect(activityVisibility('agent.heartbeat')).toBe('record');
    expect(activityVisibility('github.ci.success')).toBe('record');
    expect(activityVisibility('submission.changes_requested')).toBe(
      'conversation',
    );
  });

  it('accepts only official bot webhooks and never reveals them', () => {
    expect(validateWebhookUrl('feishu', feishuUrl)).toBe(feishuUrl);
    expect(validateWebhookUrl('wecom', wecomUrl)).toBe(wecomUrl);
    expect(
      validateWebhookUrl(
        'feishu',
        'http://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh',
      ),
    ).toBeNull();
    expect(
      validateWebhookUrl(
        'feishu',
        'https://evil.test/open-apis/bot/v2/hook/abcdefgh',
      ),
    ).toBeNull();
    expect(
      validateWebhookUrl(
        'wecom',
        'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcdefgh&x=1',
      ),
    ).toBeNull();
    expect(validateWebhookUrl('wecom', feishuUrl)).toBeNull();
    expect(maskWebhookUrl(feishuUrl)).toBe('open.feishu.cn …0001');
    expect(maskWebhookUrl(wecomUrl)).toBe('qyapi.weixin.qq.com …0002');
  });

  it('signs Feishu payloads when a secret is configured', async () => {
    const payload = await webhookPayload(
      'feishu',
      'hi',
      'sec',
      1_700_000_000_000,
    );
    expect(payload).toMatchObject({
      msg_type: 'text',
      content: { text: 'hi' },
      timestamp: '1700000000',
    });
    expect(typeof (payload as { sign?: unknown }).sign).toBe('string');
    expect(await webhookPayload('wecom', 'hi', null)).toEqual({
      msgtype: 'text',
      text: { content: 'hi' },
    });
  });
});

describe('turn backfill migration', () => {
  it('gives building cards to their first owner and detects pending acceptance', () => {
    const db = new TestD1Database();
    const files = readdirSync('drizzle')
      .filter((file: string) => /^\d{4}_.+\.sql$/.test(file))
      .sort();
    const turnIndex = files.indexOf('0017_turn_collaboration.sql');
    expect(turnIndex).toBeGreaterThan(0);
    // Apply everything except 0017, seed legacy data, then apply 0017.
    const apply = (file: string) => {
      for (const statement of readFileSync(`drizzle/${file}`, 'utf8')
        .split('--> statement-breakpoint')
        .map((value) => value.trim())
        .filter(Boolean))
        db.exec(statement);
    };
    for (const file of files.slice(0, turnIndex)) apply(file);
    seedProject(db);
    const insert = db.sqlite.prepare(
      `INSERT INTO tasks (id, project_id, title, note, tag, owner_id, owner_login, owner_name, status, position, created_at, updated_at, created_by)
       VALUES (?, 'project-1', ?, '', '产品', 'user-1', 'alice', 'Alice', ?, 0, 1, ?, 'user-1')`,
    );
    insert.run('waiting', 'Waiting', 'building', 10);
    insert.run('active', 'Active', 'building', 20);
    insert.run('idea', 'Idea', 'ideas', 30);
    db.sqlite
      .prepare(
        `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_name, summary, body, created_at)
         VALUES ('e1', 'project-1', 'waiting', 'agent', 'agent.progress', 'codex', 's', '全部通过，待用户验收', 15)`,
      )
      .run();
    apply(files[turnIndex]!);
    const rows = db.sqlite
      .prepare(
        'SELECT id, turn_kind, turn_user_id, turn_reason, turn_since FROM tasks ORDER BY id',
      )
      .all();
    expect(rows).toEqual([
      {
        id: 'active',
        turn_kind: 'member',
        turn_user_id: 'user-1',
        turn_reason: 'developing',
        turn_since: 20,
      },
      {
        id: 'idea',
        turn_kind: null,
        turn_user_id: null,
        turn_reason: null,
        turn_since: null,
      },
      {
        id: 'waiting',
        turn_kind: 'member',
        turn_user_id: 'user-1',
        turn_reason: 'awaiting_acceptance',
        turn_since: 15,
      },
    ]);
    db.close();
  });
});

describe('handoff', () => {
  it('lets an agent hand a card to its owner for acceptance and notifies', async () => {
    seedChannel(
      database,
      'project-bot',
      null,
      'feishu',
      feishuUrl,
      'sign-secret',
    );
    seedChannel(database, 'alice-bot', 'user-1', 'wecom', wecomUrl);
    seedChannel(database, 'bob-bot', 'user-2', 'wecom', wecomUrl);
    expect(
      (await patch(aliceToken, { id: 'KANBY-1', action: 'claim' })).status,
    ).toBe(404);
    expect(
      (await patch(aliceToken, { id: 'task-00000001', action: 'claim' }))
        .status,
    ).toBe(200);

    const response = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: 'owner',
      reason: 'awaiting_acceptance',
      evidence: ['Verified web flow'],
      note: '看登录和退出两条路径',
    });
    const payload = (await response.json()) as {
      data: {
        turn: { label: string; reason: string; note: string };
        released: boolean;
      };
    };
    expect(response.status).toBe(200);
    expect(payload.data.turn).toMatchObject({
      label: 'Alice',
      reason: 'awaiting_acceptance',
      note: '看登录和退出两条路径',
    });
    expect(payload.data.released).toBe(true);
    expect(
      database.sqlite
        .prepare('SELECT COUNT(*) AS n FROM task_agent_claims')
        .get(),
    ).toEqual({ n: 0 });
    const event = database.sqlite
      .prepare(
        "SELECT summary, body FROM task_events WHERE kind = 'submission.submitted'",
      )
      .get() as { summary: string; body: string };
    expect(event.summary).toBe('Alice 的 codex 提交给 Alice 验收');

    const sent = sentBodies();
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').all(),
      JSON.stringify(vi.mocked(console.error).mock.calls),
    ).toEqual([]);
    expect(sent.map((item) => item.url).sort()).toEqual(
      [feishuUrl, wecomUrl].sort(),
    );
    const feishu = sent.find((item) => item.url === feishuUrl)!.body;
    expect(feishu.sign).toBeTypeOf('string');
    expect(String((feishu.content as { text: string }).text)).toContain(
      '/project-one/board?task=task-000',
    );
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM notification_deliveries WHERE status = 'sent'",
        )
        .get(),
    ).toEqual({ n: 2 });

    const list = await tasksGET(agentGet(bobToken, '/api/v1/tasks'));
    const tasks = (await list.json()) as {
      data: Array<{ turn: { user: { login: string } } }>;
    };
    expect(tasks.data[0]!.turn.user.login).toBe('alice');
  });

  it('names who @mentioned the recipient in WeChat and webhook notifications', async () => {
    vi.spyOn(wechatProvider, 'activeUsers').mockImplementation(
      async (ids) => new Set(ids.filter((id) => id === 'user-1')),
    );
    const wechat = vi.spyOn(wechatProvider, 'send').mockResolvedValue(null);
    expect(
      (
        await PATCH(
          agentRequest(
            bobToken,
            {
              id: 'task-00000001',
              action: 'comment',
              body: '@alice 帮忙看一下登录页',
            },
            'mention-source-key',
          ),
        )
      ).status,
    ).toBe(200);
    const text = wechat.mock.calls[0]?.[1] ?? '';
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^\[Kanby\] Bob 的 claude 在 \S+ 提到了 Alice$/u);
    expect(lines).toContain('【来自】 Bob 的 claude（@bob）');
    expect(text).toContain('【摘要】 @alice 帮忙看一下登录页');
  });

  it('privately confirms a cross-member handoff once and retries the sender independently', async () => {
    vi.spyOn(wechatProvider, 'activeUsers').mockImplementation(
      async (ids) => new Set(ids),
    );
    let failReceipt = true;
    const wechat = vi
      .spyOn(wechatProvider, 'send')
      .mockImplementation(async (user) =>
        user === 'user-1' && failReceipt ? 'network unavailable' : null,
      );
    seedChannel(database, 'group', null, 'feishu', feishuUrl);
    const transfer = () =>
      PATCH(
        agentRequest(
          aliceToken,
          {
            id: 'task-00000001',
            action: 'handoff',
            to: '@bob',
            reason: 'awaiting_review',
          },
          'receipt-replay-key',
        ),
      );
    expect((await transfer()).status).toBe(200);
    expect((await transfer()).status).toBe(200);
    expect(wechat.mock.calls.map(([user]) => user)).toEqual([
      'user-2',
      'user-1',
    ]);
    expect(wechat.mock.calls[1]?.[1]).toContain('交接回执 · 已交给 Bob');
    expect(wechat.mock.calls[1]?.[1]).toContain('个人渠道已接受通知');
    expect(wechat.mock.calls[1]?.[1]).toContain('/project-one/board?task=');
    failReceipt = false;
    database.sqlite.exec('UPDATE task_event_outbox SET next_attempt_at=0');
    await Promise.all([
      runTaskSubmissionNotifications(),
      runTaskSubmissionNotifications(),
    ]);
    expect(wechat.mock.calls.map(([user]) => user)).toEqual([
      'user-2',
      'user-1',
      'user-1',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sentBodies())).not.toContain('交接回执');
    expect(
      database.sqlite
        .prepare(
          "SELECT count(*) AS n FROM task_events WHERE kind='handoff.receipt'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it('distinguishes group-only delivery from a personal acknowledgement', async () => {
    seedChannel(database, 'group', null, 'feishu', feishuUrl);
    seedChannel(database, 'sender', 'user-1', 'wecom', wecomUrl);
    expect(
      (
        await patch(aliceToken, {
          id: 'task-00000001',
          action: 'handoff',
          to: '@bob',
        })
      ).status,
    ).toBe(200);
    const deliveries = sentBodies();
    expect(deliveries.map((d) => d.url)).toEqual([feishuUrl, wecomUrl]);
    expect(JSON.stringify(deliveries[1].body)).toContain(
      '未确认个人通知发送。项目群通知已发送',
    );
  });

  it('reports a failed personal notification only when retries end', async () => {
    vi.spyOn(wechatProvider, 'activeUsers').mockImplementation(
      async (ids) => new Set(ids),
    );
    const wechat = vi
      .spyOn(wechatProvider, 'send')
      .mockImplementation(async (id) =>
        id === 'user-2' ? 'send failed' : null,
      );
    expect(
      (
        await patch(aliceToken, {
          id: 'task-00000001',
          action: 'handoff',
          to: '@bob',
        })
      ).status,
    ).toBe(200);
    expect(wechat.mock.calls.map(([id]) => id)).toEqual(['user-2']);
    database.sqlite.exec(
      'UPDATE task_event_outbox SET attempts=7, next_attempt_at=0',
    );
    await runTaskSubmissionNotifications();
    expect(wechat.mock.calls.map(([id]) => id)).toEqual([
      'user-2',
      'user-2',
      'user-1',
    ]);
    expect(wechat.mock.calls[2]?.[1]).toContain('个人通知发送失败');
  });

  it('does not retry a private receipt after its sender leaves the project', async () => {
    vi.spyOn(wechatProvider, 'activeUsers').mockImplementation(
      async (ids) => new Set(ids),
    );
    const wechat = vi
      .spyOn(wechatProvider, 'send')
      .mockImplementation(async (id) => (id === 'user-2' ? 'offline' : null));
    expect(
      (
        await patch(bobToken, {
          id: 'task-00000001',
          action: 'handoff',
          to: '@alice',
        })
      ).status,
    ).toBe(200);
    expect(wechat.mock.calls.map(([id]) => id)).toEqual(['user-1', 'user-2']);
    database.sqlite.exec(
      "DELETE FROM project_members WHERE user_id='user-2'; UPDATE task_event_outbox SET next_attempt_at=0",
    );
    await runTaskSubmissionNotifications();
    expect(wechat).toHaveBeenCalledTimes(2);
    expect(
      database.sqlite
        .prepare('SELECT count(*) AS n FROM task_event_outbox')
        .get(),
    ).toEqual({ n: 0 });
  });

  it('retries a failed channel without resending to a successful channel', async () => {
    seedChannel(database, 'alice-bot', 'user-1', 'wecom', wecomUrl);
    seedChannel(database, 'project-bot', null, 'feishu', feishuUrl);
    fetchMock.mockImplementation(async (url: string) =>
      url === wecomUrl
        ? new Response(null, { status: 503 })
        : Response.json({ code: 0 }),
    );
    const response = await patch(bobToken, {
      id: 'task-00000001',
      action: 'comment',
      body: '@alice Review notes',
    });
    expect(response.status).toBe(200);
    const [{ event_id }] = database.sqlite
      .prepare('SELECT event_id, attempts FROM task_event_outbox')
      .all() as { event_id: string }[];
    expect(
      database.sqlite
        .prepare(
          'SELECT kind, correlation_id, event_version FROM task_events WHERE id=?',
        )
        .get(event_id),
    ).toEqual({
      kind: 'comment.created',
      correlation_id: event_id,
      event_version: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    database.sqlite
      .prepare('UPDATE task_event_outbox SET next_attempt_at=0')
      .run();
    fetchMock
      .mockClear()
      .mockImplementation(async () => Response.json({ errcode: 0 }));
    await Promise.all([
      runTaskSubmissionNotifications(),
      runTaskSubmissionNotifications(),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(wecomUrl);
    expect(
      database.sqlite.prepare('SELECT event_id FROM task_event_outbox').all(),
    ).toEqual([]);
  });

  it('retries personal WeChat if a project webhook succeeded', async () => {
    const active = vi
      .spyOn(wechatProvider, 'activeUsers')
      .mockResolvedValue(new Set(['user-1']));
    const wechat = vi
      .spyOn(wechatProvider, 'send')
      .mockResolvedValueOnce('temporary failure')
      .mockResolvedValueOnce(null);
    seedChannel(database, 'project-bot', null, 'feishu', feishuUrl);
    expect(
      (
        await patch(bobToken, {
          id: 'task-00000001',
          action: 'comment',
          body: '@alice Review notes',
        })
      ).status,
    ).toBe(200);
    expect(active).toHaveBeenCalledWith(['user-1']);
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').get(),
    ).toEqual({ attempts: 1 });
    database.sqlite.exec('UPDATE task_event_outbox SET next_attempt_at=0');
    await runTaskSubmissionNotifications();
    expect(wechat).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').all(),
    ).toEqual([]);
  });

  it('discards a retry after the turn is handed to someone else', async () => {
    seedChannel(database, 'alice-bot', 'user-1', 'wecom', wecomUrl);
    fetchMock.mockRejectedValue(new TypeError('network down'));
    expect(
      (
        await patch(bobToken, {
          id: 'task-00000001',
          action: 'handoff',
          to: '@alice',
          reason: 'awaiting_review',
        })
      ).status,
    ).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      (
        await patch(bobToken, {
          id: 'task-00000001',
          action: 'handoff',
          to: '@bob',
          reason: 'developing',
        })
      ).status,
    ).toBe(200);
    database.sqlite.exec('UPDATE task_event_outbox SET next_attempt_at=0');
    fetchMock.mockClear();
    await runTaskSubmissionNotifications();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').all(),
    ).toEqual([]);
  });

  it('stops deliveries after the attempt limit or the maximum age', async () => {
    seedChannel(database, 'alice-bot', 'user-1', 'wecom', wecomUrl);
    fetchMock.mockRejectedValue(new TypeError('network down'));
    const mention = (body: string) =>
      patch(bobToken, { id: 'task-00000001', action: 'comment', body });
    expect((await mention('@alice Bounded attempts')).status).toBe(200);
    database.sqlite.exec(
      'UPDATE task_event_outbox SET next_attempt_at=0, attempts=7',
    );
    fetchMock.mockClear();
    await runTaskSubmissionNotifications();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').all(),
    ).toEqual([]);

    expect((await mention('@alice Expired notification')).status).toBe(200);
    database.sqlite
      .exec(`UPDATE task_events SET created_at=1 WHERE id IN (SELECT event_id FROM task_event_outbox);
      INSERT INTO task_submission_outbox (event_id, task_id, payload, next_attempt_at)
      SELECT event_id, task_id, payload, 0 FROM task_event_outbox;
      UPDATE task_event_outbox SET next_attempt_at=0;`);
    fetchMock.mockClear();
    await runTaskSubmissionNotifications();
    expect(fetchMock).not.toHaveBeenCalled();
    for (const table of ['task_event_outbox', 'task_submission_outbox'])
      expect(
        database.sqlite.prepare(`SELECT attempts FROM ${table}`).all(),
      ).toEqual([]);
  });

  it('rolls back the turn and event if its outbox insert fails', async () => {
    database.sqlite
      .exec(`CREATE TRIGGER forced_outbox_failure BEFORE INSERT ON task_event_outbox
      BEGIN SELECT RAISE(ABORT, 'test outbox rollback'); END;`);
    await expect(
      patch(bobToken, {
        id: 'task-00000001',
        action: 'handoff',
        to: '@alice',
        reason: 'awaiting_review',
      }),
    ).rejects.toThrow('test outbox rollback');
    expect(
      database.sqlite.prepare('SELECT turn_user_id FROM tasks').get(),
    ).toEqual({ turn_user_id: null });
    expect(database.sqlite.prepare('SELECT id FROM task_events').all()).toEqual(
      [],
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('discards delayed delivery to a removed member even with a project channel', async () => {
    seedChannel(database, 'project-bot', null, 'feishu', feishuUrl);
    fetchMock.mockRejectedValue(new TypeError('network down'));
    expect(
      (
        await patch(bobToken, {
          id: 'task-00000001',
          action: 'comment',
          body: '@alice Old notes',
        })
      ).status,
    ).toBe(200);
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').get(),
    ).toEqual({ attempts: 1 });
    database.sqlite
      .prepare("DELETE FROM project_members WHERE user_id='user-1'")
      .run();
    database.sqlite
      .prepare('UPDATE task_event_outbox SET next_attempt_at=0')
      .run();
    fetchMock.mockClear();
    await runTaskSubmissionNotifications();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').all(),
    ).toEqual([]);
  });

  it('drains an already queued notification from before the outbox upgrade', async () => {
    seedChannel(database, 'alice-bot', 'user-1', 'wecom', wecomUrl);
    fetchMock.mockRejectedValue(new TypeError('network down'));
    expect(
      (
        await patch(bobToken, {
          id: 'task-00000001',
          action: 'submit',
          to: '@alice',
          evidence: ['Verified handoff'],
        })
      ).status,
    ).toBe(200);
    database.sqlite
      .exec(`INSERT INTO task_submission_outbox (event_id, task_id, payload, next_attempt_at)
      SELECT event_id, task_id, payload, 0 FROM task_event_outbox;
      DELETE FROM task_event_outbox;`);
    fetchMock
      .mockClear()
      .mockImplementation(async () => Response.json({ errcode: 0 }));
    await runTaskSubmissionNotifications();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      database.sqlite
        .prepare('SELECT event_id FROM task_submission_outbox')
        .all(),
    ).toEqual([]);
  });

  it('records a failed return notification without blocking the committed decision', async () => {
    fetchMock.mockRejectedValue(new TypeError('network down'));
    seedChannel(database, 'bob-bot', 'user-2', 'wecom', wecomUrl);
    expect(
      (
        await patch(bobToken, {
          id: 'task-00000001',
          action: 'submit',
          to: '@alice',
          evidence: ['Verified web flow'],
        })
      ).status,
    ).toBe(200);
    const row = database.sqlite
      .prepare('SELECT updated_at FROM tasks')
      .get() as { updated_at: number };
    const rejected = await webTaskPATCH(
      await webRequest('alice', '/api/tasks', 'PATCH', {
        projectId: 'project-1',
        id: 'task-00000001',
        action: 'request_changes',
        updatedAt: row.updated_at,
        reason: '退出后仍能看到旧数据',
      }),
    );
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toMatchObject({
      task: { turn: { kind: 'agent', label: 'Bob 的 claude' } },
    });
    expect(
      database.sqlite
        .prepare(
          "SELECT summary FROM task_events WHERE kind = 'submission.changes_requested'",
        )
        .get(),
    ).toEqual({ summary: 'Alice 退回了交付' });
    expect(
      database.sqlite
        .prepare(
          'SELECT event_kind, status, error FROM notification_deliveries ORDER BY event_kind',
        )
        .all(),
    ).toEqual([
      { event_kind: 'handoff.receipt', status: 'failed', error: 'TypeError' },
      { event_kind: 'turn.rejected', status: 'failed', error: 'TypeError' },
    ]);
    expect(
      database.sqlite.prepare('SELECT attempts FROM task_event_outbox').get(),
    ).toEqual({ attempts: 1 });
  });

  it('keeps long handoff and submission notes in full', async () => {
    const longNote = '验'.repeat(1996);
    expect(longNote.length).toBeGreaterThan(500);
    const handoff = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: '@bob',
      reason: 'awaiting_review',
      note: longNote,
    });
    expect(handoff.status).toBe(200);
    expect(
      database.sqlite.prepare('SELECT turn_note FROM tasks').get(),
    ).toEqual({ turn_note: longNote });

    const submitted = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'submit',
      to: 'owner',
      evidence: ['Verified web flow'],
      note: `${longNote}（提交）`,
    });
    expect(submitted.status).toBe(200);
    expect(
      database.sqlite.prepare('SELECT turn_note FROM tasks').get(),
    ).toEqual({ turn_note: `${longNote}（提交）` });
  });

  it('rejects overlong notes in web handoff, agent handoff and agent submission before writing', async () => {
    const tooLong = '验'.repeat(2001);
    const web = await turnPOST(
      await webRequest('alice', '/api/task-turn', 'POST', {
        projectId: 'project-1',
        taskId: 'task-00000001',
        to: { kind: 'member', userId: 'user-2' },
        reason: 'awaiting_review',
        note: tooLong,
      }),
    );
    const handoff = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: '@bob',
      reason: 'awaiting_review',
      note: tooLong,
    });
    const submitted = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'submit',
      to: 'owner',
      evidence: ['Verified web flow'],
      note: tooLong,
    });
    expect([web.status, handoff.status, submitted.status]).toEqual([
      400, 400, 400,
    ]);
    expect(
      database.sqlite.prepare('SELECT turn_note FROM tasks').get(),
    ).toEqual({ turn_note: null });
  });

  it('assigns a first turn from the web and leaves the card untouched after an invalid recipient', async () => {
    seedChannel(database, 'bob-bot', 'user-2', 'wecom', wecomUrl);
    const handoff = async (userId: string) =>
      turnPOST(
        await webRequest('alice', '/api/task-turn', 'POST', {
          projectId: 'project-1',
          taskId: 'task-00000001',
          to: { kind: 'member', userId },
          reason: 'developing',
          note: 'Please review',
        }),
      );

    const invalid = await handoff('missing-member');
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      error: 'Target is not a project member or agent',
    });
    expect(
      database.sqlite.prepare('SELECT turn_user_id FROM tasks').get(),
    ).toEqual({ turn_user_id: null });
    expect(fetchMock).not.toHaveBeenCalled();

    const saved = await handoff('user-2');
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      turn: {
        kind: 'member',
        user: { id: 'user-2' },
        reason: 'developing',
        note: 'Please review',
      },
    });
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE kind = 'turn.changed'",
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('validates targets and reasons, and can clear a turn', async () => {
    const bad = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: '@nobody',
      reason: 'developing',
    });
    expect(bad.status).toBe(400);
    const badReason = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: '@bob',
      reason: 'sleeping',
    });
    expect(badReason.status).toBe(400);
    await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: '@bob/agent',
      reason: 'awaiting_review',
    });
    expect(
      database.sqlite
        .prepare('SELECT turn_kind, turn_user_id, turn_token_id FROM tasks')
        .get(),
    ).toEqual({
      turn_kind: 'agent',
      turn_user_id: 'user-2',
      turn_token_id: null,
    });
    const cleared = await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: 'none',
    });
    expect(cleared.status).toBe(400);
    expect(
      database.sqlite
        .prepare('SELECT turn_kind, turn_user_id FROM tasks')
        .get(),
    ).toEqual({ turn_kind: 'agent', turn_user_id: 'user-2' });
    const forbidden = await turnPOST(
      new Request(`${origin}/api/task-turn`, {
        method: 'POST',
        headers: {
          Cookie: `${SESSION_COOKIE}=${await session('alice')}`,
          Origin: 'https://evil.test',
          'Content-Type': 'application/json',
        },
        body: '{}',
      }),
    );
    expect(forbidden.status).toBe(403);
  });
});

describe('comments, mentions and unread content', () => {
  it('lets a non-claiming agent comment and @mention, and queues the mention', async () => {
    seedChannel(database, 'bob-bot', 'user-2', 'feishu', feishuUrl);
    await patch(aliceToken, { id: 'task-00000001', action: 'claim' });
    const comment = await patch(bobToken, {
      id: 'task-00000001',
      action: 'comment',
      body: '@alice 第三步的迁移需要你拍板，@bob 我自己记一下',
    });
    expect(comment.status).toBe(200);
    const mention = database.sqlite
      .prepare(
        'SELECT target_user_id, target_kind, resolved_at FROM task_mentions',
      )
      .all();
    // A member's own agent mentioning that member is still a request to them.
    expect(mention).toEqual([
      { target_user_id: 'user-1', target_kind: 'member', resolved_at: null },
      { target_user_id: 'user-2', target_kind: 'member', resolved_at: null },
    ]);
    const queue = await turnsGET(
      await webRequest('alice', '/api/turns?projectId=project-1', 'GET'),
    );
    const items = (
      (await queue.json()) as {
        items: Array<{ type: string; mention: { by: string } }>;
      }
    ).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'mention',
      mention: { by: 'Bob 的 claude' },
    });

    const reply = await commentPOST(
      await webRequest('alice', '/api/task-events', 'POST', {
        projectId: 'project-1',
        taskId: 'task-00000001',
        body: '用方案 B',
      }),
    );
    expect(reply.status).toBe(201);
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_mentions WHERE target_user_id = 'user-1' AND resolved_at IS NULL",
        )
        .get(),
    ).toEqual({ n: 0 });
  });

  it('lets a member @mention their own agent and queues it for that agent', async () => {
    const comment = await commentPOST(
      await webRequest('alice', '/api/task-events', 'POST', {
        projectId: 'project-1',
        taskId: 'task-00000001',
        body: '@alice/codex 修一下失败的测试，@alice 自己备忘',
      }),
    );
    expect(comment.status).toBe(201);
    expect(
      database.sqlite
        .prepare(
          'SELECT target_user_id, target_kind, target_token_id FROM task_mentions',
        )
        .all(),
    ).toEqual([
      {
        target_user_id: 'user-1',
        target_kind: 'agent',
        target_token_id: aliceTokenId,
      },
    ]);
    const next = await nextGET(agentGet(aliceToken, '/api/v1/next'));
    const data = (
      (await next.json()) as { data: { mentions: Array<{ taskId: string }> } }
    ).data;
    expect(data.mentions).toHaveLength(1);
  });

  it('clears claims, open mentions and the turn once a card ships or is archived', async () => {
    seedTask(database, { id: 'task-00000002', title: 'Archive me' });
    for (const taskId of ['task-00000001', 'task-00000002']) {
      await patch(aliceToken, { id: taskId, action: 'claim' });
      await patch(bobToken, {
        id: taskId,
        action: 'handoff',
        to: '@alice',
        reason: 'awaiting_decision',
      });
      await patch(bobToken, {
        id: taskId,
        action: 'comment',
        body: '@alice 需要你确认',
      });
    }
    expect(
      database.sqlite
        .prepare(
          `SELECT (SELECT COUNT(*) FROM task_agent_claims) AS claims,
            (SELECT COUNT(*) FROM task_mentions WHERE resolved_at IS NULL) AS mentions,
            (SELECT COUNT(*) FROM tasks WHERE turn_kind IS NOT NULL) AS turns`,
        )
        .get(),
    ).toEqual({ claims: 2, mentions: 2, turns: 2 });
    database.sqlite
      .prepare(
        "UPDATE tasks SET status = 'shipped', updated_at = updated_at + 1 WHERE id = 'task-00000001'",
      )
      .run();
    database.sqlite
      .prepare(
        "UPDATE tasks SET archived_at = 5, updated_at = updated_at + 1 WHERE id = 'task-00000002'",
      )
      .run();
    expect(
      database.sqlite
        .prepare('SELECT COUNT(*) AS n FROM task_agent_claims')
        .get(),
    ).toEqual({ n: 0 });
    expect(
      database.sqlite
        .prepare(
          'SELECT COUNT(*) AS n FROM task_mentions WHERE resolved_at IS NULL',
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(
      database.sqlite
        .prepare('SELECT COUNT(*) AS n FROM tasks WHERE turn_kind IS NOT NULL')
        .get(),
    ).toEqual({ n: 0 });
  });

  it('rejects a misspelled agent name instead of widening to every agent', async () => {
    const handoff = await patch(bobToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: '@alice/codx',
      reason: 'developing',
    });
    expect(handoff.status).toBe(400);
    await patch(bobToken, {
      id: 'task-00000001',
      action: 'comment',
      body: '@alice/codx 看一下',
    });
    expect(
      database.sqlite.prepare('SELECT COUNT(*) AS n FROM task_mentions').get(),
    ).toEqual({ n: 0 });
  });

  it('keeps member and agent mentions separate when either replies', async () => {
    const openMentions = () =>
      database.sqlite
        .prepare(
          'SELECT target_kind FROM task_mentions WHERE target_user_id = ? AND resolved_at IS NULL ORDER BY target_kind',
        )
        .all('user-1');
    await commentPOST(
      await webRequest('bob', '/api/task-events', 'POST', {
        projectId: 'project-1',
        taskId: 'task-00000001',
        body: '@alice 导出格式怎么定？@alice/codex 先修迁移',
      }),
    );
    expect(openMentions()).toEqual([
      { target_kind: 'agent' },
      { target_kind: 'member' },
    ]);

    // The agent's routine comment answers only the request to the agent.
    await patch(aliceToken, {
      id: 'task-00000001',
      action: 'comment',
      body: '迁移已修复',
    });
    expect(openMentions()).toEqual([{ target_kind: 'member' }]);

    await commentPOST(
      await webRequest('bob', '/api/task-events', 'POST', {
        projectId: 'project-1',
        taskId: 'task-00000001',
        body: '@alice/codex 再补个测试',
      }),
    );
    // Alice's own reply answers only the request to her.
    await commentPOST(
      await webRequest('alice', '/api/task-events', 'POST', {
        projectId: 'project-1',
        taskId: 'task-00000001',
        body: '用 CSV',
      }),
    );
    expect(openMentions()).toEqual([{ target_kind: 'agent' }]);
  });

  it('returns comments written since the agent last read the card', async () => {
    await commentPOST(
      await webRequest('alice', '/api/task-events', 'POST', {
        projectId: 'project-1',
        taskId: 'task-00000001',
        body: '先别动 schema',
      }),
    );
    const peek = await tasksGET(
      agentGet(bobToken, '/api/v1/tasks?id=task-00000001&markRead=0'),
    );
    const peeked = (await peek.json()) as {
      data: { unread: Array<{ body: string }> };
    };
    expect(peeked.data.unread.map((event) => event.body)).toEqual([
      '先别动 schema',
    ]);

    const first = await tasksGET(
      agentGet(bobToken, '/api/v1/tasks?id=task-00000001'),
    );
    const firstData = (await first.json()) as {
      data: { unread: unknown[]; thread: Array<{ kind: string }> };
    };
    expect(firstData.data.unread).toHaveLength(1);
    expect(firstData.data.thread.map((event) => event.kind)).toContain(
      'comment.created',
    );

    await patch(bobToken, {
      id: 'task-00000001',
      action: 'progress',
      message: '我的进度',
    });
    const second = await tasksGET(
      agentGet(bobToken, '/api/v1/tasks?id=task-00000001'),
    );
    const secondData = (await second.json()) as {
      data: { unread: unknown[]; lastReadAt: number };
    };
    expect(secondData.data.unread).toEqual([]);
    expect(secondData.data.lastReadAt).toBeTypeOf('number');
  });

  it('kanby next lists the agent and owner turns with unread counts', async () => {
    await patch(aliceToken, {
      id: 'task-00000001',
      action: 'handoff',
      to: '@bob',
      reason: 'awaiting_decision',
    });
    seedTask(database, { id: 'task-00000002', title: 'For another agent' });
    seedTask(database, { id: 'task-00000003', title: 'For bob agents' });
    database.sqlite
      .prepare(
        "UPDATE tasks SET turn_kind = 'agent', turn_user_id = 'user-2', turn_token_id = 'other-token', turn_reason = 'developing', turn_since = 5 WHERE id = 'task-00000002'",
      )
      .run();
    database.sqlite
      .prepare(
        "UPDATE tasks SET turn_kind = 'agent', turn_user_id = 'user-2', turn_token_id = NULL, turn_reason = 'developing', turn_since = 1 WHERE id = 'task-00000003'",
      )
      .run();
    const response = await nextGET(agentGet(bobToken, '/api/v1/next'));
    const data = (
      (await response.json()) as {
        data: {
          agent: { label: string };
          turns: Array<{
            taskId: string;
            unreadCount: number;
            turn: { reasonLabel: string };
          }>;
        };
      }
    ).data;
    expect(data.agent.label).toBe('Bob 的 claude');
    expect(data.turns.map((item) => item.taskId)).toEqual([
      'task-00000003',
      'task-00000001',
    ]);
    expect(data.turns[1]).toMatchObject({
      unreadCount: 1,
      turn: { reasonLabel: '待决策' },
    });
    const unauthorized = await nextGET(new Request(`${origin}/api/v1/next`));
    expect(unauthorized.status).toBe(401);
  });
});

describe('notification channel settings', () => {
  it('stores write-only webhooks with owner-only project scope', async () => {
    const memberProject = await channelsPOST(
      await webRequest('bob', '/api/notification-channels', 'POST', {
        projectId: 'project-1',
        scope: 'project',
        kind: 'feishu',
        webhookUrl: feishuUrl,
      }),
    );
    expect(memberProject.status).toBe(403);
    const invalid = await channelsPOST(
      await webRequest('bob', '/api/notification-channels', 'POST', {
        projectId: 'project-1',
        kind: 'wecom',
        webhookUrl: 'https://example.com/hook',
      }),
    );
    expect(invalid.status).toBe(400);
    const personal = await channelsPOST(
      await webRequest('bob', '/api/notification-channels', 'POST', {
        projectId: 'project-1',
        kind: 'wecom',
        webhookUrl: wecomUrl,
      }),
    );
    const created = (await personal.json()) as {
      channel: { id: string; target: string };
    };
    expect(personal.status).toBe(201);
    expect(JSON.stringify(created)).not.toContain('test-wecom-key');
    const owner = await channelsPOST(
      await webRequest('alice', '/api/notification-channels', 'POST', {
        projectId: 'project-1',
        scope: 'project',
        kind: 'feishu',
        webhookUrl: feishuUrl,
        secret: 'sign-secret',
      }),
    );
    expect(owner.status).toBe(201);

    const listed = await channelsGET(
      await webRequest(
        'alice',
        '/api/notification-channels?projectId=project-1',
        'GET',
      ),
    );
    const listing = (await listed.json()) as {
      channels: Array<{ scope: string; signed: boolean }>;
      canManageProjectChannels: boolean;
    };
    // Alice sees the project bot but not Bob's personal bot.
    expect(listing.channels).toEqual([
      expect.objectContaining({ scope: 'project', signed: true }),
    ]);
    expect(listing.canManageProjectChannels).toBe(true);
    expect(JSON.stringify(listing)).not.toContain('test-feishu-hook');

    const foreignDelete = await channelsDELETE(
      await webRequest(
        'alice',
        `/api/notification-channels?projectId=project-1&id=${created.channel.id}`,
        'DELETE',
      ),
    );
    expect(foreignDelete.status).toBe(404);
    const ownDelete = await channelsDELETE(
      await webRequest(
        'bob',
        `/api/notification-channels?projectId=project-1&id=${created.channel.id}`,
        'DELETE',
      ),
    );
    expect(ownDelete.status).toBe(204);
  });
});

describe('unread paging and D1 parameter limits', () => {
  function seedComments(count: number, start: number) {
    const insert = database.sqlite.prepare(
      `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_id, actor_name, actor_login, summary, body, created_at)
       VALUES (?, 'project-1', 'task-00000001', 'user', 'comment.created', 'user-1', 'Alice', 'alice', 'Alice 发表了评论', ?, ?)`,
    );
    // Pairs share a timestamp so the cursor must order by (created_at, id).
    for (let index = 0; index < count; index += 1)
      insert.run(
        `comment-${String(index).padStart(3, '0')}`,
        `comment ${index}`,
        start + Math.floor(index / 2),
      );
  }

  async function read(query = '') {
    const response = await tasksGET(
      agentGet(bobToken, `/api/v1/tasks?id=task-00000001${query}`),
    );
    expect(response.status).toBe(200);
    return (
      (await response.json()) as {
        data: {
          unread: Array<{ id: string }>;
          unreadHasMore: boolean;
          unreadNextCursor: string | null;
          thread: Array<{ id: string }>;
          threadNextCursor: string | null;
        };
      }
    ).data;
  }

  it('never marks undelivered comments as read', async () => {
    seedComments(35, 1_000);
    const first = await read();
    expect(first.unread).toHaveLength(20);
    expect(first.unreadHasMore).toBe(true);
    const second = await read();
    expect(second.unread).toHaveLength(15);
    expect(second.unreadHasMore).toBe(false);
    expect((await read()).unread).toEqual([]);
    const delivered = [...first.unread, ...second.unread].map(
      (event) => event.id,
    );
    expect(new Set(delivered).size).toBe(35);
    expect(delivered).toEqual(
      Array.from(
        { length: 35 },
        (_, index) => `comment-${String(index).padStart(3, '0')}`,
      ),
    );
  });

  it('pages unread without marking it and pages the thread backwards', async () => {
    seedComments(35, 1_000);
    const peek = await read('&markRead=0&unreadLimit=10');
    expect(peek.unread).toHaveLength(10);
    const next = await read(
      `&markRead=0&unreadLimit=10&after=${encodeURIComponent(peek.unreadNextCursor!)}`,
    );
    expect(next.unread[0]!.id).toBe('comment-010');
    // Peeking did not advance the cursor.
    expect((await read('&markRead=0')).unread[0]!.id).toBe('comment-000');

    const recent = await read('&markRead=0');
    expect(recent.thread).toHaveLength(30);
    expect(recent.thread.at(-1)!.id).toBe('comment-034');
    const older = await read(
      `&markRead=0&threadCursor=${encodeURIComponent(recent.threadNextCursor!)}`,
    );
    expect(older.thread.map((event) => event.id)).toEqual([
      'comment-000',
      'comment-001',
      'comment-002',
      'comment-003',
      'comment-004',
    ]);
    expect(older.threadNextCursor).toBeNull();
    expect(
      (
        await tasksGET(
          agentGet(bobToken, '/api/v1/tasks?id=task-00000001&after=bad'),
        )
      ).status,
    ).toBe(400);
  });

  it("does not let an agent's own comment skip a teammate's earlier one", async () => {
    await read();
    database.sqlite
      .prepare(
        `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_id, actor_name, actor_login, summary, body, created_at)
         VALUES ('human-late', 'project-1', 'task-00000001', 'user', 'comment.created', 'user-1', 'Alice', 'alice', 's', '请先看这个', ?)`,
      )
      .run(Date.now() - 10);
    await patch(bobToken, {
      id: 'task-00000001',
      action: 'comment',
      body: '我先回一句',
    });
    const after = await read();
    expect(after.unread.map((event) => event.id)).toEqual(['human-late']);
  });

  it('keeps kanby next under 100 bound parameters for long queues', async () => {
    const insert = database.sqlite.prepare(
      `INSERT INTO tasks (id, project_id, title, note, tag, owner_id, owner_login, owner_name, status, position, created_at, updated_at, created_by,
         turn_kind, turn_user_id, turn_reason, turn_since)
       VALUES (?, 'project-1', ?, '', '产品', 'user-1', 'alice', 'Alice', 'building', 0, 1, 1, 'user-1', 'member', 'user-2', 'developing', ?)`,
    );
    const mention = database.sqlite.prepare(
      `INSERT INTO task_mentions (id, project_id, task_id, event_id, target_user_id, target_token_id, target_kind, created_by, created_at, resolved_at)
       VALUES (?, 'project-1', ?, 'event', 'user-2', NULL, 'member', 'user-1', ?, NULL)`,
    );
    for (let index = 0; index < 150; index += 1) {
      insert.run(`bulk-${index}`, `Bulk ${index}`, index);
      if (index >= 100) mention.run(`mention-${index}`, `bulk-${index}`, index);
    }
    const response = await nextGET(agentGet(bobToken, '/api/v1/next'));
    expect(response.status).toBe(200);
    const data = (
      (await response.json()) as {
        data: { turns: unknown[]; mentions: unknown[] };
      }
    ).data;
    expect(data.turns).toHaveLength(100);
    expect(data.mentions).toHaveLength(50);
    const { unreadCounts } = await import('@/lib/turns');
    const ids = Array.from({ length: 150 }, (_, index) => `bulk-${index}`);
    await expect(
      unreadCounts('project-1', ids, bobTokenId),
    ).resolves.toBeInstanceOf(Map);
    expect(() =>
      database
        .prepare('SELECT 1')
        .bind(...Array.from({ length: 101 }, () => 1)),
    ).toThrow('at most 100 bound parameters');
  });
});

describe('agent next recommendations', () => {
  const next = async () => {
    const response = await nextGET(agentGet(aliceToken, '/api/v1/next'));
    return (
      await response.json<{
        data: Awaited<ReturnType<typeof nextRecommendations>>;
      }>()
    ).data;
  };
  const claim = (id: string, token: string, expires: number) =>
    database.sqlite
      .prepare(`INSERT INTO task_agent_claims
      (task_id, project_id, token_id, agent_name, lease_expires_at, created_at, updated_at)
      VALUES (?, 'project-1', ?, 'agent', ?, 1, 1)`)
      .run(id, token, expires);

  it('ranks direct work, own claims and open work globally, with a five-card alternative limit', async () => {
    for (let n = 2; n <= 111; n++)
      seedTask(database, { id: 'card-' + n, updatedAt: n });
    const sql = database.sqlite;
    sql.exec(`UPDATE tasks SET turn_kind='agent', turn_user_id='user-1', turn_reason='developing', turn_since=created_at WHERE created_at BETWEEN 2 AND 104;
      UPDATE tasks SET due='2026-12-02' WHERE id IN ('card-103','card-104');
      UPDATE tasks SET due='2026-01-01' WHERE id='card-105'`);
    const before = await next();
    expect(before.recommendation).toMatchObject({
      taskId: 'card-103',
      action: 'turn',
    });
    expect(
      before.alternatives.map((x: { taskId: string }) => x.taskId),
    ).toEqual(['card-104', 'card-2', 'card-3', 'card-4', 'card-5']);
    sql.exec(
      'UPDATE tasks SET archived_at=1 WHERE created_at BETWEEN 2 AND 103',
    );
    claim('card-106', aliceTokenId, Date.now() + 60000);
    claim('card-107', aliceTokenId, 1);
    claim('card-108', bobTokenId, Date.now() + 60000);
    const mention = sql.prepare(`INSERT INTO task_mentions
      (id,project_id,task_id,event_id,target_user_id,target_token_id,target_kind,created_by,created_at)
      VALUES (?, 'project-1','card-104',?,'user-1',?,'agent','user-2',1)`);
    for (const id of ['one', 'two']) mention.run(id, id, aliceTokenId);
    const queue = await next();
    expect(queue.recommendation).toBeTruthy();
    const choices = [queue.recommendation!, ...queue.alternatives];
    expect(choices.map((x) => [x.taskId, x.action])).toEqual([
      ['card-104', 'mention'],
      ['card-106', 'resume'],
      ['card-107', 'reclaim'],
      ['card-105', 'claim'],
      ['card-109', 'claim'],
      ['card-110', 'claim'],
    ]);
    expect(
      choices.every(
        (x) =>
          x.reason && x.nextAction && x.command.startsWith('kanby task get '),
      ),
    ).toBe(true);
    expect((await next()).alternatives).toEqual(queue.alternatives);
    expect(
      sql.prepare('SELECT count(*) AS n FROM task_agent_claims').get(),
    ).toEqual({ n: 3 });
    expect(
      sql.prepare('SELECT count(*) AS n FROM task_read_cursors').get(),
    ).toEqual({ n: 0 });
  });

  it('keeps personal requests in the inbox and excludes unavailable cards', async () => {
    for (const id of [
      'other-agent',
      'shipped',
      'archived',
      'elsewhere',
      'claimed',
    ])
      seedTask(database, { id });
    database.sqlite
      .exec(`UPDATE tasks SET turn_kind='member',turn_user_id='user-1',turn_reason='awaiting_decision' WHERE id='task-00000001';
      UPDATE tasks SET turn_kind='agent',turn_user_id='user-2',turn_reason='developing' WHERE id='other-agent';
      UPDATE tasks SET status='shipped' WHERE id='shipped';
      UPDATE tasks SET archived_at=1 WHERE id='archived';
      UPDATE tasks SET project_id='project-2' WHERE id='elsewhere'`);
    claim('claimed', bobTokenId, Date.now() + 60000);
    expect(await next()).toMatchObject({
      recommendation: null,
      alternatives: [],
      emptyReason: expect.any(String),
      turns: [{ taskId: 'task-00000001' }],
    });
    database.sqlite.exec(
      "UPDATE tasks SET turn_reason='developing', turn_since=created_at WHERE id='task-00000001'",
    );
    expect((await next()).recommendation).toMatchObject({
      taskId: 'task-00000001',
      action: 'claim',
    });
    database.sqlite
      .prepare("UPDATE agent_tokens SET scopes='task:read' WHERE id=?")
      .run(aliceTokenId);
    expect(await next()).toMatchObject({
      recommendation: null,
      alternatives: [],
      emptyReason: expect.stringContaining('权限'),
    });
  });
});
