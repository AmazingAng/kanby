import { env } from 'cloudflare:workers';
import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import { getProjectRole } from '@/lib/db';
import {
  verifyRecoveryRequest,
  RECOVERY_SIGNATURE_PREFIX,
  WEIXIN_BOT_SIGNATURE_PREFIX,
} from '@/lib/github';
import {
  backfillGitHubProject,
  diagnoseGitHubProject,
  runGitHubProjectRecovery,
  runGitHubRecovery,
} from '@/lib/github-recovery';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
  readTextBodyWithLimit,
} from '@/lib/request-limits';
import { releaseTaskDependencies } from '@/lib/task-dependencies';
import { reconcileTaskEvents } from '@/lib/task-event-reconciliation';
import { runReviewReminders } from '@/lib/review-reminders';
import { runTaskSubmissionNotifications } from '@/lib/task-submissions';
import { runWeixinReports } from '@/lib/weixin-reports';
import { runWeixinBotTick } from '@/lib/weixin';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await getSessionUser(request);
  const projectId = new URL(request.url).searchParams.get('projectId') ?? '';
  if (!user || !projectId || !(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  return Response.json(
    { diagnostics: await diagnoseGitHubProject(projectId) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: Request) {
  if (request.headers.get('x-kanby-scheduled') === '1') {
    const secret = (
      env as unknown as { GITHUB_WEBHOOK_SECRET?: string }
    ).GITHUB_WEBHOOK_SECRET?.trim();
    if (!secret) return Response.json({ error: 'Forbidden' }, { status: 403 });
    const raw = await readTextBodyWithLimit(request, 128);
    if (!raw.ok) return Response.json({ error: 'Forbidden' }, { status: 403 });
    const isWeixinBotTick = raw.text.startsWith(WEIXIN_BOT_SIGNATURE_PREFIX);
    const valid = await verifyRecoveryRequest(
      raw.text,
      request.headers.get('x-kanby-signature'),
      secret,
      Date.now(),
      isWeixinBotTick ? WEIXIN_BOT_SIGNATURE_PREFIX : RECOVERY_SIGNATURE_PREFIX,
    );
    if (!valid) return Response.json({ error: 'Forbidden' }, { status: 403 });
    if (isWeixinBotTick) {
      // The per-minute tick also hands back cards whose waits are over and
      // sends acceptance reminders that are due.
      const [bot, dependencies, reminders] = await Promise.allSettled([
        runWeixinBotTick(),
        releaseTaskDependencies(),
        runReviewReminders(),
      ]);
      if (dependencies.status === 'rejected')
        console.error('Kanby dependency release tick failed');
      if (reminders.status === 'rejected')
        console.error('Kanby review reminder tick failed');
      if (bot.status === 'rejected') throw bot.reason;
      return Response.json({ ok: true });
    }
    const [github, reports, notifications, reconciliation, dependencies] =
      await Promise.allSettled([
        runGitHubRecovery(),
        runWeixinReports(),
        runTaskSubmissionNotifications({ scan: true }),
        reconcileTaskEvents(),
        releaseTaskDependencies(),
      ]);
    if (dependencies.status === 'rejected')
      console.error('Kanby dependency release tick failed');
    if (reports.status === 'rejected')
      console.error('Kanby WeChat report tick failed');
    if (notifications.status === 'rejected')
      console.error('Kanby task event notification tick failed');
    if (reconciliation.status === 'rejected')
      console.error('Kanby task event reconciliation tick failed');
    if (github.status === 'rejected') throw github.reason;
    return Response.json(github.value);
  }

  const auth = getAuthConfig();
  const user = await getSessionUser(request);
  if (!auth || !user || !isSameOriginMutation(request, auth))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok)
    return Response.json(
      {
        error:
          parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON',
      },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const body = parsed.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const action = body.action;
  if (!projectId || !['recover', 'backfill'].includes(String(action)))
    return Response.json(
      { error: 'Invalid recovery request' },
      { status: 400 },
    );
  if ((await getProjectRole(projectId, user.id)) !== 'owner')
    return Response.json({ error: 'Owner required' }, { status: 403 });
  const result =
    action === 'backfill'
      ? await backfillGitHubProject(projectId)
      : await runGitHubProjectRecovery(projectId);
  return Response.json({ ok: true, result });
}
