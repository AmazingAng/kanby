'use client';
import { relatedWork } from '@/lib/related-work';
import { editDraft } from '@/lib/related-drafts';
import { useState, useReducer } from 'react';
import { ArrowUpRight, Bug, Link2, Plus, X } from 'lucide-react';
import {
  priorities,
  typeNames,
  workTypes,
  type WorkFields,
  type WorkType,
  type Priority,
  type RelationKind,
  type CardLink,
} from '@/lib/task-relation-row';

type Card = WorkFields & {
  id: string;
  number?: number;
  title: string;
  status: string;
  parent?: { id: string };
  githubLinks?: {
    url: string;
    kind: string;
    deliveryRole?: string;
    headSha?: string;
    state?: string;
  }[];
};
type Classification = { workType: WorkType; priority: Priority | null };
type Relation = { target: string; kind: RelationKind };
export type WorkAction =
  | ({ action: 'classify'; expected: Classification } & Classification)
  | { action: 'relate'; relation: Relation; remove: boolean }
  | ({
      action: 'create';
      idempotencyKey: string;
      title: string;
      note: string;
      relation: Relation;
    } & Classification);

const names = {
  fixes: '修复',
  fixedBy: '修复卡',
  related: '关联',
  feature: '所属功能',
  via: '子卡关联',
};
const controls =
  'min-w-0 rounded-lg border border-ink/15 bg-card px-2 py-2 text-xs text-ink';
const button =
  'inline-flex items-center justify-center gap-1 rounded-lg border border-ink/10 bg-card px-2.5 py-2 text-xs font-medium hover:bg-ink/5 disabled:opacity-50';
const ref = (t: Card) => (t.number ? 'KANBY-' + t.number : t.id.slice(0, 8));

/**
 * Priority and type badges. With `exceptionsOnly` (the board card face),
 * only P0/P1 and Bug are worth a badge.
 */
export function WorkBadges({
  task,
  exceptionsOnly = false,
}: {
  task: WorkFields;
  exceptionsOnly?: boolean;
}) {
  const urgent = task.priority === 'P0' || task.priority === 'P1';
  const showPriority = task.priority && (!exceptionsOnly || urgent);
  const showType =
    task.workType &&
    task.workType !== 'task' &&
    (!exceptionsOnly || task.workType === 'bug');
  return (
    <>
      {showPriority && (
        <span
          className={
            'rounded-md px-1.5 py-0.5 text-[10px] font-bold ' +
            (task.priority === 'P0' || task.priority === 'P1'
              ? 'bg-destructive/10 text-destructive'
              : 'bg-ink/5 text-ink-subtle')
          }
        >
          {task.priority}
        </span>
      )}
      {showType && task.workType && (
        <span className="inline-flex items-center gap-1 rounded-md bg-ink/5 px-1.5 py-0.5 text-[11px] font-medium">
          {task.workType === 'bug' && <Bug className="size-3" />}
          {typeNames[task.workType]}
        </span>
      )}
    </>
  );
}

function followUpNote(task: Card, bug: boolean) {
  const prs =
    task.githubLinks
      ?.filter((p) => p.kind === 'pull_request')
      .slice(0, 3)
      .map((p) =>
        [
          p.deliveryRole === 'reference' ? '参考 PR' : '交付 PR',
          p.url,
          p.state,
          p.headSha,
        ]
          .filter(Boolean)
          .join(' '),
      ) ?? [];
  return [
    `来源 ${ref(task)} · ${task.title}`,
    ...prs,
    '',
    bug
      ? '受影响版本或环境\n\n复现步骤\n\n实际结果\n\n预期结果\n\n回归验证'
      : '改进目标\n\n验收方式',
  ].join('\n');
}

