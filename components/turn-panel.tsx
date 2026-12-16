'use client';

import { useState } from 'react';
import {
  AtSign,
  Bot,
  ChevronDown,
  ChevronRight,
  Hand,
  MessageCircleQuestion,
  LoaderCircle,
  UserRound,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { MAX_DECISION_ANSWER_LENGTH } from '@/lib/task-decision-limits';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { groupTurnQueue, waitingLabel } from '@/miniprogram/utils/turn-queue';

export { waitingLabel };
import {
  MAX_TURN_NOTE_LENGTH,
  TURN_REASON_LABELS,
  TURN_REASONS,
  type TurnReason,
} from '@/lib/task-turn';

export type ClientTurn = {
  kind: 'member' | 'agent';
  user: { id: string; login: string; name: string; avatarUrl: string | null };
  tokenId: string | null;
  agentName: string | null;
  label: string;
  reason: TurnReason;
  reasonLabel: string;
  note: string | null;
  since: number;
};

export type TurnQueueEntry = {
  project?: { id: string; name: string; slug: string };
  type: 'turn' | 'mention' | 'review' | 'resubmit';
  review?: { id: string; title: string; state: string };
  submission?: {
    id: string;
    submittedAt: number;
    agentId: string | null;
    agentName: string | null;
  };
  taskId: string;
  ref: string;
  title: string;
  status: string;
  since: number;
  turn: ClientTurn | null;
  mention: {
    id: string;
    targetKind: 'member' | 'agent';
    by: string;
    body: string | null;
  } | null;
  decision?: {
    id: string;
    question: string;
    options: string[];
    askedBy: string;
  } | null;
};

type Member = { id: string; login: string; name: string; pending?: boolean };

const reasonTone: Record<TurnReason, string> = {
  developing: 'bg-ink/[0.06] text-ink-subtle',
  awaiting_acceptance: 'bg-acid/30 text-ink',
  awaiting_decision: 'bg-[#e7b84a]/25 text-ink',
  blocked: 'bg-[#c94032]/12 text-[#9d3026]',
  awaiting_review: 'bg-child-accent/15 text-ink',
};

export function TurnChip({
  turn,
  claimed = false,
  attempted = false,
}: {
  turn: ClientTurn;
  claimed?: boolean;
  attempted?: boolean;
}) {
  const label =
    turn.kind === 'agent' &&
    turn.tokenId &&
    turn.reason === 'developing' &&
    !claimed
      ? attempted
        ? '本轮已停止'
        : '待接单'
      : turn.reasonLabel;
  return (
    <div
      className={cn(
        'mt-3 flex min-w-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium',
        reasonTone[turn.reason],
      )}
      aria-label={`轮到 ${turn.label}，${label}`}
    >
      {turn.kind === 'agent' ? (
        <Bot className="size-3 shrink-0" />
      ) : (
        <UserRound className="size-3 shrink-0" />
      )}
      <span className="truncate">
        轮到 {turn.label} · {label}
      </span>
      <span className="ml-auto shrink-0 text-[10px] opacity-70">
        {waitingLabel(turn.since)}
      </span>
    </div>
  );
}

export function TurnQueue({
  items,
  currentUserId,
  projectId,
  onOpen,
  onAnswered,
}: {
  items: TurnQueueEntry[];
  currentUserId: string | null;
  projectId?: string | null;
  onOpen: (taskId: string) => void;
  onAnswered?: (taskId: string) => void;
}) {
  if (items.length === 0)
    return (
      <section className="grid min-h-60 place-items-center rounded-[22px] border border-dashed border-ink/15 bg-card/40 p-8 text-center">
        <div>
          <Hand className="mx-auto size-6 text-ink-faint" />
          <p className="mt-3 text-sm font-semibold">现在没有在等你的卡</p>
          <p className="mt-1 text-xs text-ink-subtle">
            交给你或你的 agent 的卡、@ 你的评论会出现在这里。
          </p>
        </div>
      </section>
    );
  const groups = groupTurnQueue(items);
  const hasMultipleOpenGroups =
    groups.filter((group) => group.id !== 'agent').length > 1;
  return (
    <section
      aria-label="轮到我"
      className={cn(
        'mb-6 grid items-start gap-4',
        hasMultipleOpenGroups && 'lg:grid-cols-2',
      )}
    >
      {groups.map(({ id, label, items: cards }) => {
        const heading = (
          <>
            <span
              className={cn(
                'size-2 shrink-0 rounded-full bg-ink/35',
                id === 'decision' && 'bg-[#a97627]',
                id === 'acceptance' && 'bg-[#687d39]',
                id === 'mentions' && 'bg-[#7966a2]',
              )}
            />
            <span>{label}</span>
            <span className="rounded-md bg-ink/[0.07] px-1.5 py-0.5 text-[10px] tabular-nums text-ink-subtle">
              {cards.length}
            </span>
          </>
        );
        const list = (
          <ul className="space-y-1.5">
            {cards.map((card) => (
              <li key={card.review?.id ?? card.submission?.id ?? card.taskId}>
                <TurnQueueCard
                  card={card}
                  currentUserId={currentUserId}
                  onOpen={onOpen}
                />
                {card.decision &&
                  (card.project?.id || projectId) &&
                  onAnswered && (
                    <DecisionAnswer
                      key={card.decision.id}
                      projectId={(card.project?.id || projectId)!}
                      taskId={card.taskId}
                      decision={card.decision}
                      onAnswered={() => onAnswered(card.taskId)}
                    />
                  )}
              </li>
            ))}
          </ul>
        );
        const panelStyle =
          'min-w-0 rounded-2xl border border-ink/[0.07] bg-ink/[0.025] px-2.5 py-2';
        const headingStyle =
          'flex items-center gap-2 px-1.5 py-2 text-xs font-semibold text-ink';
        if (id === 'agent')
          return (
            <details
              key={id}
              className={cn(
                'group',
                panelStyle,
                hasMultipleOpenGroups && 'lg:col-span-2',
              )}
            >
              <summary
                className={cn(
                  headingStyle,
                  'cursor-pointer list-none [&::-webkit-details-marker]:hidden',
                )}
              >
                {heading}
                <ChevronDown
                  aria-hidden="true"
                  className="ml-auto size-4 text-ink-subtle transition-transform group-open:rotate-180"
                />
              </summary>
              {list}
            </details>
          );
        return (
          <section key={id} className={panelStyle} aria-label={label}>
            <h2 className={headingStyle}>{heading}</h2>
            {list}
          </section>
        );
      })}
    </section>
  );
}

function TurnQueueCard({
  card,
  currentUserId,
  onOpen,
}: {
  card: TurnQueueEntry & { mentionCount: number };
  currentUserId: string | null;
  onOpen: (taskId: string) => void;
}) {
  const mine =
    card.turn?.kind === 'member' && card.turn.user.id === currentUserId;
  // A decision's question is shown with its answer controls below.
  const note = card.decision ? null : card.turn?.note || card.mention?.body;
  const description =
    card.type === 'review'
      ? `阶段验收 · ${card.review?.title ?? ''}`
      : card.type === 'resubmit'
        ? `${card.submission?.agentName ? `你的 ${card.submission.agentName} 提交的` : '你提交的'}交付已变化 · 待重新提交`
        : card.type === 'mention'
          ? `${card.mention?.by || '有人'} @ 了${card.mention?.targetKind === 'agent' ? '你的 Agent' : '你'}`
          : card.turn
            ? `轮到${mine ? '你' : ` ${card.turn.label}`} · ${card.turn.reasonLabel}`
            : '轮到你';
  return (
    <button
      type="button"
      onClick={() => onOpen(card.taskId)}
      className="flex w-full min-w-0 items-start gap-2 rounded-xl border border-ink/[0.08] bg-card px-3 py-2.5 text-left hover:border-ink/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink/50"
    >
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-subtle">
          {card.project && (
            <span className="max-w-36 truncate rounded-md bg-ink/[0.06] px-1.5 py-0.5 font-medium text-ink">
              {card.project.name}
            </span>
          )}
          <span>{card.ref}</span>
          <span>{description}</span>
          {card.mentionCount > 0 &&
            (card.type === 'turn' || card.mentionCount > 1) && (
              <span
                className="inline-flex items-center gap-0.5 rounded bg-child-accent/15 px-1.5 py-0.5 font-medium"
                aria-label={`${card.mentionCount} 条提及`}
              >
                <AtSign aria-hidden="true" className="size-3" />
                {card.mentionCount}
              </span>
            )}
          {card.since > 0 && (
            <span className="ml-auto whitespace-nowrap tabular-nums">
              已等 {waitingLabel(card.since)}
            </span>
          )}
        </span>
        <span className="mt-1 block text-sm font-semibold [overflow-wrap:anywhere]">
          {card.title}
        </span>
        {note && (
          <span className="mt-1 line-clamp-2 block whitespace-pre-wrap text-xs leading-5 text-ink-subtle [overflow-wrap:anywhere]">
            {note}
          </span>
        )}
      </span>
      <ChevronRight
        aria-hidden="true"
        className="mt-4 size-4 shrink-0 text-ink-faint"
      />
    </button>
  );
}

export function DecisionAnswer({
  projectId,
  taskId,
  decision,
  onAnswered,
}: {
  projectId: string;
  taskId: string;
  decision: NonNullable<TurnQueueEntry['decision']>;
  onAnswered: () => void;
}) {
  const [reply, setReply] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function answer(value: string) {
    const text = value.trim();
    if (!text || saving) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/task-decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          taskId,
          decisionId: decision.id,
          answer: text,
        }),
      });
      if (response.ok) {
        onAnswered();
        return;
      }
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      setError(
        response.status === 409
          ? '这个问题已经被答复或取消，请刷新。'
          : payload?.error || '答复没有保存，请稍后重试。',
      );
    } catch {
      setError('答复没有保存，请稍后重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-1 space-y-2 rounded-xl border border-[#e7b84a]/40 bg-[#e7b84a]/[0.08] px-3 py-2.5">
      <p className="flex items-start gap-1.5 text-xs leading-5 text-ink">
        <MessageCircleQuestion
          aria-hidden="true"
          className="mt-0.5 size-3.5 shrink-0 text-[#a97627]"
        />
        <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
          <span className="text-ink-subtle">{decision.askedBy} 问：</span>
          {decision.question}
        </span>
      </p>
      <p className="text-[11px] leading-4 text-ink-subtle">
        选中选项或答复后交还给提问者。追问请在卡片里发评论。
      </p>
      {decision.options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {decision.options.map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void answer(option)}
              className="h-7 rounded-lg bg-card px-2.5 text-xs"
            >
              {option}
            </Button>
          ))}
        </div>
      )}
      <div className="flex gap-1.5">
        <input
          aria-label="写一句答复"
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void answer(reply);
            }
          }}
          value={reply}
          disabled={saving}
          maxLength={MAX_DECISION_ANSWER_LENGTH}
          onChange={(event) => setReply(event.target.value)}
          placeholder={
            decision.options.length ? '或者写一句答复' : '写一句答复'
          }
          className="h-7 min-w-0 flex-1 rounded-lg border border-ink/10 bg-card px-2 text-xs"
        />
        <Button
          type="button"
          onClick={() => void answer(reply)}
          size="sm"
          disabled={saving || !reply.trim()}
          className="h-7 rounded-lg bg-ink px-2.5 text-xs text-background"
        >
          {saving ? <LoaderCircle className="animate-spin" /> : '答复并继续'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

type TargetValue = string; // "member:<id>" | "agent:<id>" | "none"

function targetOf(turn: ClientTurn | null | undefined): TargetValue {
  if (!turn) return 'none';
  return `${turn.kind}:${turn.user.id}`;
}

const unconfirmedTurn = '无法确认轮次是否已保存。请刷新卡片后重试。';

async function turnSaveError(response: Response) {
  if (response.status >= 500) return unconfirmedTurn;
  if (response.status === 401 || response.status === 403)
    return '没有修改轮次的权限，或登录已过期。请刷新后重试。';
  const payload = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  switch (payload?.error) {
    case 'Target is not a project member or agent':
      return '所选成员或 Agent 不再是项目成员。请刷新并重新选择。';
    case 'Task was not found or is archived':
      return '找不到这张卡片，或卡片已归档。';
    case 'Invalid turn':
      return '轮次选项或交接说明无效，请检查后重试。';
    default:
      return typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error
        : '轮次保存失败，请稍后重试。';
  }
}

export function TurnEditor({
  projectId,
  taskId,
  turn,
  members,
  onChanged,
}: {
  projectId: string | null;
  taskId: string;
  turn: ClientTurn | null | undefined;
  members: Member[];
  onChanged: (turn: ClientTurn | null) => void;
}) {
  const [target, setTarget] = useState<TargetValue>(targetOf(turn));
  const [reason, setReason] = useState<TurnReason>(
    turn?.reason ?? 'developing',
  );
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const active = members.filter((member) => !member.pending);

  async function submit() {
    if (!projectId || saving) return;
    setSaving(true);
    setError('');
    try {
      const [kind, userId] = target.split(':');
      const keepsSpecificAgent =
        kind === 'agent' &&
        turn?.kind === 'agent' &&
        turn.user.id === userId &&
        turn.tokenId;
      const response = await fetch('/api/task-turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          taskId,
          to:
            target === 'none'
              ? null
              : {
                  kind,
                  userId,
                  tokenId: keepsSpecificAgent ? turn.tokenId : undefined,
                },
          reason,
          note: note.trim() || undefined,
        }),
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
      onChanged(payload.turn);
    } catch {
      setError(unconfirmedTurn);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="space-y-2.5 rounded-2xl border border-ink/10 bg-canvas p-3"
      aria-labelledby="task-turn-title"
    >
      <div className="flex items-center justify-between gap-2">
        <Label id="task-turn-title">轮到谁</Label>
        {turn ? (
          <output className="truncate text-[11px] text-ink-subtle">
            {turn.label} · {turn.reasonLabel} · 已等 {waitingLabel(turn.since)}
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
          onChange={(event) => setTarget(event.target.value)}
          className="h-9 min-w-0 rounded-xl border border-ink/10 bg-card px-2 text-xs"
        >
          {/* An open card always has a next step; there is no "nobody". */}
          <option value="none" disabled>
            选择交给谁
          </option>
          {active.map((member) => (
            <option key={`m-${member.id}`} value={`member:${member.id}`}>
              {member.name}
            </option>
          ))}
          {active.map((member) => (
            <option key={`a-${member.id}`} value={`agent:${member.id}`}>
              {member.name} 的 agent
            </option>
          ))}
        </select>
        <select
          aria-label="原因"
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
      {error && (
        <p
          role="alert"
          className="rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        disabled={saving || !projectId || target === 'none'}
        onClick={() => void submit()}
        className="w-full rounded-xl bg-ink text-background"
      >
        {saving ? <LoaderCircle className="animate-spin" /> : <Hand />}
        {saving ? '保存中…' : turn ? '交出' : '保存轮次'}
      </Button>
    </section>
  );
}
