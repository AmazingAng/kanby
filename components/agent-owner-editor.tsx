'use client';

import { Bot } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Label } from '@/components/ui/label';
import type { AssignableAgent } from '@/lib/task-agent-assign';
import type { TaskAgentOwner } from '@/lib/task-agent-owner';

export function agentOwnerHint(agent: TaskAgentOwner) {
  if (agent.status === 'paused') return '已暂停';
  if (!agent.available) return '暂不可用';
  return null;
}

/** The card's responsible agent: shown first, reassignable by any member. */
export function AgentOwnerEditor({
  projectId,
  taskId,
  agent,
  onChanged,
}: {
  projectId: string | null;
  taskId: string;
  agent: TaskAgentOwner | undefined;
  onChanged: (agent: TaskAgentOwner | null) => void;
}) {
  const [agents, setAgents] = useState<AssignableAgent[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    fetch(`/api/task-agent?projectId=${encodeURIComponent(projectId)}`)
      .then(
        (response) =>
          (response.ok ? response.json() : null) as Promise<{
            agents?: AssignableAgent[];
          } | null>,
      )
      .then((payload) => {
        if (!cancelled) setAgents(payload?.agents ?? []);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  async function assign(agentId: string | null) {
    if (!projectId || saving) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/task-agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, taskId, agentId }),
      });
      const payload = (await response.json().catch(() => null)) as {
        agent?: TaskAgentOwner | null;
        error?: string;
      } | null;
      if (!response.ok || payload?.agent === undefined) {
        setError(payload?.error ?? '负责 agent 保存失败，请稍后重试。');
        return;
      }
      onChanged(payload.agent);
    } catch {
      setError('负责 agent 保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  const hint = agent ? agentOwnerHint(agent) : null;
  // Keep the current owner selectable even when it is not in the list.
  const options =
    agent && agents && !agents.some((item) => item.id === agent.id)
      ? [
          {
            id: agent.id,
            label: agent.label,
            status: 'paused' as const,
            name: agent.name,
            sponsorUserId: agent.sponsorUserId,
          },
          ...agents,
        ]
      : (agents ?? []);

  return (
    <section
      className="space-y-2 rounded-2xl border border-ink/10 bg-canvas p-3"
      aria-labelledby="task-agent-owner-title"
    >
      <div className="flex items-center justify-between gap-2">
        <Label
          id="task-agent-owner-title"
          className="flex items-center gap-1.5"
        >
          <Bot aria-hidden="true" className="size-3.5" /> 负责 agent
        </Label>
        {agent ? (
          <output className="truncate text-[11px] text-ink-subtle">
            {agent.label}
            {hint ? ` · ${hint}` : ''}
          </output>
        ) : (
          <span className="text-[11px] text-ink-faint">无</span>
        )}
      </div>
      <select
        aria-label="负责 agent"
        value={agent?.id ?? ''}
        disabled={saving || agents === null}
        onChange={(event) => void assign(event.target.value || null)}
        className="h-9 w-full min-w-0 rounded-xl border border-ink/10 bg-card px-2 text-xs disabled:opacity-50"
      >
        <option value="">无（agent 认领后自动负责）</option>
        {options.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
            {item.status === 'paused' ? '（已暂停）' : ''}
          </option>
        ))}
      </select>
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
