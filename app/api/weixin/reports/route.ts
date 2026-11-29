import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import { getProjectRole } from '@/lib/db';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';
import { meowEnabled, meowUsers } from '@/lib/meow';
import { getWeixinAccount, weixinEnabled } from '@/lib/weixin';
import {
  getWeixinReportPreferences,
  setWeixinReportPreferences,
} from '@/lib/weixin-reports';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const reportError = (error: string, status: number) =>
  Response.json({ error }, { status, headers });

async function canReceive(userId: string) {
  if ((await meowUsers([userId])).has(userId)) return meowEnabled();
  return (
    weixinEnabled() && (await getWeixinAccount(userId))?.status === 'active'
  );
}

export async function GET(request: Request) {
  const user = await getSessionUser(request);
  if (!user) return reportError('Unauthorized', 401);
  const projectId = new URL(request.url).searchParams.get('projectId') ?? '';
  if (!projectId || !(await getProjectRole(projectId, user.id)))
    return reportError('Forbidden', 403);
  const [preferences, connected] = await Promise.all([
    getWeixinReportPreferences(projectId, user.id),
    canReceive(user.id),
  ]);
  return Response.json({ preferences, connected }, { headers });
}

export async function PUT(request: Request) {
  const user = await getSessionUser(request);
  const auth = getAuthConfig();
  const projectId = new URL(request.url).searchParams.get('projectId') ?? '';
  if (
    !user ||
    !auth ||
    !isSameOriginMutation(request, auth) ||
    !projectId ||
    !(await getProjectRole(projectId, user.id))
  ) {
    return reportError('Forbidden', 403);
  }
  if (!isJsonContentType(request)) return reportError('JSON required', 415);
  const parsed = await readJsonObjectWithLimit(request, 1024);
  if (!parsed.ok) return reportError('Invalid JSON', 400);
  const { daily, weekly } = parsed.body;
  if (
    typeof daily !== 'boolean' ||
    typeof weekly !== 'boolean' ||
    Object.keys(parsed.body).length !== 2
  ) {
    return reportError('Invalid preferences', 400);
  }
  const connected = await canReceive(user.id);
  if (!connected) {
    const current = await getWeixinReportPreferences(projectId, user.id);
    if ((daily && !current.daily) || (weekly && !current.weekly))
      return reportError('请先连接 Meow，或激活原微信通知', 409);
  }
  const preferences = await setWeixinReportPreferences(projectId, user.id, {
    daily,
    weekly,
  });
  return Response.json({ preferences, connected }, { headers });
}
