'use client';

import { Pencil } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MAX_TASK_BRIEF_LENGTH, type TaskBrief } from '@/lib/task-brief-row';

function briefTime(value: number) {
  return new Date(value).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * The card's "current state": a few sentences anyone on the project, or
 * their agent, rewrites as a whole, so nobody has to read the whole thread.
 */
export function TaskBriefEditor({
  projectId,
  taskId,
  brief,
  onChanged,
}: {
  projectId: string | null;
  taskId: string;
  brief: TaskBrief | undefined;
  onChanged: (brief: TaskBrief | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    if (!projectId || saving || draft === null) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/task-brief', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, taskId, brief: draft }),
      });
      const payload = (await response.json().catch(() => null)) as {
        brief?: TaskBrief | null;
        error?: string;
      } | null;
      if (!response.ok || payload?.brief === undefined) {
        setError(payload?.error ?? '保存失败，请稍后重试。');
        return;
      }
      onChanged(payload.brief ?? undefined);
      setDraft(null);
    } catch {
      setError('保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="space-y-2 rounded-2xl border border-ink/10 bg-canvas p-3"
      aria-labelledby="task-brief-title"
    >
      <div className="flex items-center justify-between gap-2">
        <Label id="task-brief-title">当前状态</Label>
        {draft === null && (
          <button
            type="button"
            onClick={() => setDraft(brief?.text ?? '')}
            className="flex items-center gap-1 text-[11px] text-ink-subtle hover:text-ink"
          >
            <Pencil aria-hidden="true" className="size-3" />
            {brief ? '改写' : '填写'}
          </button>
        )}
      </div>
      {draft === null ? (
        brief ? (
          <div>
            <p className="whitespace-pre-wrap break-words text-xs leading-5">
              {brief.text}
            </p>
            <p className="mt-1 text-[11px] text-ink-faint">
              {brief.updatedBy} · {briefTime(brief.updatedAt)}
            </p>
          </div>
        ) : (
          <p className="text-xs text-ink-faint">
            用几句话写清这张卡进展到哪、下一步是什么、在等谁。
          </p>
        )
      ) : (
        <div className="space-y-2">
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={MAX_TASK_BRIEF_LENGTH}
            aria-label="当前状态"
            placeholder="进展到哪、下一步是什么、在等谁"
            className="min-h-24 resize-y rounded-xl text-xs"
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => setDraft(null)}
              className="rounded-xl"
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void save()}
              className="rounded-xl bg-ink text-background"
            >
              保存
            </Button>
          </div>
        </div>
      )}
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

/** Conclusion, next step and who is needed, from a structured progress event. */
export function progressParts(
  metadata: Record<string, unknown> | null | undefined,
) {
  const progress = metadata?.progress as
    | { conclusion?: unknown; next?: unknown; needs?: unknown }
    | undefined;
  if (!progress || typeof progress.conclusion !== 'string') return null;
  return {
    conclusion: progress.conclusion,
    next: typeof progress.next === 'string' ? progress.next : null,
    needs: typeof progress.needs === 'string' ? progress.needs : null,
  };
}

export function StructuredProgress({
  parts,
}: {
  parts: NonNullable<ReturnType<typeof progressParts>>;
}) {
  return (
    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px] leading-5 text-ink-subtle">
      <dt className="font-medium text-ink">结论</dt>
      <dd className="whitespace-pre-wrap break-words">{parts.conclusion}</dd>
      {parts.next && (
        <>
          <dt className="font-medium text-ink">下一步</dt>
          <dd className="whitespace-pre-wrap break-words">{parts.next}</dd>
        </>
      )}
      {parts.needs && (
        <>
          <dt className="font-medium text-ink">需要</dt>
          <dd className="whitespace-pre-wrap break-words">{parts.needs}</dd>
        </>
      )}
    </dl>
  );
}
