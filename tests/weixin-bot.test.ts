import { env } from 'cloudflare:workers';
import { createHmac } from 'node:crypto';
import { POST as scheduled } from '@/app/api/github/recovery/route';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  getWeixinAccount,
  runWeixinBotTick,
  syncWeixin,
  weixinReachIssues,
  WEIXIN_WINDOW_REMINDER,
} from '@/lib/weixin';
import { sealCredential } from '@/lib/weixin-crypto';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedProject,
  seedTask,
} from './support/fixtures';

const now = Date.parse('2026-12-07T10:00:00Z');
const hour = 3_600_000;
let db: TestD1Database;
let inbound: Record<string, unknown>[];
let sent: string[];
let sendCode: number;
let pendingPoll: Promise<void> | null;
let pollStarted: (() => void) | undefined;
let polls: number;

const message = (
  id: string,
  text: string,
  time = now,
  user = 'owner@im.wechat',
) => ({
  message_id: id,
  from_user_id: user,
  message_type: 1,
  context_token: 'ctx-current',
  create_time_ms: time,
  item_list: [{ type: 1, text_item: { text } }],
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(now);
  db = createMigratedDatabase();
  configureEnvironment(db);
  Object.assign(env, {
    WEIXIN_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  seedProject(db);
  seedTask(db, { id: 'allowed-task', title: 'Visible card' });
  db.sqlite
    .prepare(
      "UPDATE tasks SET status='building',task_number=157,turn_user_id='user-1',turn_kind='member',turn_reason='awaiting_acceptance',turn_since=? WHERE id='allowed-task'",
    )
    .run(now);
  db.sqlite.exec(
    "INSERT INTO projects (id,name,slug,created_at,updated_at) VALUES ('private','Private','private',0,0)",
  );
  seedTask(db, { id: 'private-task', title: 'Hidden title' });
  db.sqlite.exec(
    "UPDATE tasks SET project_id='private',task_number=158 WHERE id='private-task'",
  );
  db.sqlite
    .prepare(`INSERT INTO weixin_accounts
    (user_id,ilink_bot_id,ilink_user_enc,bot_token_enc,context_token_enc,base_url,status,created_at,updated_at)
    VALUES ('user-1','bot',?,?,?,'https://ilinkai.weixin.qq.com','active',?,?)`)
    .run(
      await sealCredential('user-1', 'ilink_user', 'owner@im.wechat'),
      await sealCredential('user-1', 'bot_token', 'mock-bot'),
      await sealCredential('user-1', 'context_token', 'ctx-old'),
      now,
      now,
    );
  sent = [];
  inbound = [];
  sendCode = 0;
  pendingPoll = null;
  pollStarted = undefined;
  polls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/getupdates')) {
        polls++;
        pollStarted?.();
        if (pendingPoll) await pendingPoll;
        return Response.json({
          ret: 0,
          get_updates_buf: 'cursor-A',
          msgs: inbound,
        });
      }
      if (typeof init?.body !== 'string') throw new Error('Missing reply body');
      const body = JSON.parse(init.body);
      sent.push(body.msg.item_list[0].text_item.text);
      return Response.json({ ret: sendCode });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (env as Record<string, unknown>).WEIXIN_CREDENTIAL_KEY;
  db.sqlite.close();
});

async function nextTick(minutes = 1) {
  vi.setSystemTime(Date.now() + minutes * 60_000);
  await runWeixinBotTick();
}

it('automatically answers commands once and limits task access to the bound member', async () => {
  seedTask(db, { id: 'agent-task', title: 'Agent only card' });
  db.sqlite.exec(
    "UPDATE tasks SET task_number=159,status='building',turn_kind='agent',turn_user_id='user-1',turn_reason='developing',turn_since=1 WHERE id='agent-task'",
  );
  inbound = [
    message('a', '别的内容'),
    message('b', '/next'),
    message('c', 'KANBY-158'),
    message('d', '入口'),
    message('e', '/next', now, 'stranger'),
  ];
  await runWeixinBotTick();
  expect(sent).toHaveLength(4);
  expect(sent[0]).toContain('/next');
  expect(sent[1]).toContain('Visible card');
  expect(sent[1]).not.toContain('Agent only card');
  expect(sent[1]).toContain('?task=KANBY-157');
  expect(sent[2]).not.toContain('Hidden title');
  expect(sent[3]).toContain('https://github.com/AmazingAng/kanby');
  expect(sent[3]).toContain('/mini');
  await nextTick();
  expect(sent).toHaveLength(4);
});

it('reminds the member once before the 24 hour send window closes', async () => {
  await runWeixinBotTick();
  expect(sent).toEqual([]);
  inbound = [message('background', '/next', now)];
  await nextTick();
  expect(sent).toHaveLength(1);
  inbound = [];
  vi.setSystemTime(now + 22 * hour - 1);
  await runWeixinBotTick();
  expect(sent).toHaveLength(1);
  await nextTick();
  expect(sent).toEqual([sent[0], WEIXIN_WINDOW_REMINDER]);
  await nextTick();
  expect(sent).toHaveLength(2);
  inbound = [message('renewed', '好的', Date.now())];
  await nextTick();
  expect(sent).toHaveLength(3);
  inbound = [];
  vi.setSystemTime(Date.now() + 22 * hour);
  await runWeixinBotTick();
  expect(sent.at(-1)).toBe(WEIXIN_WINDOW_REMINDER);
});

it('shows the send window and summarises missed notifications once the member writes again', async () => {
  inbound = [message('background', '/next', now)];
  await runWeixinBotTick();
  expect(sent).toHaveLength(1);
  inbound = [];
  const fail = (id: string, task: string, at: number, kind = 'turn.changed') =>
    db.sqlite
      .prepare(`INSERT INTO notification_deliveries
        (id, project_id, channel_id, task_id, event_kind, status, error, created_at, recipient_key)
        VALUES (?, 'project-1', 'weixin:user-1', ?, ?, 'failed', 'sendmessage failed (-2)', ?, 'user:user-1')`)
      .run(id, task, kind, at);
  fail('before', 'allowed-task', now - hour);
  expect(await getWeixinAccount('user-1')).toMatchObject({
    sendWindowEndsAt: now + 24 * hour,
    lastFailure: { at: now - hour, error: 'sendmessage failed (-2)' },
    missedSinceInbound: 0,
  });
  expect(await weixinReachIssues(['user-1'], now + 23 * hour)).toEqual(
    new Map(),
  );

  // The window closes; iLink refuses what follows.
  vi.setSystemTime(now + 25 * hour);
  fail('turn', 'allowed-task', now + 24.5 * hour);
  fail('mention', 'allowed-task', now + 24.8 * hour, 'mention');
  fail('hidden', 'private-task', now + 24.9 * hour);
  expect(await getWeixinAccount('user-1')).toMatchObject({
    lastFailure: { at: now + 24.9 * hour },
    missedSinceInbound: 3,
  });
  expect(await weixinReachIssues(['user-1', 'user-2'])).toEqual(
    new Map([['user-1', 'window_closed']]),
  );

  const sentBefore = sent.length;
  inbound = [message('back', '好的', Date.now())];
  await nextTick();
  const summary = sent
    .slice(sentBefore)
    .find((text) => text.includes('没能推送'));
  expect(summary).toContain('有 2 条通知没能推送到微信');
  expect(summary).toContain('有人 @ 你 · KANBY-157 Visible card');
  expect(summary).not.toContain('Hidden title');
  expect(await weixinReachIssues(['user-1'])).toEqual(new Map());

  // Summarised once: a later message sends no second summary.
  inbound = [message('again', '/help', Date.now())];
  await nextTick();
  expect(sent.filter((text) => text.includes('没能推送'))).toHaveLength(1);
});

it('preserves a failed reminder through empty polls and recovers on a new message', async () => {
  inbound = [message('background', '/next', now)];
  await runWeixinBotTick();
  expect(sent).toHaveLength(1);
  inbound = [];
  sendCode = -2;
  vi.setSystemTime(now + 22 * hour);
  await runWeixinBotTick();
  expect(sent).toHaveLength(2);
  await nextTick();
  expect(sent).toHaveLength(2);
  expect(
    db.sqlite.prepare('SELECT last_error FROM weixin_accounts').get(),
  ).toMatchObject({ last_error: 'sendmessage failed (-2)' });
  sendCode = 0;
  inbound = [message('fresh', '/help', Date.now())];
  await nextTick();
  expect(sent).toHaveLength(3);
  expect(
    db.sqlite.prepare('SELECT last_error FROM weixin_accounts').get(),
  ).toMatchObject({ last_error: null });
});

it('shares the poll lease with manual sync and ignores a stale result after rebinding', async () => {
  let release: (() => void) | undefined;
  pendingPoll = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    pollStarted = resolve;
  });
  inbound = [message('poll-race', 'KANBY-157')];
  const poll = runWeixinBotTick();
  await started;
  await syncWeixin('user-1');
  expect(polls).toBe(1);
  const replacement = await sealCredential(
    'user-1',
    'bot_token',
    'replacement',
  );
  db.sqlite
    .prepare(
      "UPDATE weixin_accounts SET bot_token_enc=?,poll_lease=NULL,poll_after=0 WHERE user_id='user-1'",
    )
    .run(replacement);
  release?.();
  await poll;
  expect(sent).toHaveLength(0);
  expect(
    db.sqlite
      .prepare('SELECT updates_buf,last_inbound_at FROM weixin_accounts')
      .get(),
  ).toEqual({ updates_buf: null, last_inbound_at: null });
  expect(
    db.sqlite.prepare('SELECT count(*) AS count FROM weixin_bot_replies').get(),
  ).toEqual({ count: 0 });
});

it('requires a fresh signed scheduled request before polling the provider', async () => {
  inbound = [message('tick', 'repo')];
  function request(timestamp: number, key: string) {
    const body = `kanby-weixin-bot-v1:${timestamp}`;
    const sig = createHmac('sha256', key).update(body).digest('hex');
    return new Request('https://kanby.internal/api/github/recovery', {
      method: 'POST',
      headers: {
        'x-kanby-scheduled': '1',
        'x-kanby-signature': `sha256=${sig}`,
      },
      body,
    });
  }
  expect((await scheduled(request(now, 'wrong-key'))).status).toBe(403);
  expect(
    (await scheduled(request(now - 301_000, 'test-webhook-secret'))).status,
  ).toBe(403);
  expect(polls).toBe(0);
  expect((await scheduled(request(now, 'test-webhook-secret'))).status).toBe(
    200,
  );
  expect(polls).toBe(1);
  expect(sent[0]).toContain('https://github.com/AmazingAng/kanby');
});
