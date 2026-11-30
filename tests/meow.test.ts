import { env } from 'cloudflare:workers';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import {
  saveMeowAccount,
  getMeowAccount,
  unlinkMeow,
  sendMeowText,
  meowUsers,
} from '@/lib/meow';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import { configureEnvironment, seedProject } from './support/fixtures';
let db: TestD1Database;
const key = 'meow_test_send_only_abcdefghijklmnop';
beforeEach(() => {
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  Object.assign(env, {
    MEOW_CREDENTIAL_KEY: btoa('a'.repeat(32)),
    MEOW_SERVER_URL: 'https://api.meow.blue',
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        key: { scopes: ['notify'] },
        device: { id: 'recipient' },
      }),
    ),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (env as unknown as Record<string, unknown>).MEOW_CREDENTIAL_KEY;
  delete (env as unknown as Record<string, unknown>).MEOW_SERVER_URL;
  db.close();
});
it('encrypts sender credentials and returns only a hint', async () => {
  await saveMeowAccount('user-1', key);
  expect(await getMeowAccount('user-1')).toMatchObject({ hint: key.slice(-4) });
  expect(
    JSON.stringify(db.sqlite.prepare('SELECT * FROM meow_accounts').all()),
  ).not.toContain(key);
  expect(await meowUsers(['user-1', 'user-2'])).toEqual(new Set(['user-1']));
});
it('rejects management tokens without fetching', async () => {
  await expect(saveMeowAccount('user-1', 'mdt_management')).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it('sends contextual notifications and accepts only validated acknowledgements', async () => {
  await saveMeowAccount('user-1', key);
  vi.mocked(fetch).mockResolvedValue(
    Response.json({ id: 'ntf_123' }, { status: 201 }),
  );
  expect(
    await sendMeowText(
      'user-1',
      'hello',
      { workspace: 'project', session: 'ABC-1' },
      'attention',
      'event-1',
    ),
  ).toBeNull();
  const [url, init] = vi.mocked(fetch).mock.calls.at(-1)!;
  expect(url).toBe('https://api.meow.blue/v1/notifications');
  expect(init?.redirect).toBe('manual');
  expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('event-1');
  expect(JSON.parse(init?.body as string)).toMatchObject({
    source: 'Kanby',
    event: 'attention',
    body: 'hello',
    context: { workspace: 'project', session: 'ABC-1' },
  });
  vi.mocked(fetch).mockResolvedValue(Response.json({}, { status: 200 }));
  expect(await sendMeowText('user-1', 'hello')).not.toBeNull();
});
it('does not follow redirects or reveal provider secrets', async () => {
  await saveMeowAccount('user-1', key);
  vi.mocked(fetch).mockResolvedValue(
    new Response('SECRET', {
      status: 302,
      headers: { Location: 'https://evil.test' },
    }),
  );
  const result = await sendMeowText('user-1', 'hello');
  expect(result).not.toBeNull();
  expect(result).not.toContain('SECRET');
  expect(vi.mocked(fetch).mock.calls).toHaveLength(2);
});
it('never sends a saved key to a changed operator origin', async () => {
  await saveMeowAccount('user-1', key);
  Object.assign(env, { MEOW_SERVER_URL: 'https://different.example' });
  expect(await sendMeowText('user-1', 'hello')).not.toBeNull();
  expect(vi.mocked(fetch).mock.calls).toHaveLength(1);
});
it('unlink fences pending connection validation', async () => {
  let resolve!: (r: Response) => void;
  vi.mocked(fetch).mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const pending = saveMeowAccount('user-1', key);
  await vi.waitFor(() => expect(resolve).toBeDefined());
  await unlinkMeow('user-1');
  resolve(
    Response.json({ key: { scopes: ['notify'] }, device: { id: 'recipient' } }),
  );
  await expect(pending).rejects.toThrow();
  expect(await getMeowAccount('user-1')).toBeNull();
});

it('task delivery uses Meow once and never falls back after timeout', async () => {
  const { sendTaskNotification } = await import('@/lib/notifications');
  await saveMeowAccount('user-1', key);
  db.sqlite
    .prepare(
      `INSERT INTO notification_channels(id,project_id,user_id,kind,webhook_url,secret,enabled,created_by,created_at,updated_at) VALUES('personal','project-1','user-1','wecom','https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture',NULL,1,'user-1',1,1)`,
    )
    .run();
  vi.mocked(fetch).mockClear();
  vi.mocked(fetch).mockRejectedValue(new Error('secret response lost'));
  await sendTaskNotification({
    projectId: 'project-1',
    projectSlug: 'project-one',
    taskId: 'task-1',
    taskRef: 'P-1',
    taskTitle: 'Review',
    kind: 'mention',
    actorName: 'Agent',
    recipients: [{ userId: 'user-1', name: 'Alice' }],
    reasonLabel: null,
    note: null,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(
    'https://api.meow.blue/v1/notifications',
  );
  expect(
    db.sqlite
      .prepare('SELECT channel_id,status,error FROM notification_deliveries')
      .all(),
  ).toEqual([
    {
      channel_id: 'meow:user-1',
      status: 'failed',
      error: 'Meow acceptance could not be confirmed; check your connection',
    },
  ]);
});
it('reuses the Meow idempotency key when retrying a queued submission notification', async () => {
  const { sendTaskNotification } = await import('@/lib/notifications');
  await saveMeowAccount('user-1', key);
  const event = {
    projectId: 'project-1',
    projectSlug: 'project-one',
    taskId: 'task-1',
    taskRef: 'P-1',
    taskTitle: 'Review',
    kind: 'turn.changed' as const,
    actorName: 'Agent',
    recipients: [{ userId: 'user-1', name: 'Alice' }],
    reasonLabel: '待验收',
    note: null,
  };
  const mocked = vi.mocked(fetch);
  mocked.mockClear();
  mocked.mockRejectedValueOnce(new Error('provider response lost'));
  mocked.mockResolvedValueOnce(
    Response.json({ id: 'ntf_retry' }, { status: 201 }),
  );
  expect(await sendTaskNotification(event, 'submission-event')).toBe(false);
  expect(await sendTaskNotification(event, 'submission-event')).toBe(true);
  expect(await sendTaskNotification(event, 'submission-event')).toBe(true);
  expect(
    mocked.mock.calls.map(([, request]) =>
      new Headers(request?.headers).get('Idempotency-Key'),
    ),
  ).toEqual([
    'submission:submission-event:meow:user-1',
    'submission:submission-event:meow:user-1',
  ]);
});

it('does not fall back when a recipient disconnects Meow after an uncertain send', async () => {
  const { sendTaskNotification } = await import('@/lib/notifications');
  await saveMeowAccount('user-1', key);
  db.sqlite
    .exec(`INSERT INTO notification_channels(id,project_id,user_id,kind,webhook_url,secret,enabled,created_by,created_at,updated_at)
    VALUES ('personal','project-1','user-1','wecom','https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture',NULL,1,'user-1',1,1)`);
  const event = {
    projectId: 'project-1',
    projectSlug: 'project-one',
    taskId: 'task-1',
    taskRef: 'P-1',
    taskTitle: 'Review',
    kind: 'mention' as const,
    actorName: 'Agent',
    recipients: [{ userId: 'user-1', name: 'Alice' }],
    reasonLabel: null,
    note: null,
  };
  vi.mocked(fetch).mockRejectedValueOnce(new Error('provider response lost'));
  expect(await sendTaskNotification(event, 'uncertain-event')).toBe(false);
  await unlinkMeow('user-1');
  vi.mocked(fetch).mockClear();
  expect(await sendTaskNotification(event, 'uncertain-event')).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it('settings API enforces browser ownership and same origin', async () => {
  const { GET, POST, DELETE } = await import('@/app/api/meow/route');
  const { createSessionToken, SESSION_COOKIE } = await import('@/lib/auth');
  const { origin, sessionSecret } = await import('./support/fixtures');
  const token = await createSessionToken(
    { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    sessionSecret,
  );
  const cookie = `${SESSION_COOKIE}=${token}`;
  expect((await GET(new Request(origin + '/api/meow'))).status).toBe(401);
  expect(
    (
      await POST(
        new Request(origin + '/api/meow', {
          method: 'POST',
          headers: { Cookie: cookie, Origin: 'https://evil.test' },
        }),
      )
    ).status,
  ).toBe(403);
  const request = (method: string, body?: unknown) =>
    new Request(origin + '/api/meow', {
      method,
      headers: {
        Cookie: cookie,
        Origin: origin,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  expect((await POST(request('POST', { action: 'connect', key }))).status).toBe(
    200,
  );
  const res = await GET(request('GET'));
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(await res.text()).not.toContain(key);
  expect((await DELETE(request('DELETE'))).status).toBe(204);
  expect(await getMeowAccount('user-1')).toBeNull();
});
it('routes existing report subscriptions through Meow with stable context', async () => {
  const { runWeixinReports, setWeixinReportPreferences } =
    await import('@/lib/weixin-reports');
  await saveMeowAccount('user-1', key);
  await setWeixinReportPreferences('project-1', 'user-1', {
    daily: true,
    weekly: false,
  });
  vi.mocked(fetch).mockClear();
  vi.mocked(fetch).mockResolvedValue(
    Response.json({ id: 'ntf_report' }, { status: 201 }),
  );
  await runWeixinReports(Date.parse('2026-11-30T01:00:00Z'));
  expect(fetch).toHaveBeenCalledTimes(1);
  const [, init] = vi.mocked(fetch).mock.calls[0]!;
  expect(JSON.parse(init?.body as string)).toMatchObject({
    source: 'Kanby',
    event: 'result',
    context: { workspace_id: 'project-1' },
  });
  await runWeixinReports(Date.parse('2026-11-30T01:00:00Z'));
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('caps Unicode scalar body length without invalid surrogate splitting', async () => {
  await saveMeowAccount('user-1', key);
  vi.mocked(fetch).mockResolvedValue(
    Response.json({ id: 'ntf_unicode' }, { status: 201 }),
  );
  await sendMeowText('user-1', '🐱'.repeat(4100));
  const [, init] = vi.mocked(fetch).mock.calls.at(-1)!;
  const body = JSON.parse(init?.body as string).body as string;
  expect(Array.from(body)).toHaveLength(4000);
  expect(body).toBe('🐱'.repeat(4000));
});

it('rejects invalid server/key configuration and invalid sender identity', async () => {
  for (const origin of [
    'http://internal.test',
    'https://user:pass@example.test',
    'https://example.test/path',
  ]) {
    Object.assign(env, { MEOW_SERVER_URL: origin });
    await expect(saveMeowAccount('user-1', key)).rejects.toThrow();
  }
  Object.assign(env, {
    MEOW_SERVER_URL: 'https://api.meow.blue',
    MEOW_CREDENTIAL_KEY: 'bad-base64',
  });
  await expect(saveMeowAccount('user-1', key)).rejects.toThrow();
  Object.assign(env, { MEOW_CREDENTIAL_KEY: btoa('a'.repeat(32)) });
  vi.mocked(fetch).mockResolvedValue(
    Response.json({ key: { scopes: [] }, device: { id: 'recipient' } }),
  );
  await expect(saveMeowAccount('user-1', key)).rejects.toThrow();
  expect(await meowUsers([])).toEqual(new Set());
  expect(await sendMeowText('nobody', 'test')).toBe('Meow is not connected');
});
it('fails closed on oversized, empty, or malformed responses', async () => {
  for (const response of [
    new Response(null),
    new Response('x'.repeat(65537)),
    Response.json([]),
    Response.json(null),
    new Response('not json'),
  ]) {
    vi.mocked(fetch).mockResolvedValue(response);
    await expect(saveMeowAccount('user-1', key)).rejects.toThrow();
  }
});
it('cannot decrypt a credential copied to another member', async () => {
  await saveMeowAccount('user-1', key);
  db.sqlite
    .prepare(
      "INSERT INTO users(id,login,name,created_at,updated_at) VALUES('user-2','bob','Bob',1,1)",
    )
    .run();
  db.sqlite
    .prepare(
      "INSERT INTO meow_accounts(user_id,connection_id,key_enc,key_hint,server_url,updated_at) SELECT 'user-2','other',key_enc,key_hint,server_url,updated_at FROM meow_accounts WHERE user_id='user-1'",
    )
    .run();
  expect(await sendMeowText('user-2', 'hello')).not.toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('handles settings validation, tests and disconnected accounts', async () => {
  const { POST, DELETE } = await import('@/app/api/meow/route');
  const { createSessionToken, SESSION_COOKIE } = await import('@/lib/auth');
  const { origin, sessionSecret } = await import('./support/fixtures');
  const token = await createSessionToken(
    { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    sessionSecret,
  );
  const headers = {
    Cookie: `${SESSION_COOKIE}=${token}`,
    Origin: origin,
    'Content-Type': 'application/json',
  };
  const req = (body: string, contentType = 'application/json') =>
    new Request(origin + '/api/meow', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': contentType },
      body,
    });
  expect((await POST(req('{}', 'text/plain'))).status).toBe(415);
  expect((await POST(req('{'))).status).toBe(400);
  expect((await POST(req('{"action":"unknown"}'))).status).toBe(400);
  expect((await POST(req('{"action":"connect","key":"mdt_no"}'))).status).toBe(
    502,
  );
  expect((await POST(req('{"action":"test"}'))).status).toBe(502);
  await saveMeowAccount('user-1', key);
  vi.mocked(fetch).mockResolvedValue(Response.json({ id: 'ntf_test' }));
  expect((await POST(req('{"action":"test"}'))).status).toBe(200);
  expect(
    (await DELETE(new Request(origin + '/api/meow', { method: 'DELETE' })))
      .status,
  ).toBe(403);
});
