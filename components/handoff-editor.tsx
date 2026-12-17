'use client';

import { Hand, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';

import { agentOwnerHint } from '@/components/agent-owner-editor';
import {
  turnSaveError,
  unconfirmedTurn,
  waitingLabel,
  type ClientTurn,
} from '@/components/turn-panel';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { AssignableAgent } from '@/lib/task-agent-assign';
import type { TaskAgentOwner } from '@/lib/task-agent-owner';
import {
  MAX_TURN_NOTE_LENGTH,
  TURN_REASON_LABELS,
  TURN_REASONS,
  type TurnReason,
} from '@/lib/task-turn';

type Member = { id: string; name: string; pending?: boolean };

/**
 * "member:<userId>", "token:<agentId>" or, only to keep showing a turn given
 * to any of a member's agents, "agent:<userId>".
 */
export function handoffTarget(turn: ClientTurn | null | undefined) {
  if (!turn) return 'none';
  if (turn.kind === 'agent' && turn.tokenId) return `token:${turn.tokenId}`;
  return `${turn.kind}:${turn.user.id}`;
}

/**
 * One place to say who has the next step: a member, or a specific agent.
 * Handing development to an agent also makes it the card's responsible agent
 * (the server's delegation rules apply); anything else only moves the turn.
 */
export function HandoffEditor({
  projectId,
  taskId,
  turn,
  agent,
  members,
  shipped,
  delegationBlocked,
  onChanged,
}: {
  projectId: string | null;
  taskId: string;
  turn: ClientTurn | null | undefined;
  agent: TaskAgentOwner | undefined;
  members: Member[];
  shipped: boolean;
  /** Why an agent cannot be delegated right now, if it cannot. */
  delegationBlocked?: string;
  onChanged: (change: {
    turn?: ClientTurn | null;
    agent?: TaskAgentOwner | null;
  }) => void;
}) {
  const [agents, setAgents] = useState<AssignableAgent[] | null>(null);
  const [target, setTarget] = useState(handoffTarget(turn));
  const [reason, setReason] = useState<TurnReason>(
    turn?.reason ?? 'developing',
  );
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const active = members.filter((member) => !member.pending);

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
        if (cancelled) return;
        if (!payload?.agents) setError('无法加载 Agent，请重新打开卡片。');
        setAgents(payload?.agents ?? []);
      })
      .catch(() => {
        if (cancelled) return;
        setError('无法加载 Agent，请重新打开卡片。');
        setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Keep the current responsible agent and turn agent selectable even when
  // they are no longer in the assignable list.
  const agentOptions: AssignableAgent[] = [...(agents ?? [])];
  for (const extra of [
    agent && {
      id: agent.id,
      label: agent.label,
      name: agent.name,
      sponsorUserId: agent.sponsorUserId,
    },
    turn?.kind === 'agent' &&
      turn.tokenId && {
        id: turn.tokenId,
        label: turn.label,
        name: turn.agentName ?? turn.label,
        sponsorUserId: turn.user.id,
      },
  ])
    if (extra && !agentOptions.some((item) => item.id === extra.id))
      // Not in the loaded list: no longer assignable. Unknown until it loads.
      agentOptions.push({
        ...extra,
        status: agents === null ? 'active' : 'paused',
        canDelegate: false,
      });
  const [kind, id] = target.split(':') as [string, string | undefined];
  const selectedAgent =
    kind === 'token' ? agentOptions.find((item) => item.id === id) : undefined;
  // Development handed to a specific agent is a delegation: it also makes the
  // agent responsible for the card.
  const delegates =
    kind === 'token' &&
    reason === 'developing' &&
    !shipped &&
    !delegationBlocked &&
    Boolean(selectedAgent?.canDelegate);
  const unchanged =
    target === handoffTarget(turn) && reason === turn?.reason && !note.trim();

  async function post(url: string, body: Record<string, unknown>) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, taskId, ...body }),
    });
    return response;
  }

  async function submit() {
    if (!projectId || saving || target === 'none') return;
    setSaving(true);
    setError('');
    try {
      if (delegates) {
        const response = await post('/api/task-turn', {
          reason: 'developing',
          note: note.trim(),
          to: {
            kind: 'agent',
            userId: selectedAgent?.sponsorUserId,
            tokenId: id,
          },
          delegate: { since: turn?.since ?? null, agentId: agent?.id ?? null },
        });
        const payload = (await response.json().catch(() => null)) as {
          agent?: TaskAgentOwner | null;
          turn?: ClientTurn | null;
          error?: string;
        } | null;
        if (!response.ok || payload?.agent === undefined) {
          setError(payload?.error ?? '交给 agent 失败，请稍后重试。');
          return;
        }
        if (payload.turn?.tokenId !== id) {
          setError('轮次有变化，请刷新确认。');
          return;
        }
        setNote('');
        onChanged({ agent: payload.agent, turn: payload.turn });
        return;
      }
      const response = await post('/api/task-turn', {
        to:
          kind === 'token'
            ? {
                kind: 'agent',
                userId: selectedAgent?.sponsorUserId,
                tokenId: id,
              }
            : { kind, userId: id },
        reason,
        note: note.trim() || undefined,
      });
      if (!response.ok) {
        setError(await turnSaveError(response));
        return;
      }
      const payload = (await response.json()) as { turn?: ClientTurn | null };
      if (payload.turn === undefined) {
        setError(unconfirmedTurn);
        return;
      }
      setNote('');
      onChanged({ turn: payload.turn });
    } catch {
      setError(unconfirmedTurn);
    } finally {
      setSaving(false);
    }
  }

  async function setResponsible(agentId: string | null) {
    if (!projectId || saving) return;
    setSaving(true);
    setError('');
    try {
      const response = await post('/api/task-agent', { agentId });
      const payload = (await response.json().catch(() => null)) as {
        agent?: TaskAgentOwner | null;
        error?: string;
      } | null;
      if (!response.ok || payload?.agent === undefined) {
        setError(payload?.error ?? '负责 agent 保存失败，请稍后重试。');
        return;
      }
      onChanged({ agent: payload.agent });
    } catch {
      setError('负责 agent 保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  const hint = agent ? agentOwnerHint(agent) : null;
  return (
    <section className="space-y-2.5" aria-labelledby="task-handoff-title">
      <div className="flex items-center justify-between gap-2">
        <Label id="task-handoff-title">交给谁</Label>
        {turn ? (
          <output className="truncate text-[11px] text-ink-subtle">
            现在：{turn.label} · {turn.reasonLabel} · 已等{' '}
            {waitingLabel(turn.since)}
          </output>
        ) : (
          <span className="text-[11px] text-ink-faint">暂无</span>
        )}
      </div>
      {turn?.note && (
        <p className="whitespace-pre-wrap break-words rounded-xl bg-card px-3 py-2 text-[11px] leading-5 text-ink-subtle">
          {turn.note}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <select
          aria-label="交给"
          value={target}
          disabled={saving}
          onChange={(event) => {
            setTarget(event.target.value);
            setError('');
          }}
          className="h-9 min-w-0 rounded-xl border border-ink/10 bg-card px-2 text-xs"
        >
          {/* An open card always has a next step; there is no "nobody". */}
          <option value="none" disabled>
            选择交给谁
          </option>
          <optgroup label="成员">
            {active.map((member) => (
              <option key={`m-${member.id}`} value={`member:${member.id}`}>
                {member.name}
              </option>
            ))}
          </optgroup>
          {(agentOptions.length > 0 || kind === 'agent') && (
            <optgroup label="Agent">
              {agentOptions.map((item) => (
                <option key={`t-${item.id}`} value={`token:${item.id}`}>
                  {item.label}
                  {item.status === 'paused' ? '（已暂停）' : ''}
                </option>
              ))}
              {kind === 'agent' && turn?.kind === 'agent' && (
                <option value={`agent:${turn.user.id}`}>{turn.label}</option>
              )}
            </optgroup>
          )}
        </select>
        <select
          aria-label="要做什么"
          value={reason}
          disabled={saving || target === 'none'}
          onChange={(event) => setReason(event.target.value as TurnReason)}
          className="h-9 min-w-0 rounded-xl border border-ink/10 bg-card px-2 text-xs disabled:opacity-50"
        >
          {TURN_REASONS.map((value) => (
            <option key={value} value={value}>
              {TURN_REASON_LABELS[value]}
            </option>
          ))}
        </select>
      </div>
      <Textarea
        aria-label="交接说明"
        value={note}
        disabled={saving}
        onChange={(event) => setNote(event.target.value)}
        maxLength={MAX_TURN_NOTE_LENGTH}
        placeholder="要对方看什么、做什么（可选）"
        className="min-h-14 resize-none rounded-xl border-ink/15 bg-card px-3 py-2 text-xs focus-visible:ring-0"
      />
      <p className="text-[11px] leading-4 text-ink-subtle">
        {kind === 'token' && reason === 'developing'
          ? delegates
            ? '交给 agent 开发时，它也会成为这张卡的负责 agent。'
            : agents === null
              ? '正在加载 Agent…'
              : delegationBlocked ||
                (shipped
                  ? '已完成的卡只会移交轮次。'
                  : '这个 agent 已暂停或没有写权限，只会移交轮次。')
          : agent
            ? `负责 agent：${agent.label}${hint ? ` · ${hint}` : ''}`
            : '负责 agent：无（agent 认领后自动负责）'}
      </p>
      {error && (
        <p
          role="alert"
          className="rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={saving || !projectId || target === 'none' || unchanged}
          onClick={() => void submit()}
          className="rounded-xl bg-ink text-background"
        >
          {saving ? <LoaderCircle className="animate-spin" /> : <Hand />}
          {saving ? '保存中…' : '交出'}
        </Button>
        {!shipped &&
          kind === 'token' &&
          id !== agent?.id &&
          selectedAgent?.status === 'active' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void setResponsible(id ?? null)}
            >
              只设为负责 agent
            </Button>
          )}
        {!shipped && agent && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => void setResponsible(null)}
          >
            取消负责 agent
          </Button>
        )}
      </div>
    </section>
  );
}
