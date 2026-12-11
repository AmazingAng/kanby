'use client';

import { Link2, X } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { TaskBlocker } from '@/lib/task-blockers';

/** Short line for a board card: the cards it still waits for. */
export function waitingLabel(blockedBy: TaskBlocker[] | undefined) {
  const open = (blockedBy ?? []).filter((blocker) => !blocker.done);
  return open.length
    ? `等待 ${open.map((blocker) => blocker.ref).join('、')}`
    : null;
}

/**
 * Cards this card waits for. When every one is shipped or archived, Kanby
 * hands the turn back and notifies whoever continues.
 */
export function TaskDependencyEditor({
  projectId,
  taskId,
  blockedBy,
  onChanged,
}: {
  projectId: string | null;
  taskId: string;
  blockedBy: TaskBlocker[];
  onChanged: (blockedBy: TaskBlocker[]) => void;
}) {
  const [reference, setReference] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(blocker: string, remove: boolean) {
    if (!projectId || saving || !blocker.trim()) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/task-dependencies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, taskId, blocker, remove }),
      });
      const payload = (await response.json().catch(() => null)) as {
        blockedBy?: TaskBlocker[];
        error?: string;
      } | null;
      if (!response.ok || !payload?.blockedBy) {
        setError(payload?.error ?? '保存失败，请稍后重试。');
        return;
      }
      onChanged(payload.blockedBy);
      if (!remove) setReference('');
    } catch {
      setError('保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="space-y-2 rounded-2xl border border-ink/10 bg-canvas p-3"
      aria-labelledby="task-dependencies-title"
    >
      <Label id="task-dependencies-title" className="flex items-center gap-1.5">
        <Link2 aria-hidden="true" className="size-3.5" /> 等待其他卡
      </Label>
      {blockedBy.length > 0 && (
        <ul className="space-y-1">
          {blockedBy.map((blocker) => (
            <li
              key={blocker.id}
              className="flex min-w-0 items-center gap-2 rounded-lg bg-card px-2.5 py-1.5 text-xs"
            >
              <span className="shrink-0 font-medium">{blocker.ref}</span>
              <span className="min-w-0 flex-1 truncate text-ink-subtle">
                {blocker.title}
              </span>
              <span className="shrink-0 text-[11px] text-ink-faint">
                {blocker.done ? '已完成' : '未完成'}
              </span>
              <button
                type="button"
                disabled={saving}
                onClick={() => void save(blocker.id, true)}
                aria-label={`不再等待 ${blocker.ref}`}
                className="shrink-0 rounded p-0.5 text-ink-faint hover:text-ink disabled:opacity-50"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save(reference, false);
        }}
        className="flex gap-2"
      >
        <Input
          value={reference}
          onChange={(event) => setReference(event.target.value)}
          placeholder="卡号，如 KANBY-12"
          aria-label="要等待的卡号"
          className="h-9 min-w-0 flex-1 rounded-xl text-xs"
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={saving || !reference.trim()}
          className="rounded-xl"
        >
          添加
        </Button>
      </form>
      <p className="text-[11px] leading-4 text-ink-faint">
        等待的卡全部完成后，Kanby 会把轮次交还给正在推进这张卡的人或
        agent，并通知对方。
      </p>
      {error && (
        <p
          role="alert"
          className="rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      )}
    </section>
  );
}
