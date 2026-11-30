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

type PolledReviewFields = {
  updatedAt: number;
  acceptanceCriteria?: unknown;
  agentState?: unknown;
  agentPresence?: unknown;
  submission?: unknown;
  turn?: unknown;
};

export function mergeReviewPoll<T extends PolledReviewFields>(
  local: T,
  remote: T,
): T {
  if (remote.updatedAt < local.updatedAt) return local;
  return {
    ...local,
    updatedAt: remote.updatedAt,
    acceptanceCriteria: remote.acceptanceCriteria,
    agentState: remote.agentState,
    agentPresence: remote.agentPresence,
    submission: remote.submission,
    turn: remote.turn,
  };
}

export function reviewActionRevision(
  observed: number,
  lastSaved: number | undefined,
) {
  return Math.max(observed, lastSaved ?? observed);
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
