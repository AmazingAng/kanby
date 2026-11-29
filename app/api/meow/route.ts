import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';
import {
  getMeowAccount,
  meowEnabled,
  saveMeowAccount,
  unlinkMeow,
  sendMeowText,
} from '@/lib/meow';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
async function mutation(request: Request) {
  const user = await getSessionUser(request);
  const auth = getAuthConfig();
  return user && auth && isSameOriginMutation(request, auth) ? user : null;
}
export async function GET(request: Request) {
  const user = await getSessionUser(request);
  if (!user)
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  return Response.json(
    { enabled: meowEnabled(), account: await getMeowAccount(user.id) },
    { headers },
  );
}
export async function POST(request: Request) {
  const user = await mutation(request);
  if (!user)
    return Response.json({ error: 'Forbidden' }, { status: 403, headers });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415, headers });
  const input = await readJsonObjectWithLimit(request, 1024);
  if (!input.ok)
    return Response.json({ error: 'Invalid JSON' }, { status: 400, headers });
  try {
    if (input.body.action === 'connect' && typeof input.body.key === 'string') {
      await saveMeowAccount(user.id, input.body.key.trim());
    } else if (input.body.action === 'test') {
      const error = await sendMeowText(
        user.id,
        'Kanby 已连接 Meow。卡片轮到你、有人 @ 你时，将通过你在 Meow 选择的通道通知。',
      );
      if (error)
        return Response.json(
          { error: 'Meow 未确认接收，请检查连接状态。' },
          { status: 502, headers },
        );
    } else {
      return Response.json(
        { error: 'Invalid action' },
        { status: 400, headers },
      );
    }
    return Response.json(
      { enabled: meowEnabled(), account: await getMeowAccount(user.id) },
      { headers },
    );
  } catch {
    return Response.json(
      { error: '连接失败，请检查 Meow 发送密钥和服务器配置。' },
      { status: 502, headers },
    );
  }
}
export async function DELETE(request: Request) {
  const user = await mutation(request);
  if (!user)
    return Response.json({ error: 'Forbidden' }, { status: 403, headers });
  await unlinkMeow(user.id);
  return new Response(null, { status: 204, headers });
}
