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
  getReviewReminderPreferences,
  setReviewReminderQuietHours,
} from '@/lib/review-reminders';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const failure = (error: string, status: number) =>
  Response.json({ error }, { status, headers });

const isMinute = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) < 1440;

export async function GET(request: Request) {
  const user = await getSessionUser(request);
  if (!user) return failure('Unauthorized', 401);
  return Response.json(
    { preferences: await getReviewReminderPreferences(user.id) },
    { headers },
  );
}

export async function PUT(request: Request) {
  const user = await getSessionUser(request);
  const auth = getAuthConfig();
  if (!user || !auth || !isSameOriginMutation(request, auth))
    return failure('Forbidden', 403);
  if (!isJsonContentType(request)) return failure('JSON required', 415);
  const parsed = await readJsonObjectWithLimit(request, 512);
  if (!parsed.ok) return failure('Invalid JSON', 400);
  const { quietEnabled, quietStart, quietEnd } = parsed.body;
  if (
    typeof quietEnabled !== 'boolean' ||
    !isMinute(quietStart) ||
    !isMinute(quietEnd) ||
    Object.keys(parsed.body).length !== 3
  )
    return failure('Invalid preferences', 400);
  return Response.json(
    {
      preferences: await setReviewReminderQuietHours(user.id, {
        quietEnabled,
        quietStart,
        quietEnd,
      }),
    },
    { headers },
  );
}
