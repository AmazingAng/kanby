// Leaf module: lib/db.ts reads card waits without importing lib/turns.ts.

export type TaskBlocker = {
  id: string;
  ref: string;
  title: string;
  status: string;
  /** Shipped or archived: Kanby releases the wait within a minute. */
  done: boolean;
};

/** Open waits of card `t`, as JSON for `mapTaskBlockers`. */
export const blockedByColumn = `(SELECT json_group_array(json_object(
    'id', b.id, 'number', b.task_number, 'title', b.title, 'status', b.status,
    'done', json(CASE WHEN b.status = 'shipped' OR b.archived_at IS NOT NULL THEN 'true' ELSE 'false' END)))
  FROM task_dependencies d JOIN tasks b ON b.id = d.blocker_task_id
  WHERE d.task_id = t.id AND d.resolved_at IS NULL) AS blocked_by_json`;

/** True while card `alias` waits for a card that is not done yet. */
export const waitingOnBlockerSql = (alias: string) => `EXISTS (
  SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id = d.blocker_task_id
  WHERE d.task_id = ${alias}.id AND d.resolved_at IS NULL
    AND b.status <> 'shipped' AND b.archived_at IS NULL)`;

export function mapTaskBlockers(json: string | null | undefined) {
  if (!json) return [];
  const rows = JSON.parse(json) as {
    id: string;
    number: number | null;
    title: string;
    status: string;
    done: boolean;
  }[];
  return rows.map(
    (row): TaskBlocker => ({
      id: row.id,
      ref: row.number ? `KANBY-${row.number}` : row.id.slice(0, 8),
      title: row.title,
      status: row.status,
      done: row.done,
    }),
  );
}
