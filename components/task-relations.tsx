'use client';
import { useState } from 'react';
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

export function WorkBadges({ task }: { task: WorkFields }) {
  return (
    <>
      {task.priority && (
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
      {task.workType && task.workType !== 'task' && (
        <span className="inline-flex items-center gap-1 rounded-md bg-ink/5 px-1.5 py-0.5 text-[11px] font-medium">
          {task.workType === 'bug' && <Bug className="size-3" />}
          {typeNames[task.workType]}
        </span>
      )}
    </>
  );
}

// Project one level of child work only. A direct edge takes precedence over
// the same card discovered through one or more batches.
function linkedCards<T extends Card>(task: T, cards: T[]) {
  const byId = new Map(cards.map((t) => [t.id, t]));
  const rows = new Map<
    string,
    { card: T; kind: keyof typeof names; via?: T[] }
  >();
  const children = cards.filter((t) => t.parent?.id === task.id);
  const family = new Set([task.id, ...children.map((t) => t.id)]);
  for (const link of task.relations ?? []) {
    const card = byId.get(link.id);
    if (card) rows.set(card.id, { card, kind: link.kind });
  }
  for (const link of task.relations ?? []) {
    const parent = byId.get(link.id)?.parent;
    const card = parent && byId.get(parent.id);
    if (
      card &&
      !family.has(card.id) &&
      !rows.has(card.id) &&
      task.parent?.id !== card.id
    )
      rows.set(card.id, { card, kind: 'feature' });
  }
  for (const child of children) {
    for (const link of child.relations ?? []) {
      const card = byId.get(link.id);
      if (!card || family.has(card.id)) continue;
      const row = rows.get(card.id) ?? { card, kind: 'via' as const, via: [] };
      (row.via ??= []).push(child);
      rows.set(card.id, row);
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      Number(a.card.status === 'shipped') -
        Number(b.card.status === 'shipped') ||
      (a.card.priority ?? 'Z').localeCompare(b.card.priority ?? 'Z') ||
      (a.card.number ?? 0) - (b.card.number ?? 0),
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
}: {
  task: T;
  cards: T[];
  onOpen: (card: T) => void;
  onSave: (a: WorkAction) => Promise<void>;
}) {
  const [mode, setMode] = useState<'bug' | 'improvement' | 'link' | null>(null);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [priority, setPriority] = useState<Priority | null>(null);
  const [kind, setKind] = useState<RelationKind>('related');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'bug' | 'improvement'>('all');
  const expected = {
    workType: task.workType ?? 'task',
    priority: task.priority ?? null,
  };
  const rows = linkedCards(task, cards);
  const open = rows.filter(
    ({ card, kind }) =>
      kind !== 'feature' &&
      kind !== 'fixes' &&
      card.status !== 'shipped' &&
      card.parent?.id !== task.id,
  );
  const bugs = open.filter((r) => r.card.workType === 'bug');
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
  function start(next: typeof mode) {
    setMode(mode === next ? null : next);
    setError('');
    setTitle('');
    setQuery('');
    setPriority(null);
    setKind('related');
    setNote(followUpNote(task, next === 'bug'));
  }
  async function save(input: WorkAction) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onSave(input);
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
                    ? '待修复 ' + bugs.length
                    : '待改进 ' +
                      open.filter((r) => r.card.workType === 'improvement')
                        .length}
              </button>
            ))}
            {priorities.map((p) => {
              const count = open.filter((r) => r.card.priority === p).length;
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
                        [...via]
                          .sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
                          .map(ref)
                          .join('、')}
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
            <>
              <input
                aria-label="新卡标题"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.preventDefault();
                }}
                className={controls + ' w-full'}
                maxLength={160}
                placeholder={mode === 'bug' ? '简述遇到的问题' : '简述改进目标'}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
              <textarea
                aria-label="新卡描述"
                className={controls + ' w-full leading-5'}
                rows={6}
                maxLength={2000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              <div className="flex flex-wrap justify-between gap-2">
                <select
                  className={controls}
                  value={priority ?? ''}
                  aria-label="新卡优先级"
                  onChange={(e) =>
                    setPriority((e.target.value || null) as Priority | null)
                  }
                >
                  {options}
                </select>
                <button
                  type="button"
                  className="rounded-lg bg-ink px-3 py-2 text-xs font-medium text-background disabled:opacity-50"
                  disabled={busy || !title.trim()}
                  onClick={() =>
                    void save({
                      action: 'create',
                      title: title.trim(),
                      note,
                      workType: mode,
                      priority,
                      relation: {
                        target: task.id,
                        kind: mode === 'bug' ? 'fixes' : 'related',
                      },
                    })
                  }
                >
                  创建并打开
                </button>
              </div>
            </>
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