export function TaskRelationsPanel<T extends Card>({
  task,
  cards,
  onOpen,
  onSave,
  classify = true,
}: {
  task: T;
  cards: T[];
  onOpen: (card: T) => void;
  onSave: (a: WorkAction, openCreated?: boolean) => Promise<void>;
  /** Show the card's own type and priority here. */
  classify?: boolean;
}) {
  const [mode, setMode] = useState<'bug' | 'improvement' | 'link' | null>(null);
  const [drafts, dispatch] = useReducer(editDraft, {});
  const draft = mode && mode !== 'link' ? drafts[mode] : undefined;
  const otherDraft = drafts[mode === 'bug' ? 'improvement' : 'bug'];
  const [kind, setKind] = useState<RelationKind>('related');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'bug' | 'improvement'>('all');
  const expected = {
    workType: task.workType ?? 'task',
    priority: task.priority ?? null,
  };
  const { rows, open, quality } = relatedWork(task, cards);
  const linkedIds = new Set(task.relations?.map((link) => link.id));
  const candidates =
    mode === 'link'
      ? cards.filter(
          (t) =>
            t.id !== task.id &&
            !linkedIds.has(t.id) &&
            (ref(t) + ' ' + t.title)
              .toLowerCase()
              .includes(query.trim().toLowerCase()),
        )
      : [];
  const visible = rows.filter(
    (row) =>
      filter === 'all' || (open.includes(row) && row.card.workType === filter),
  );
  function start(next: NonNullable<typeof mode>) {
    setMode(mode === next ? null : next);
    setError('');
    setQuery('');
    setKind('related');
    if (next !== 'link' && !drafts[next])
      dispatch({
        mode: next,
        start: {
          title: '',
          note: followUpNote(task, next === 'bug'),
          priority: null,
          idempotencyKey: crypto.randomUUID(),
        },
      });
  }
  async function save(input: WorkAction) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onSave(input, !otherDraft);
      if (input.action === 'create' && mode && mode !== 'link')
        dispatch({ mode, clear: true });
      if (input.action !== 'classify') {
        setMode(null);
        setFilter('all');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试。');
    } finally {
      setBusy(false);
    }
  }
  function change(link: CardLink) {
    if (link.kind === 'fixedBy') return;
    void save({
      action: 'relate',
      relation: { target: link.id, kind: link.kind },
      remove: true,
    });
  }
  const options = (
    <>
      <option value="">未定优先级</option>
      {priorities.map((p) => (
        <option key={p}>{p}</option>
      ))}
    </>
  );
  return (
    <section
      className="min-w-0 space-y-3 rounded-2xl border border-ink/10 bg-canvas p-4 text-ink"
      aria-label="分类与关联工作"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Link2 className="size-4" />
          关联工作{' '}
          <span className="text-xs text-ink-subtle">{rows.length}</span>
        </h3>
        {classify && (
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-ink-subtle">本卡</span>
            <select
              className={controls}
              aria-label="当前任务类型"
              disabled={busy}
              value={expected.workType}
              onChange={(e) =>
                void save({
                  action: 'classify',
                  expected,
                  ...expected,
                  workType: e.target.value as WorkType,
                })
              }
            >
              {workTypes.map((t) => (
                <option key={t} value={t}>
                  {typeNames[t]}
                </option>
              ))}
            </select>
            <select
              className={controls}
              aria-label="当前任务优先级"
              disabled={busy}
              value={expected.priority ?? ''}
              onChange={(e) =>
                void save({
                  action: 'classify',
                  expected,
                  ...expected,
                  priority: (e.target.value || null) as Priority | null,
                })
              }
            >
              {options}
            </select>
          </div>
        )}
      </div>
      {rows.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-1 text-[11px] font-medium">
            {(['all', 'bug', 'improvement'] as const).map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                className="rounded-full px-2 py-1 text-ink-subtle aria-pressed:bg-ink aria-pressed:text-background"
                onClick={() => setFilter(f)}
              >
                {f === 'all'
                  ? '全部'
                  : f === 'bug'
                    ? '待修复 ' + quality.bugs
                    : '待改进 ' + quality.improvements}
              </button>
            ))}
            {priorities.map((p) => {
              const count = quality.priorities[p];
              return count ? (
                <span key={p} className="ml-1 text-ink-subtle">
                  {p + ' · ' + count}
                </span>
              ) : null;
            })}
          </div>
          <div className="max-h-60 divide-y divide-ink/5 overflow-y-auto rounded-xl bg-card">
            {visible.map(({ card, kind, via }) => (
              <div
                key={card.id}
                className="flex min-w-0 items-center gap-1 px-2"
              >
                <button
                  type="button"
                  className="group min-w-0 flex-1 px-1 py-2.5 text-left"
                  onClick={() => onOpen(card)}
                >
                  <span className="flex flex-wrap items-center gap-1.5 text-[10px] text-ink-subtle">
                    <span>{names[kind]}</span>
                    <span>{ref(card)}</span>
                    <WorkBadges task={card} />
                    <span>
                      {card.status === 'shipped'
                        ? '已完成'
                        : card.status === 'building'
                          ? '进行中'
                          : '待开始'}
                    </span>
                  </span>
                  <span className="mt-1 flex items-center gap-1 text-xs font-medium">
                    <span className="truncate group-hover:underline">
                      {card.title}
                    </span>
                    <ArrowUpRight className="size-3 shrink-0" />
                  </span>
                  {via && (
                    <span className="mt-1 block break-words text-[11px] text-ink-subtle">
                      {'涉及 ' +
                        via.map((origin) => ref(origin.card)).join('、')}
                    </span>
                  )}
                </button>
                {(kind === 'fixes' || kind === 'related') && (
                  <button
                    type="button"
                    className="rounded-lg p-2 text-ink-subtle hover:bg-ink/5"
                    aria-label={'解除与 ' + ref(card) + ' 的关系'}
                    title="解除关系，保留卡片"
                    disabled={busy}
                    onClick={() => change({ id: card.id, kind })}
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
            ))}
            {!visible.length && (
              <p className="p-3 text-xs text-ink-subtle">
                没有符合条件的关联工作。
              </p>
            )}
          </div>
        </>
      )}
      <div className="flex flex-wrap gap-1.5">
        {(
          [
            ['bug', '报告 Bug'],
            ['improvement', '创建改进'],
            ['link', '关联已有'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={button + ' aria-pressed:border-ink/50'}
            aria-pressed={mode === key}
            disabled={busy}
            onClick={() => start(key)}
          >
            {key === 'bug' ? (
              <Bug className="size-3.5" />
            ) : key === 'link' ? (
              <Link2 className="size-3.5" />
            ) : (
              <Plus className="size-3.5" />
            )}
            {label}
          </button>
        ))}
      </div>
      {mode && (
        <div className="space-y-2 border-t border-ink/10 pt-3">
          <p className="text-xs leading-5 text-ink-subtle">
            {mode === 'link'
              ? '关联不会阻塞开发，也不会改变验收进度。'
              : '创建独立卡片，保留原卡状态和子任务进度。'}
          </p>
          {mode === 'link' ? (
            <>
              <div className="flex gap-2">
                <select
                  aria-label="关系类型"
                  className={controls}
                  value={kind}
                  onChange={(e) => setKind(e.target.value as RelationKind)}
                >
                  <option value="related">关联</option>
                  <option value="fixes">本卡修复</option>
                </select>
                <input
                  aria-label="查找关联卡片"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.preventDefault();
                  }}
                  className={controls + ' flex-1'}
                  placeholder="输入编号或标题"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="max-h-44 overflow-y-auto rounded-lg bg-card">
                {candidates.slice(0, 30).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void save({
                        action: 'relate',
                        relation: { kind, target: c.id },
                        remove: false,
                      })
                    }
                    className="block w-full truncate px-3 py-2 text-left text-xs hover:bg-ink/5"
                  >
                    {ref(c)} · {c.title}
                  </button>
                ))}
                {!candidates.length && (
                  <p className="p-3 text-xs text-ink-subtle">
                    没有可关联的卡片
                  </p>
                )}
              </div>
            </>
          ) : (
            draft && (
              <>
                <input
                  disabled={busy}
                  aria-label="新卡标题"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.preventDefault();
                  }}
                  className={controls + ' w-full'}
                  maxLength={160}
                  placeholder={
                    mode === 'bug' ? '简述遇到的问题' : '简述改进目标'
                  }
                  value={draft.title}
                  onChange={(e) =>
                    dispatch({ mode, update: { title: e.target.value } })
                  }
                />
                <textarea
                  disabled={busy}
                  aria-label="新卡描述"
                  className={controls + ' w-full leading-5'}
                  rows={6}
                  maxLength={2000}
                  value={draft.note}
                  onChange={(e) =>
                    dispatch({ mode, update: { note: e.target.value } })
                  }
                />
                <div className="flex flex-wrap justify-between gap-2">
                  <select
                    className={controls}
                    disabled={busy}
                    value={draft.priority ?? ''}
                    aria-label="新卡优先级"
                    onChange={(e) =>
                      dispatch({
                        mode,
                        update: {
                          priority: (e.target.value || null) as Priority | null,
                        },
                      })
                    }
                  >
                    {options}
                  </select>
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm('丢弃当前草稿？')) {
                        dispatch({ mode, clear: true });
                        setMode(null);
                        setError('');
                      }
                    }}
                  >
                    丢弃草稿
                  </button>
                  <button
                    type="button"
                    className="rounded-lg bg-ink px-3 py-2 text-xs font-medium text-background disabled:opacity-50"
                    disabled={busy || !draft.title.trim()}
                    onClick={() =>
                      void save({
                        action: 'create',
                        ...draft,
                        title: draft.title.trim(),
                        workType: mode,
                        relation: {
                          target: task.id,
                          kind: mode === 'bug' ? 'fixes' : 'related',
                        },
                      })
                    }
                  >
                    {otherDraft ? '创建并保留另一份草稿' : '创建并打开'}
                  </button>
                </div>
              </>
            )
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

