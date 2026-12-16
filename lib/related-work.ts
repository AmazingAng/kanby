import type { CardLink, WorkFields } from '@/lib/task-relation-row';

export type RelatedCard = WorkFields & {
  id: string;
  number?: number;
  status: string;
  parent?: { id: string };
};
type Row<T> = {
  card: T;
  kind: CardLink['kind'] | 'feature' | 'via';
  via?: { card: T; kind: CardLink['kind'] }[];
};

// One level only. A direct edge controls the label, but every child edge
// retains its direction when deciding whether this is outstanding work.
export function relatedWork<T extends RelatedCard>(
  task: RelatedCard,
  cards: T[],
) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const rows = new Map<string, Row<T>>();
  const children = cards
    .filter((card) => card.parent?.id === task.id)
    .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  const family = new Set([task.id, ...children.map((card) => card.id)]);
  for (const link of task.relations ?? []) {
    const card = byId.get(link.id);
    if (!card) continue;
    rows.set(card.id, { card, kind: link.kind });
    const parent = card.parent && byId.get(card.parent.id);
    if (
      parent &&
      !family.has(parent.id) &&
      !rows.has(parent.id) &&
      parent.id !== task.parent?.id
    )
      rows.set(parent.id, { card: parent, kind: 'feature' });
  }
  for (const child of children) {
    for (const link of child.relations ?? []) {
      const card = byId.get(link.id);
      if (!card || family.has(card.id)) continue;
      const row: Row<T> = rows.get(card.id) ?? { card, kind: 'via' };
      (row.via ??= []).push({ card: child, kind: link.kind });
      rows.set(card.id, row);
    }
  }
  const sorted = [...rows.values()].sort(
    (a, b) =>
      Number(a.card.status === 'shipped') -
        Number(b.card.status === 'shipped') ||
      (a.card.priority ?? 'Z').localeCompare(b.card.priority ?? 'Z') ||
      (a.card.number ?? 0) - (b.card.number ?? 0) ||
      a.card.id.localeCompare(b.card.id),
  );
  const open = sorted.filter(
    ({ card, kind, via }) =>
      card.status !== 'shipped' &&
      !family.has(card.id) &&
      (kind === 'related' ||
        kind === 'fixedBy' ||
        via?.some((origin) => origin.kind !== 'fixes')),
  );
  const quality = {
    bugs: 0,
    improvements: 0,
    priorities: { P0: 0, P1: 0, P2: 0, P3: 0 },
  };
  for (const { card } of open) {
    if (card.workType === 'bug') quality.bugs++;
    if (card.workType === 'improvement') quality.improvements++;
    if (card.priority) quality.priorities[card.priority]++;
  }
  return { rows: sorted, open, quality };
}
