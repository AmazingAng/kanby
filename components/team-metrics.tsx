'use client';

import { useEffect, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from '@/components/ui/dialog';
import type { TeamMetrics } from '@/lib/team-metrics';
import type { sessionReport } from '@/lib/interaction-sessions-report';

type SessionReport = Awaited<ReturnType<typeof sessionReport>>;
type ReportPreferences = {
  daily: boolean;
  weekly: boolean;
  lastDay: string | null;
  lastStatus: 'sending' | 'sent' | 'failed' | null;
};
type WeChatReports = { preferences: ReportPreferences; connected: boolean };

function WeChatReportSettings({ projectId }: { projectId: string }) {
  const endpoint = `/api/weixin/reports?${new URLSearchParams({ projectId })}`;
  const [settings, setSettings] = useState<WeChatReports | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('无法读取微信订阅设置');
        const data = (await response.json()) as WeChatReports;
        if (!controller.signal.aborted) setSettings(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('无法读取微信订阅设置');
      });
    return () => controller.abort();
  }, [endpoint]);

  async function update(kind: 'daily' | 'weekly', value: boolean) {
    if (!settings) return;
    setSaving(true);
    setError('');
    const { daily, weekly } = settings.preferences;
    try {
      const response = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ daily, weekly, [kind]: value }),
      });
      if (!response.ok) throw new Error('Could not save preferences');
      setSettings((await response.json()) as WeChatReports);
    } catch {
      setError('微信订阅保存失败，请重试。');
    } finally {
      setSaving(false);
    }
  }

  const statuses = {
    sending: '发送中或待确认',
    sent: '已发送',
    failed: '发送失败',
  };
  return (
    <fieldset className="space-y-2 rounded-lg border p-3 text-sm">
      <legend className="px-1 font-medium">微信报告订阅</legend>
      <p className="text-xs text-ink-subtle">
        北京时间每天 09:00 开始发送，可同时订阅两份报告。
      </p>
      {settings ? (
        <>
          {!settings.connected && (
            <p className="text-xs text-ink-subtle">
              请在个人设置里连接微信通知。
            </p>
          )}
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {(
              [
                ['daily', '日报 · 昨日'],
                ['weekly', '周报 · 最近七个完整自然日'],
              ] as const
            ).map(([kind, label]) => (
              <label key={kind} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={settings.preferences[kind]}
                  disabled={
                    saving ||
                    (!settings.connected && !settings.preferences[kind])
                  }
                  onChange={(event) =>
                    void update(kind, event.currentTarget.checked)
                  }
                />
                {label}
              </label>
            ))}
          </div>
          {settings.preferences.lastStatus && (
            <p className="text-xs text-ink-subtle">
              最近发送 {settings.preferences.lastDay} ·{' '}
              {statuses[settings.preferences.lastStatus]}
            </p>
          )}
        </>
      ) : (
        !error && <p className="text-xs text-ink-subtle">正在读取订阅设置…</p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
    </fieldset>
  );
}
function waitDuration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (ms > 0 && minutes === 0) return '不足 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

function lastWeek() {
  const now = new Date();
  const monday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - ((now.getDay() + 6) % 7),
  );
  const local = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const first = new Date(monday);
  first.setDate(first.getDate() - 7);
  const last = new Date(monday);
  last.setDate(last.getDate() - 1);
  return {
    from: local(first),
    to: local(last),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}
export function TeamMetricsDialog({
  projectId,
  projectName,
}: {
  projectId: string;
  projectName: string;
}) {
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState(lastWeek);
  const [query, setQuery] = useState(range);
  const [report, setReport] = useState<TeamMetrics | null>(null);
  const [waitReport, setWaitReport] = useState<SessionReport | null>(null);
  const [waitError, setWaitError] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const waitParams = new URLSearchParams({
      projectId,
      ...query,
      view: 'report',
    });
    fetch(`/api/sessions?${waitParams}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json()) as {
          ok: boolean;
          data: SessionReport;
        };
        if (!response.ok || !payload.ok || !payload.data.waitTime)
          throw new Error('Missing wait report');
        if (!controller.signal.aborted) setWaitReport(payload.data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setWaitError(true);
      });
    fetch(`/api/metrics?${new URLSearchParams({ projectId, ...query })}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json()) as {
          ok: boolean;
          data: TeamMetrics;
          error?: { message?: string };
        };
        if (!response.ok || !payload.ok)
          throw new Error(payload.error?.message ?? '无法读取统计');
        if (!controller.signal.aborted) setReport(payload.data);
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : '无法读取统计');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, projectId, query]);
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (value) {
          setLoading(true);
          setError('');
          setReport(null);
          setWaitReport(null);
          setWaitError(false);
        }
      }}
    >
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="团队交付统计"
            className="rounded-full text-ink-faint"
          />
        }
      >
        <BarChart3 />
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{projectName} · 团队交付</DialogTitle>
          <DialogDescription>
            按顶层任务统计，子任务不重复计数。任务数量不代表工作难度、工时或个人绩效。
          </DialogDescription>
        </DialogHeader>
        {open && <WeChatReportSettings key={projectId} projectId={projectId} />}
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setLoading(true);
            setError('');
            setReport(null);
            setWaitReport(null);
            setWaitError(false);
            setQuery({ ...range });
          }}
        >
          <label className="text-sm">
            开始日期
            <input
              className="mt-1 block rounded border px-2 py-1.5"
              type="date"
              required
              value={range.from}
              onChange={(e) => setRange({ ...range, from: e.target.value })}
            />
          </label>
          <label className="text-sm">
            结束日期（含）
            <input
              className="mt-1 block rounded border px-2 py-1.5"
              type="date"
              required
              value={range.to}
              onChange={(e) => setRange({ ...range, to: e.target.value })}
            />
          </label>
          <label className="text-sm">
            时区
            <input
              className="mt-1 block w-40 rounded border px-2 py-1.5"
              required
              value={range.timezone}
              onChange={(e) => setRange({ ...range, timezone: e.target.value })}
            />
          </label>
          <Button type="submit" disabled={loading}>
            {loading ? '计算中…' : '查看统计'}
          </Button>
        </form>
        <div aria-live="polite">
          {error && (
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
          )}
          {loading && (
            <p className="text-sm text-ink-subtle">正在读取任务与成员历史…</p>
          )}
        </div>
        {waitReport && (
          <section aria-label="Agent 等待" className="space-y-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <Metric
                label="Agent 等待人工"
                value={waitDuration(waitReport.waitTime.humanMs)}
                detail={`期末仍有 ${waitReport.waitTime.pendingHuman} 个请求待回复`}
              />
              <Metric
                label="Agent 等待外部"
                value={waitDuration(waitReport.waitTime.externalMs)}
                detail={`期末仍有 ${waitReport.waitTime.pendingExternal} 个外部依赖`}
              />
            </div>
            <p className="text-xs text-ink-subtle">
              只累计已记录的会话等待。并行会话分别计时，跨周等待只计本期。
            </p>
            {waitReport.waitAverages && (
              <div className="grid gap-3 sm:grid-cols-2">
                {(
                  [
                    ['平均等待人工回复', waitReport.waitAverages.human],
                    ['平均等待外部解除', waitReport.waitAverages.external],
                  ] as const
                ).map(([label, sample]) => (
                  <Metric
                    key={label}
                    label={label}
                    value={
                      sample.averageMs === null
                        ? '暂无样本'
                        : waitDuration(sample.averageMs)
                    }
                    detail={`${sample.count} 个本期解决的请求`}
                  />
                ))}
              </div>
            )}
          </section>
        )}
        {waitError && (
          <p className="text-xs text-ink-subtle">
            暂时无法读取 Agent 等待统计。
          </p>
        )}
        {report && (
          <>
            <p className="text-xs text-ink-subtle">
              {report.period.from} 至 {report.period.to} ·{' '}
              {report.period.timeZone}
              {report.period.provisional ? ' · 进行中，数据截至当前' : ''}
            </p>
            {!report.coverage.complete && (
              <output className="rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
                历史不足：可靠采集始于{' '}
                {new Date(report.coverage.from).toLocaleString('zh-CN', {
                  timeZone: report.period.timeZone,
                })}
                。下方数量仅为已观察记录，完成率与人均交付量暂不可计算。
              </output>
            )}
            <div className="grid gap-3 sm:grid-cols-3">
              <Metric
                label="观察到的交付量"
                value={`${report.team.throughput} 项`}
                detail="期内进入完成，且截至期末仍完成"
              />
              <Metric
                label="计划完成率"
                value={
                  report.team.completionRate === null
                    ? '暂无可靠数据'
                    : `${(report.team.completionRate * 100).toFixed(1)}%`
                }
                detail={`${report.team.plannedCompleted} / ${report.team.planned} 项期初已计划任务`}
              />
              <Metric
                label="人均交付量"
                value={
                  report.team.perMemberThroughput === null
                    ? '暂无可靠数据'
                    : report.team.perMemberThroughput.toFixed(2)
                }
                detail={`${report.team.memberEquivalents.toFixed(2)} 个成员周期，含零产出成员`}
              />
            </div>
            <p className="text-sm text-ink-subtle">
              计划分母固定为期初未完成、当时截止日在本期的任务；后续改期或归档不会缩小分母。交付指看板完成，不等同于生产上线。
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="mb-2 text-left font-medium">
                  成员交付分摊（非排名）
                </caption>
                <thead>
                  <tr className="border-b">
                    <th className="py-2">成员</th>
                    <th>参与周期</th>
                    <th>交付份额</th>
                  </tr>
                </thead>
                <tbody>
                  {report.people.map((p) => (
                    <tr key={p.id} className="border-b">
                      <td className="py-2">{p.name}</td>
                      <td>{p.memberEquivalent.toFixed(2)}</td>
                      <td>{p.completionCredit.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!report.people.length && (
                <p className="py-3 text-sm text-ink-subtle">
                  本期没有可用的成员记录。
                </p>
              )}
            </div>
            <p className="text-xs text-ink-subtle">
              按成员在本期内的在组时长折算参与周期；多人负责的任务按完成时负责人平分，后续转交不改写归属。
            </p>
            <div className="rounded-lg border p-3 text-sm leading-7">
              <p>数据质量（截至统计截止时刻）</p>
              <p>
                已完成但验收项未全勾选：
                {report.quality.uncheckedCompleted.length}{' '}
                项；无验收清单的已完成任务：
                {report.quality.completedWithoutChecklist.length} 项。
              </p>
              <p>
                已完成但仍有未完成子任务：
                {report.quality.completedWithOpenChildren.length}{' '}
                项；未设置截止日的在办任务：
                {report.quality.openWithoutDeadline.length} 项。
              </p>
              <p>
                本期重开：{report.team.reopened} 项。可测周期中位数：
                {report.team.medianCycleHours === null
                  ? '暂无数据'
                  : `${report.team.medianCycleHours.toFixed(1)} 小时`}
                （{report.team.cycleSampleSize}{' '}
                项有完整开始记录；不代表实际工时）。
              </p>
              {report.team.acceptanceSampleSize !== undefined && (
                <p>
                  交付到验收中位数：
                  {report.team.medianAcceptanceHours == null
                    ? '暂无数据'
                    : `${report.team.medianAcceptanceHours.toFixed(1)} 小时`}
                  （{report.team.acceptanceSampleSize} 项有提交及人工验收记录）
                </p>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
function Metric({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="rounded-xl border p-4">
      <p className="text-xs text-ink-subtle">{label}</p>
      <p className="my-2 text-2xl font-semibold">{value}</p>
      <p className="text-xs text-ink-subtle">{detail}</p>
    </div>
  );
}
