export function mergePolledTasks<T extends { id: string }>(
  current: T[],
  incoming: T[],
  editingTaskId: string | null,
  mergeEditing: (local: T, incoming: T) => T = (local) => local,
): T[] {
  if (!editingTaskId) return incoming;
  const local = current.find((item) => item.id === editingTaskId);
  if (!local) return incoming;
  const merged = incoming.map((item) =>
    item.id === editingTaskId ? mergeEditing(local, item) : item,
  );
  return merged.some((item) => item.id === editingTaskId)
    ? merged
    : [local, ...merged];
}

export function shouldCloseTaskEditor(input: {
  saveSucceeded: boolean;
  savedTaskId: string;
  savedFingerprint: string;
  currentTaskId: string | null;
  currentFingerprint: string | null;
}) {
  return (
    input.saveSucceeded &&
    input.currentTaskId === input.savedTaskId &&
    input.currentFingerprint === input.savedFingerprint
  );
}

type LiveFields = {
  workType?: unknown;
  priority?: unknown;
  relations?: unknown;
  updatedAt: number;
  acceptanceCriteria?: unknown;
  agent?: unknown;
  agentState?: unknown;
  agentPresence?: unknown;
  githubLink?: unknown;
  githubLinks?: unknown;
  submission?: unknown;
  reopenRequiresSubmission?: unknown;
  turn?: unknown;
};

// These fields can change without a new task revision. A row from any other
// revision must be adopted whole, so its revision never vouches for old text.
export function mergeLiveFields<T extends LiveFields>(local: T, remote: T): T {
  if (remote.updatedAt !== local.updatedAt) return local;
  return {
    ...local,
    workType: remote.workType,
    priority: remote.priority,
    relations: remote.relations,
    acceptanceCriteria: remote.acceptanceCriteria,
    agent: remote.agent,
    agentState: remote.agentState,
    agentPresence: remote.agentPresence,
    githubLink: remote.githubLink,
    githubLinks: remote.githubLinks,
    submission: remote.submission,
    reopenRequiresSubmission: remote.reopenRequiresSubmission,
    turn: remote.turn,
  };
}

const draftFields = [
  'title',
  'note',
  'tag',
  'ownerIds',
  'due',
  'status',
] as const;
export type DraftField = (typeof draftFields)[number];
type EditableDraft = Record<Exclude<DraftField, 'ownerIds'>, string> & {
  id: string;
  ownerIds: string[];
  updatedAt: number;
};

function sameField(left: EditableDraft, right: EditableDraft, key: DraftField) {
  if (key === 'ownerIds')
    return JSON.stringify(left.ownerIds) === JSON.stringify(right.ownerIds);
  return left[key].trim() === right[key].trim();
}

// Three-way merge. Local edits always survive in the draft. `conflicts` lists
// fields edited on both sides, and `updated` lists fields whose shown value changed.
export function rebaseDraft<T extends EditableDraft>(
  base: T,
  current: T,
  remote: T,
) {
  const draft = { ...remote };
  const conflicts: DraftField[] = [];
  const updated: DraftField[] = [];
  for (const field of draftFields) {
    if (sameField(current, remote, field) || sameField(base, remote, field)) {
      Object.assign(draft, { [field]: current[field] });
    } else if (sameField(base, current, field)) {
      updated.push(field);
    } else {
      conflicts.push(field);
      Object.assign(draft, { [field]: current[field] });
    }
  }
  return { draft, conflicts, updated };
}

// Decides what a polled row may do to the open card. Only `rebased` may advance
// the revision used for writes. A conflict keeps the old one until it is resolved.
export function syncOpenCard<T extends EditableDraft>(input: {
  base: T;
  current: T;
  remote: T;
  revision: number;
}) {
  if (input.remote.updatedAt <= input.revision)
    return { kind: 'unchanged' as const };
  const { conflicts, updated } = rebaseDraft(
    input.base,
    input.current,
    input.remote,
  );
  return conflicts.length
    ? { kind: 'conflict' as const, conflicts }
    : { kind: 'rebased' as const, updated };
}

// Returns null if the draft now conflicts in a field the person was not shown,
// since resolving then would discard a change they never saw.
export function resolveConflict<T extends EditableDraft>(input: {
  base: T;
  current: T;
  remote: T;
  shown: DraftField[];
  keep: 'mine' | 'remote';
}) {
  const { base, current, remote, shown, keep } = input;
  const { draft, conflicts, updated } = rebaseDraft(base, current, remote);
  if (conflicts.some((field) => !shown.includes(field))) return null;
  if (keep === 'remote')
    for (const field of conflicts)
      Object.assign(draft, { [field]: remote[field] });
  return { draft, updated };
}

type ReviewDraftFields = {
  id: string;
  title: string;
  note: string;
  tag: string;
  ownerIds: string[];
  due: string;
};

export function reconcileReviewedDraft<T extends ReviewDraftFields>(
  current: T | null,
  sent: T,
  saved: T,
) {
  if (!current || current.id !== saved.id) return current;
  const ownersChanged =
    current.ownerIds.length !== sent.ownerIds.length ||
    current.ownerIds.some((id, index) => id !== sent.ownerIds[index]);
  return {
    ...saved,
    title: current.title === sent.title ? saved.title : current.title,
    note: current.note === sent.note ? saved.note : current.note,
    tag: current.tag === sent.tag ? saved.tag : current.tag,
    due: current.due === sent.due ? saved.due : current.due,
    ownerIds: ownersChanged ? current.ownerIds : saved.ownerIds,
  };
}
