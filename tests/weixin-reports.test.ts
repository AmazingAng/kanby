import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { GET, PUT } from '@/app/api/weixin/reports/route';
import { POST as tick } from '@/app/api/github/recovery/route';
import { runWeixinReports } from '@/lib/weixin-reports';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  origin,
  seedProject,
  sessionSecret,
} from './support/fixtures';

const { send, recover } = vi.hoisted(() => ({
  send: vi.fn(),
  recover: vi.fn(),
}));
vi.mock('@/lib/weixin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/weixin')>()),
  getWeixinAccount: async () => ({ status: 'active' }),
  weixinEnabled: () => true,
  sendWeixinText: send,
}));
vi.mock('@/lib/github-recovery', () => ({ runGitHubRecovery: recover }));

const morning = Date.parse('2026-11-30T01:00:00Z');
const endpoint = `${origin}/api/weixin/reports?projectId=project-1`;
let db: TestD1Database, cookie: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(morning);
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db);
  const token = await createSessionToken(
    { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    sessionSecret,
  );
  cookie = `${SESSION_COOKIE}=${token}`;
  send.mockReset().mockResolvedValue(null);
  recover.mockReset().mockResolvedValue({ checked: 0 });
  db.sqlite
    .prepare(`INSERT INTO weixin_accounts
    (user_id,ilink_bot_id,ilink_user_enc,bot_token_enc,context_token_enc,base_url,status,created_at,updated_at)
    VALUES ('user-1','test-bot','opaque','opaque','opaque','https://example.test','active',?,?)`)
    .run(morning, morning);
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
});

function put(daily: boolean, weekly: boolean, requestOrigin = origin) {
  return PUT(
    new Request(endpoint, {
      method: 'PUT',
      headers: {
        Cookie: cookie,
        Origin: requestOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ daily, weekly }),
    }),
  );
}

it('requires a project member to opt in personally and uses complete dates once per day', async () => {
  expect((await GET(new Request(endpoint))).status).toBe(401);
  expect((await put(true, true, 'https://outside.test')).status).toBe(403);
  expect((await put(true, true)).status).toBe(200);
  await runWeixinReports(morning - 1);
  expect(send).not.toHaveBeenCalled();
  await Promise.all([runWeixinReports(morning), runWeixinReports(morning)]);
  expect(send).toHaveBeenCalledTimes(1);
  const [user, text] = send.mock.calls[0];
  expect(user).toBe('user-1');
  expect(text).toContain('日报 2026-11-29');
  expect(text).toContain('周报 2026-11-23 至 2026-11-29');
  expect(text).toContain('平均等待人工回复 暂无样本');
  expect((await put(false, false)).status).toBe(200);
  expect((await put(true, false)).status).toBe(200);
  await runWeixinReports(morning);
  expect(send).toHaveBeenCalledTimes(1);
  db.sqlite
    .prepare(`DELETE FROM project_members WHERE project_id='project-1'`)
    .run();
  await runWeixinReports(morning + 86_400_000);
  expect(send).toHaveBeenCalledTimes(1);
});

it('delivers through the signed Worker tick and records external failure without replay', async () => {
  expect((await put(false, true)).status).toBe(200);
  send.mockResolvedValueOnce('provider failed');
  const body = `kanby-recovery-v2:${Date.now()}`;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode('test-webhook-secret'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature =
    'sha256=' +
    Buffer.from(
      await crypto.subtle.sign('HMAC', key, encoder.encode(body)),
    ).toString('hex');
  const request = (value: string) =>
    new Request(`${origin}/api/github/recovery`, {
      method: 'POST',
      headers: { 'x-kanby-scheduled': '1', 'x-kanby-signature': value },
      body,
    });
  expect((await tick(request('invalid'))).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
  expect((await tick(request(signature))).status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).not.toContain('日报');
  expect((await tick(request(signature))).status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  const status = await GET(
    new Request(endpoint, { headers: { Cookie: cookie } }),
  );
  expect(await status.json()).toMatchObject({
    preferences: { lastStatus: 'failed', lastDay: '2026-11-30' },
  });
  await runWeixinReports(morning + 86_400_000);
  expect(send).toHaveBeenCalledTimes(2);
});

it('continues past generation failures and retries them after the cooldown', async () => {
  const metrics = await import('@/lib/team-metrics-store');
  const sessions = await import('@/lib/interaction-sessions-report');
  const readMetrics = metrics.readTeamMetrics,
    readSessions = sessions.sessionReport;
  const metricSpy = vi
    .spyOn(metrics, 'readTeamMetrics')
    .mockImplementation((id, p) =>
      id === 'project-4'
        ? readMetrics(id, p)
        : Promise.reject(new Error('capacity')),
    );
  const sessionSpy = vi
    .spyOn(sessions, 'sessionReport')
    .mockImplementation((id, p) =>
      id === 'project-4'
        ? readSessions(id, p)
        : Promise.reject(new Error('capacity')),
    );
  try {
    for (let i = 1; i <= 4; i++) {
      const id = 'project-' + i;
      if (i > 1) {
        db.sqlite
          .prepare(
            "INSERT INTO projects(id,name,slug,owner_id,created_at,updated_at) VALUES (?,?,?,'user-1',1,1)",
          )
          .run(id, id, id);
        db.sqlite
          .prepare(
            "INSERT INTO project_members(project_id,user_id,role,created_at) VALUES (?,'user-1','owner',1)",
          )
          .run(id);
      }
      db.sqlite
        .prepare(
          "INSERT INTO weixin_report_preferences(project_id,user_id,daily,weekly) VALUES (?,'user-1',1,0)",
        )
        .run(id);
    }
    await runWeixinReports(morning);
    expect(send).not.toHaveBeenCalled();
    await runWeixinReports(morning + 600000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toContain('project-4');
    metricSpy.mockImplementation(readMetrics);
    sessionSpy.mockImplementation(readSessions);
    await runWeixinReports(morning + 1800000);
    expect(send).toHaveBeenCalledTimes(4);
  } finally {
    metricSpy.mockRestore();
    sessionSpy.mockRestore();
  }
});
