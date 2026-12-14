'use client';

import { Bot } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { TaskTurn } from '@/lib/task-turn';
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
  turn,
  unavailable,
  onChanged,
}: {
  projectId: string | null;
  taskId: string;
  agent: TaskAgentOwner | undefined;
  turn?: TaskTurn;
  unavailable?: string;
  onChanged: (agent: TaskAgentOwner | null, turn?: TaskTurn | null) => void;
}) {
  const [agents, setAgents] = useState<AssignableAgent[] | null>(null);
  const [selection, setSelection] = useState(agent?.id ?? '');
  const [note, setNote] = useState('');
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
        if (!cancelled) {
          if (!payload?.agents) setError('无法加载 Agent，请重新打开卡片。');
          setAgents(payload?.agents ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError('无法加载 Agent，请重新打开卡片。');
          setAgents([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const selected = agents?.find((item) => item.id === selection);
  async function assign(delegate: boolean) {
    if (delegate && !selected?.canDelegate) return;
    const agentId = selection || null;
    if (!projectId || saving) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch(
        delegate ? '/api/task-turn' : '/api/task-agent',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            delegate
              ? {
                  projectId,
                  taskId,
                  reason: 'developing',
                  note: note.trim(),
                  to: {
                    kind: 'agent',
                    userId: selected?.sponsorUserId,
                    tokenId: agentId,
                  },
                  delegate: {
                    since: turn?.since ?? null,
                    agentId: agent?.id ?? null,
                  },
                }
              : { projectId, taskId, agentId },
          ),
        },
      );
      const payload = (await response.json().catch(() => null)) as {
        agent?: TaskAgentOwner | null;
        turn?: TaskTurn | null;
        error?: string;
      } | null;
      if (!response.ok || payload?.agent === undefined) {
        setError(payload?.error ?? '负责 agent 保存失败，请稍后重试。');
        return;
      }
      if (delegate && payload.turn?.tokenId !== agentId) {
        setError('轮次有变化，请刷新确认。');
        return;
      }
      onChanged(payload.agent, payload.turn);
      setNote('');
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
          <Bot aria-hidden="true" className="size-3.5" /> 委派给 Agent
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
        value={selection}
        disabled={saving || agents === null}
        onChange={(event) => {
          setSelection(event.target.value);
          setError('');
        }}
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
      {selected && !unavailable && selected.canDelegate && (
        <textarea
          aria-label="委派说明"
          placeholder="说明下一步要做什么（可选）"
          rows={2}
          maxLength={800}
          value={note}
          disabled={saving}
          onChange={(event) => setNote(event.target.value)}
          className="w-full resize-y rounded-xl border border-ink/10 bg-card p-2 text-xs"
        />
      )}
      <p className="text-[11px] leading-4 text-ink-subtle">
        {unavailable ||
          (selected && !selected.canDelegate
            ? '此 Agent 已暂停或没有有效写权限。'
            : turn?.kind === 'agent' &&
                turn.reason === 'developing' &&
                turn.tokenId
              ? agent?.runnerAttempted
                ? '本轮已停止。检查活动记录后可重新委派。'
                : `${turn.label} 待接单。需在本地启动 Agent 或 Runner。`
              : '委派会同时设置负责 Agent 和开发轮次。仅设置负责人会保留当前轮次。')}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={saving || !!unavailable || !selected?.canDelegate}
          onClick={() => void assign(true)}
        >
          委派并交接
        </Button>
        {selection !== (agent?.id ?? '') && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving || !agents}
            onClick={() => void assign(false)}
          >
            {selection ? '仅设置负责人' : '取消负责 Agent'}
          </Button>
        )}
      </div>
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
