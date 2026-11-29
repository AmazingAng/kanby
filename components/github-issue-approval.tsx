'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';

type IssuePreview = {
  title: string;
  cardUrl: string;
  repositories: { id: string; name: string; private: boolean }[];
};

export function GitHubIssueApproval({
  projectId,
  taskId,
}: {
  projectId: string;
  taskId: string;
}) {
  const [preview, setPreview] = useState<IssuePreview | null>(null);
  const [repository, setRepository] = useState('');
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(false);
  const [error, setError] = useState('');
  const endpoint = `/api/github/issue-publication?${new URLSearchParams({ projectId, taskId })}`;

  async function loadPreview() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      if (!response.ok) throw new Error('Could not load the Issue preview');
      setPreview((await response.json()) as IssuePreview);
      setRepository('');
    } catch {
      setError('无法读取 Issue 预览，请重试。');
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    if (!preview || !repository) return;
    const destination = preview.repositories.find(
      (repo) => repo.id === repository,
    );
    if (!destination) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repository: destination.name,
          repositoryId: destination.id,
          title: preview.title,
          cardUrl: preview.cardUrl,
        }),
      });
      if (!response.ok) {
        if (response.status === 409) {
          setPreview(null);
          setError('任务内容或 Issue 状态已变化，请重新预览。');
          return;
        }
        throw new Error('Could not approve the Issue');
      }
      setQueued(true);
    } catch {
      setError('无法提交 Issue 发布授权，请重试。');
    } finally {
      setBusy(false);
    }
  }

  if (queued)
    return (
      <output className="block text-xs text-ink-subtle">
        已授权发布。创建成功后，Issue 会出现在这张卡的关联列表里。
      </output>
    );
  return (
    <div className="space-y-2 border-t border-ink/10 pt-3 text-xs">
      {!preview ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void loadPreview()}
        >
          {busy ? '读取中…' : '预览并批准发布 Issue'}
        </Button>
      ) : preview.repositories.length === 0 ? (
        <p className="text-ink-subtle">
          请先在 GitHub 设置中选择仓库并启用 Issue 路由。
        </p>
      ) : (
        <>
          <label className="grid gap-1">
            目标仓库
            <select
              className="rounded-md border border-ink/15 bg-card p-2"
              disabled={busy}
              value={repository}
              onChange={(event) => setRepository(event.currentTarget.value)}
            >
              <option value="">请选择</option>
              {preview.repositories.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.name}
                  {repo.private ? '' : ' · 公开'}
                </option>
              ))}
            </select>
          </label>
          <p className="font-medium">{preview.title}</p>
          <p className="break-all text-ink-subtle">
            Kanby card: {preview.cardUrl}
          </p>
          <p className="text-ink-subtle">
            批准后，以上标题与卡片链接会发布到所选仓库，内容可能公开。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy || !repository}
              onClick={() => void approve()}
            >
              确认发布此内容
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setPreview(null)}
            >
              收起
            </Button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
