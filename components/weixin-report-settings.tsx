'use client';

import { useEffect, useState } from 'react';

type ReportPreferences = {
  daily: boolean;
  weekly: boolean;
  lastDay: string | null;
  lastStatus: 'sending' | 'sent' | 'failed' | null;
};
type WeChatReports = { preferences: ReportPreferences; connected: boolean };

/** The member's WeChat subscription to the project's delivery reports. */
export function WeixinReportSettings({ projectId }: { projectId: string }) {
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
    <section
      id="weixin-reports"
      className="scroll-mt-20 space-y-3 rounded-[22px] border border-ink/10 bg-card p-5 text-sm sm:p-6"
    >
      <div>
        <p className="text-xs text-ink-faint">团队交付报告</p>
        <h2 className="mt-1 text-xl font-semibold">微信日报和周报</h2>
        <p className="mt-2 text-xs leading-5 text-ink-subtle">
          北京时间每天 09:00 开始发送，可同时订阅两份报告。
        </p>
      </div>
      {settings ? (
        <>
          {!settings.connected && (
            <p className="text-xs text-ink-subtle">请先在上方连接微信通知。</p>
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
    </section>
  );
}
