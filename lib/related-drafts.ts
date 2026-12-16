import type { Priority } from '@/lib/task-relation-row';

type Mode = 'bug' | 'improvement';
type Draft = {
  title: string;
  note: string;
  priority: Priority | null;
  idempotencyKey: string;
};
export type RelatedDrafts = Partial<Record<Mode, Draft>>;

export function editDraft(
  drafts: RelatedDrafts,
  action:
    | { mode: Mode; start: Draft }
    | { mode: Mode; update: Partial<Omit<Draft, 'idempotencyKey'>> }
    | { mode: Mode; clear: true },
): RelatedDrafts {
  const current = drafts[action.mode];
  if ('start' in action)
    return current ? drafts : { ...drafts, [action.mode]: action.start };
  if (!current) return drafts;
  return {
    ...drafts,
    [action.mode]:
      'clear' in action ? undefined : { ...current, ...action.update },
  };
}
