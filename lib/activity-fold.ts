/** What the card discussion needs to know about one activity entry. */
export type FoldableActivity = {
  id: string;
  source: string;
  actor: { id?: string | null; name: string };
  metadata?: Record<string, unknown> | null;
};

export type ActivityRow<T> =
  | { kind: 'event'; activity: T }
  | { kind: 'progress'; key: string; latest: T; items: T[] };

function isAgentProgress(activity: FoldableActivity) {
  const progress = activity.metadata?.progress as
    | { conclusion?: unknown }
    | undefined;
  return (
    activity.source === 'agent' && typeof progress?.conclusion === 'string'
  );
}

/**
 * Fold each run of two or more consecutive progress reports by the same agent
 * into one row, so people see the conversation first. Activities arrive newest
 * first; `latest` is the first of each run. Everything else stays as it is.
 */
export function foldActivity<T extends FoldableActivity>(
  activities: T[],
): ActivityRow<T>[] {
  const rows: ActivityRow<T>[] = [];
  for (const activity of activities) {
    const last = rows.at(-1);
    if (
      isAgentProgress(activity) &&
      last?.kind === 'progress' &&
      last.latest.actor.name === activity.actor.name
    ) {
      last.items.push(activity);
      continue;
    }
    rows.push(
      isAgentProgress(activity)
        ? {
            kind: 'progress',
            key: activity.id,
            latest: activity,
            items: [activity],
          }
        : { kind: 'event', activity },
    );
  }
  // A single report is just an event.
  return rows.map((row) =>
    row.kind === 'progress' && row.items.length === 1
      ? { kind: 'event', activity: row.latest }
      : row,
  );
}
