import { database } from '@/lib/db';
import {
  meowProvider,
  wechatProvider,
} from '@/lib/integrations/notifications/personal';
import { sessionReport } from '@/lib/interaction-sessions-report';
import { publicOrigin } from '@/lib/notifications';
import { recoverySnapshot } from '@/lib/recovery';
import { metricPeriod } from '@/lib/team-metrics';
import { readTeamMetrics } from '@/lib/team-metrics-store';

type Preferences = { daily: boolean; weekly: boolean };
type PreferenceRow = {
  daily: number;
  weekly: number;
  last_day: string | null;
  last_status: 'sending' | 'sent' | 'failed' | null;
};
type Recipient = Pick<PreferenceRow, 'daily' | 'weekly'> & {
  project_id: string;
  user_id: string;
  name: string;
  slug: string;
};
const timeZone = 'Asia/Shanghai';
const dateTime = new Intl.DateTimeFormat('en-CA', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

export async function getWeixinReportPreferences(
  projectId: string,
  userId: string,
) {
  const row = await database()
    .prepare(`SELECT daily,weekly,last_day,last_status
    FROM weixin_report_preferences WHERE project_id=? AND user_id=?`)
    .bind(projectId, userId)
    .first<PreferenceRow>();
  return {
    daily: Boolean(row?.daily),
    weekly: Boolean(row?.weekly),
    lastDay: row?.last_day ?? null,
    lastStatus: row?.last_status ?? null,
  };
}

export async function setWeixinReportPreferences(
  projectId: string,
  userId: string,
  prefs: Preferences,
) {
  await database()
    .prepare(`INSERT INTO weixin_report_preferences (project_id,user_id,daily,weekly)
    VALUES (?,?,?,?) ON CONFLICT(project_id,user_id) DO UPDATE SET daily=excluded.daily, weekly=excluded.weekly, retry_at=0`)
    .bind(projectId, userId, Number(prefs.daily), Number(prefs.weekly))
    .run();
  return getWeixinReportPreferences(projectId, userId);
}

function daysBefore(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

function formatAverage(sample: { averageMs: number | null; count: number }) {
  return sample.averageMs === null
    ? '暂无样本'
    : `${(sample.averageMs / 60_000).toFixed(1)} 分钟（${sample.count} 个）`;
}

async function reportSection(projectId: string, day: string, weekly: boolean) {
  const to = daysBefore(day, 1);
  const from = daysBefore(day, weekly ? 7 : 1);
  const period = metricPeriod(from, to, timeZone);
  const [metrics, sessions] = await Promise.allSettled([
    readTeamMetrics(projectId, period),
    sessionReport(projectId, period),
  ]);
  const title = weekly ? `周报 ${from} 至 ${to}` : `日报 ${to}`;
  if (metrics.status === 'rejected' && sessions.status === 'rejected')
    return null;
  const team = metrics.status === 'fulfilled' ? metrics.value.team : null;
  const delivery = team
    ? `观察到交付 ${team.throughput} 项${team.completionRate === null ? '' : ` · 计划完成率 ${(team.completionRate * 100).toFixed(1)}%`}`
    : '交付统计暂不可用';
  const acceptance =
    weekly && team?.medianAcceptanceHours != null
      ? [
          `交付到验收中位数 ${team.medianAcceptanceHours.toFixed(1)} 小时（${team.acceptanceSampleSize} 项）`,
        ]
      : [];
  if (sessions.status === 'rejected')
    return [title, delivery, ...acceptance, '等待统计暂不可用'].join('\n');
  const { waitAverages, waitTime } = sessions.value;
  return [
    title,
    delivery,
    ...acceptance,
    `累计等待 人工 ${(waitTime.humanMs / 60_000).toFixed(1)} 分钟 · 外部 ${(waitTime.externalMs / 60_000).toFixed(1)} 分钟`,
    `平均等待人工回复 ${formatAverage(waitAverages.human)} · 期末待回复 ${waitTime.pendingHuman} 个`,
    `平均等待外部解除 ${formatAverage(waitAverages.external)} · 期末待解除 ${waitTime.pendingExternal} 个`,
  ].join('\n');
}

const availableRecipient = `EXISTS (SELECT 1 FROM project_members m WHERE m.project_id=p.project_id AND m.user_id=p.user_id)
  AND (EXISTS (SELECT 1 FROM meow_accounts a WHERE a.user_id=p.user_id AND a.key_enc IS NOT NULL) OR EXISTS (SELECT 1 FROM weixin_accounts w WHERE w.user_id=p.user_id AND w.status='active' AND w.context_token_enc IS NOT NULL))`;

export async function runWeixinReports(now = Date.now()) {
  if (
    recoverySnapshot() ||
    (!wechatProvider.isEnabled() && !meowProvider.isEnabled())
  )
    return;
  const parts = Object.fromEntries(
    dateTime.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  if (Number(parts.hour) < 9) return;
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const db = database();
  const { results } = await db
    .prepare(`SELECT p.project_id,p.user_id,p.daily,p.weekly,j.name,j.slug
    FROM weixin_report_preferences p JOIN projects j ON j.id=p.project_id
    WHERE (p.daily=1 OR p.weekly=1) AND COALESCE(p.last_day,'') < ? AND p.retry_at<=? AND ${availableRecipient}
    ORDER BY p.retry_at,p.project_id,p.user_id LIMIT 3`)
    .bind(day, now)
    .all<Recipient>();

  const sections = new Map<string, Promise<string | null>>();
  function section(projectId: string, weekly: boolean) {
    const key = `${projectId}/${weekly}`;
    const cached = sections.get(key);
    if (cached) return cached;
    const pending = reportSection(projectId, day, weekly);
    sections.set(key, pending);
    return pending;
  }
  const deliveries = await Promise.allSettled(
    results.map(async (recipient) => {
      const {
        project_id: projectId,
        user_id: userId,
        daily,
        weekly,
      } = recipient;
      const reports = await Promise.all([
        ...(daily ? [section(projectId, false)] : []),
        ...(weekly ? [section(projectId, true)] : []),
      ]);
      if (reports.every((report) => report === null)) {
        await db
          .prepare(`UPDATE weixin_report_preferences SET retry_at=?
          WHERE project_id=? AND user_id=? AND daily=? AND weekly=? AND COALESCE(last_day,'') < ? AND retry_at<=?`)
          .bind(now + 30 * 60_000, projectId, userId, daily, weekly, day, now)
          .run();
        return;
      }
      const claim = await db
        .prepare(`UPDATE weixin_report_preferences AS p SET last_day=?,last_status='sending',retry_at=0
      WHERE p.project_id=? AND p.user_id=? AND p.daily=? AND p.weekly=? AND COALESCE(p.last_day,'') < ? AND ${availableRecipient}`)
        .bind(day, projectId, userId, daily, weekly, day)
        .run();
      if (!claim.meta.changes) return;
      const text = [
        `[Kanby] ${recipient.name.slice(0, 120)} · 交付简报`,
        ...reports.map((report) => report ?? '另一份已订阅报表暂不可用'),
        `打开 ${publicOrigin()}/${encodeURIComponent(recipient.slug)}/board`,
      ].join('\n\n');
      // Claim before the external send. A transport timeout cannot confirm whether WeChat accepted the message.
      const configured = (await meowProvider.activeUsers([userId])).has(userId);
      const error = await (
        configured
          ? meowProvider.send(
              userId,
              text,
              {
                workspace: recipient.name.slice(0, 200),
                workspace_id: projectId,
                session: `交付简报 ${day}`,
                session_id: `report:${projectId}:${day}`,
              },
              'result',
              `kanby-report:${projectId}:${userId}:${day}`,
            )
          : wechatProvider.send(userId, text)
      ).catch(() => 'transport error');
      await db
        .prepare(
          `UPDATE weixin_report_preferences SET last_status=? WHERE project_id=? AND user_id=? AND last_day=?`,
        )
        .bind(error ? 'failed' : 'sent', projectId, userId, day)
        .run();
    }),
  );
  if (deliveries.some((delivery) => delivery.status === 'rejected')) {
    throw new Error(
      'One or more WeChat report deliveries could not be tracked',
    );
  }
}
