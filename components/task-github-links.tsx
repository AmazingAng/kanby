'use client';

import { useState } from 'react';
import { GitBranch, LoaderCircle, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { TaskGitHubLinkRecord } from '@/lib/db';
import { releaseLabel } from '@/lib/release-label';
import {
  isGitHubDeliveryRole,
  type GitHubDeliveryRole,
} from '@/lib/github-link-role';

export function TaskGitHubLinks({
  links,
  busy,
  roleEditable,
  onAdd,
  onRemove,
  onRoleChange,
}: {
  links: TaskGitHubLinkRecord[];
  busy: boolean;
  roleEditable: boolean;
  onAdd: (url: string, role?: GitHubDeliveryRole) => Promise<boolean>;
  onRemove: (url: string) => void;
  onRoleChange: (url: string, role: GitHubDeliveryRole) => void;
}) {
  const [url, setUrl] = useState('');
  const [role, setRole] = useState<GitHubDeliveryRole>('required');
  const isPullRequest = /\/pull\/\d+(?:[/?#]|$)/i.test(url.trim());
  const groups = [
    { title: 'Issue', links: links.filter((link) => link.kind === 'issue') },
    {
      title: '交付 PR',
      links: links.filter(
        (link) =>
          link.kind === 'pull_request' && link.deliveryRole !== 'reference',
      ),
    },
    {
      title: '参考 PR',
      links: links.filter(
        (link) =>
          link.kind === 'pull_request' && link.deliveryRole === 'reference',
      ),
    },
  ];
  const selectClass =
    'min-h-8 rounded-lg border border-ink/10 bg-card px-2 text-xs text-ink';

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <GitBranch className="size-4 text-ink-subtle" aria-hidden="true" />
          GitHub 关联
        </h3>
        <span className="text-xs text-ink-subtle">{links.length} 条</span>
      </div>
      {groups
        .filter((group) => group.links.length > 0)
        .map((group) => (
          <section
            key={group.title}
            aria-label={group.title}
            className="space-y-1.5"
          >
            <h4 className="text-xs font-semibold text-ink-subtle">
              {group.title}
            </h4>
            <ul className="space-y-1.5">
              {group.links.map((link) => (
                <li
                  key={link.url}
                  className="rounded-xl border border-ink/[0.07] bg-card px-3 py-2.5"
                >
                  <a
                    href={link.url}
                    target="_blank"
                    rel="noreferrer"
                    className="block text-sm font-medium [overflow-wrap:anywhere] hover:underline"
                  >
                    {link.title}
                  </a>
                  <p className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-ink-subtle">
                    <span>
                      {link.repository} #{link.number}
                    </span>
                    {link.primaryIssue && (
                      <span className="font-semibold text-ink">主 Issue</span>
                    )}
                    <span>
                      {link.state === 'merged'
                        ? '已合并'
                        : link.state === 'closed'
                          ? '已关闭'
                          : link.state === 'open'
                            ? '未关闭'
                            : link.state}
                    </span>
                    {releaseLabel(link) && <span>{releaseLabel(link)}</span>}
                    {link.ciStatus && <span>CI {link.ciStatus}</span>}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {roleEditable && link.kind === 'pull_request' && (
                      <select
                        aria-label={`${link.repository} #${link.number} 的验收角色`}
                        className={selectClass}
                        value={link.deliveryRole ?? 'required'}
                        disabled={busy}
                        onChange={({ target }) => {
                          if (isGitHubDeliveryRole(target.value))
                            onRoleChange(link.url, target.value);
                        }}
                      >
                        <option value="required">交付 PR</option>
                        <option value="reference">参考 PR</option>
                      </select>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => onRemove(link.url)}
                    >
                      移除
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
      <div className="space-y-2">
        <Input
          type="url"
          aria-label="GitHub Issue 或 PR 链接"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="粘贴 GitHub Issue 或 PR 链接"
          disabled={busy}
          className="h-10 rounded-xl border-ink/15 bg-card text-xs"
        />
        <div className="flex flex-wrap items-center justify-end gap-2">
          {isPullRequest && (
            <select
              aria-label="新 PR 的验收角色"
              value={role}
              className={selectClass}
              disabled={busy}
              onChange={({ target }) => {
                if (isGitHubDeliveryRole(target.value)) setRole(target.value);
              }}
            >
              <option value="required">交付 PR</option>
              <option value="reference">参考 PR</option>
            </select>
          )}
          <Button
            type="button"
            size="sm"
            disabled={busy || !url.trim()}
            onClick={async () => {
              if (await onAdd(url.trim(), isPullRequest ? role : undefined)) {
                setUrl('');
                setRole('required');
              }
            }}
          >
            {busy ? <LoaderCircle className="animate-spin" /> : <Plus />}
            {links.length ? '添加另一条关联' : '添加关联'}
          </Button>
        </div>
        {isPullRequest && (
          <p className="text-xs text-ink-subtle">
            交付 PR 打开或已合并时可提交验收。
          </p>
        )}
      </div>
    </>
  );
}
