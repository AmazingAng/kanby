'use client';

import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';

type Preferences = {
  quietEnabled: boolean;
  quietStart: number;
  quietEnd: number;
  snoozedUntil: number | null;
};

const toTime = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const toMinute = (value: string) => {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
};

/**
 * Repeated acceptance reminders: 5 and 10 minutes, 1 hour, then hourly.
 * Each member sets the Beijing-time window in which repeats are held while
 * they are not working.
 */
export function ReviewReminderSettings() {
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/review-reminders', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('preferences');
        const payload = (await response.json()) as { preferences: Preferences };
        if (!cancelled) setPreferences(payload.preferences);
      })
      .catch(() => {
        if (!cancelled) setMessage('验收提醒设置加载失败。');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preferences || saving) return;
    setSaving(true);
    setMessage('');
    try {
      const response = await fetch('/api/review-reminders', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quietEnabled: preferences.quietEnabled,
          quietStart: preferences.quietStart,
          quietEnd: preferences.quietEnd,
        }),
      });
      if (!response.ok) throw new Error('save');
      const payload = (await response.json()) as { preferences: Preferences };
      setPreferences(payload.preferences);
      setMessage('已保存。');
    } catch {
      setMessage('保存失败，请重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      id="review-reminders"
      className="scroll-mt-20 rounded-[22px] border border-ink/10 bg-card p-5 sm:p-6"
    >
      <div>
        <p className="text-xs text-ink-faint">Acceptance reminders</p>
        <h2 className="mt-1 text-xl font-semibold">验收提醒</h2>
        <p className="mt-2 text-xs leading-5 text-ink-subtle">
          有卡等你验收（或交付变化后等你重新提交）时，在 5 分钟、10 分钟、1
          小时各提醒一次，之后每小时一次，1
          小时起抄送项目负责人。多张卡合并成一条。 安静时段内如果你 30
          分钟内没有操作，就不发重复提醒，时段结束后发一条汇总。
          在微信回复「稍后」可暂停 1 小时。
        </p>
      </div>
      {preferences && (
        <form onSubmit={save} className="mt-4 space-y-3 text-xs">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={preferences.quietEnabled}
              onChange={(event) =>
                setPreferences({
                  ...preferences,
                  quietEnabled: event.target.checked,
                })
              }
            />
            启用安静时段（北京时间）
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="time"
              aria-label="安静时段开始"
              value={toTime(preferences.quietStart)}
              disabled={!preferences.quietEnabled}
              onChange={(event) =>
                event.target.value &&
                setPreferences({
                  ...preferences,
                  quietStart: toMinute(event.target.value),
                })
              }
              className="h-10 rounded-xl border border-ink/15 bg-card px-2"
            />
            <span className="text-ink-subtle">
              {preferences.quietStart > preferences.quietEnd ? '到次日' : '到'}
            </span>
            <input
              type="time"
              aria-label="安静时段结束"
              value={toTime(preferences.quietEnd)}
              disabled={!preferences.quietEnabled}
              onChange={(event) =>
                event.target.value &&
                setPreferences({
                  ...preferences,
                  quietEnd: toMinute(event.target.value),
                })
              }
              className="h-10 rounded-xl border border-ink/15 bg-card px-2"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            disabled={saving}
            className="rounded-xl bg-ink text-background"
          >
            {saving && <LoaderCircle className="animate-spin" />}
            保存
          </Button>
        </form>
      )}
      {message && <p className="mt-2 text-xs text-ink-subtle">{message}</p>}
    </section>
  );
}