/** The card's own type and priority, for the card's property row. */
export function WorkClassifier({
  task,
  onSave,
}: {
  task: WorkFields;
  onSave: (a: WorkAction) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const expected = {
    workType: task.workType ?? 'task',
    priority: task.priority ?? null,
  };
  async function save(change: Partial<Classification>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onSave({ action: 'classify', expected, ...expected, ...change });
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试。');
    } finally {
      setBusy(false);
    }
  }
  const chip =
    'h-8 min-w-0 rounded-full border border-ink/10 bg-canvas px-2.5 text-xs text-ink disabled:opacity-50';
  return (
    <>
      <select
        className={chip}
        aria-label="当前任务优先级"
        disabled={busy}
        value={expected.priority ?? ''}
        onChange={(e) =>
          void save({ priority: (e.target.value || null) as Priority | null })
        }
      >
        <option value="">未定优先级</option>
        {priorities.map((p) => (
          <option key={p}>{p}</option>
        ))}
      </select>
      <select
        className={chip}
        aria-label="当前任务类型"
        disabled={busy}
        value={expected.workType}
        onChange={(e) => void save({ workType: e.target.value as WorkType })}
      >
        {workTypes.map((t) => (
          <option key={t} value={t}>
            {typeNames[t]}
          </option>
        ))}
      </select>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </>
  );
}
