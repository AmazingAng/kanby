import { database } from '@/lib/db';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import type { TaskNotification } from '@/lib/notifications';
import { recoverySnapshot } from '@/lib/recovery';

const MAX_ATTEMPTS = 8;
const MAX_AGE_MS = 24 * 60 * 60_000;
const outboxTables = ['task_event_outbox', 'task_submission_outbox'] as const;
type OutboxTable = (typeof outboxTables)[number];
type PendingEvent = {
  event_id: string;
  payload: string;
  attempts: number;
  review_guard: number;
  created_at: number | null;
};
export type NotificationRecipients = (
  db: D1Database,
  eventId: string,
  payload: TaskNotification,
) => Promise<TaskNotification['recipients']>;

export function prepareTaskEventNotification(
  db: D1Database,
  eventId: string,
  event: TaskNotification,
  options?: {
    availableAt?: number;
    resolveTaskLink?: boolean;
    submission?: boolean;
    onlyIfPreviousStatementChanged?: boolean;
  },
) {
  const payload = options?.resolveTaskLink
    ? `json_set(?, '$.projectSlug', (SELECT slug FROM projects WHERE id = ?),
        '$.taskRef', COALESCE((SELECT 'KANBY-' || task_number FROM tasks WHERE id = ?), ?))`
    : '?';
  return db
    .prepare(`INSERT INTO task_event_outbox (event_id, task_id, payload, review_guard, next_attempt_at)
      SELECT ?, ?, ${payload}, ?, ? WHERE (? = 0 OR changes() > 0) AND EXISTS (SELECT 1 FROM task_events WHERE id = ? AND task_id = ? AND project_id = ?)
      ON CONFLICT(event_id) DO NOTHING`)
    .bind(
      eventId,
      event.taskId,
      JSON.stringify(event),
      ...(options?.resolveTaskLink
        ? [event.projectId, event.taskId, event.taskRef]
        : []),
      options?.submission ? 1 : 0,
      options?.availableAt ?? Date.now(),
      options?.onlyIfPreviousStatementChanged ? 1 : 0,
      eventId,
      event.taskId,
      event.projectId,
    );
}

async function eligibleRecipients(
  db: D1Database,
  eventId: string,
  event: TaskNotification,
) {
  const result = await db
    .prepare(`SELECT pm.user_id FROM task_events e
      JOIN tasks t ON t.id = e.task_id AND t.project_id = e.project_id
      JOIN project_members pm ON pm.project_id = e.project_id
      WHERE e.id = ? AND e.project_id = ? AND e.task_id = ?
        AND (e.kind = 'comment.created' OR (e.kind = 'handoff.receipt' AND pm.user_id = json_extract(e.metadata, '$.senderId')) OR (
          e.kind LIKE 'stage.%' AND t.archived_at IS NULL AND t.status <> 'shipped'
          AND EXISTS (SELECT 1 FROM task_stage_reviews sr WHERE sr.id = json_extract(e.metadata, '$.reviewId')
            AND sr.task_id = t.id AND sr.revision = json_extract(e.metadata, '$.revision')
            AND pm.user_id = CASE WHEN e.kind IN ('stage.create','stage.resubmit') THEN sr.reviewer_id ELSE sr.submitter_user_id END
            AND sr.status = CASE e.kind WHEN 'stage.approve' THEN 'accepted' WHEN 'stage.request_changes' THEN 'returned' ELSE 'pending' END)
        ) OR (
          t.archived_at IS NULL AND t.status <> 'shipped' AND t.turn_user_id = pm.user_id AND t.turn_since = e.created_at
          AND t.turn_reason = COALESCE(json_extract(e.metadata, '$.to.reason'), json_extract(e.metadata, '$.reason'))
        ))
        AND pm.user_id IN (SELECT value FROM json_each(?))`)
    .bind(
      eventId,
      event.projectId,
      event.taskId,
      JSON.stringify(event.recipients.map((recipient) => recipient.userId)),
    )
    .all<{ user_id: string }>();
  const members = new Set(result.results.map((row) => row.user_id));
  return event.recipients.filter((recipient) => members.has(recipient.userId));
}

// A successful queue drain can also mean no channel, suppression, or a group-only
// send. Only the target member's recorded provider acknowledgement confirms a personal send.
async function queueHandoffReceipt(
  db: D1Database,
  row: PendingEvent,
  event: TaskNotification,
  attempts: number,
  terminal: boolean,
  skipped: boolean,
  now: number,
): Promise<PendingEvent | undefined> {
  const sender = event.receiptFor;
  const [target] = event.recipients;
  if (!sender || !target || target.userId === sender) return;
  const prefix = `submission:${row.event_id}`;
  const deliveries = await db
    .prepare(`SELECT recipient_key, status FROM notification_deliveries
    WHERE id >= ? AND id < ? AND project_id = ? AND task_id = ?`)
    .bind(prefix + ':', prefix + ';', event.projectId, event.taskId)
    .all<{ recipient_key: string | null; status: string }>();
  const personal = deliveries.results.filter(
    (d) => d.recipient_key === 'user:' + target.userId,
  );
  const sent = (d: { status: string }) =>
    d.status === 'sent' || d.status === 'accepted';
  const acknowledged = personal.some(sent);
  if (!terminal && !acknowledged) return;
  const groupSent = deliveries.results.some(
    (d) => d.recipient_key?.startsWith('channel:') && sent(d),
  );
  let outcome = '未确认个人通知发送';
  if (acknowledged) outcome = '接收方的个人渠道已接受通知';
  else if (skipped) outcome = '本次通知已停止投递';
  else if (personal.some((d) => d.status === 'suppressed'))
    outcome = '个人通知受频率限制';
  else if (personal.some((d) => d.status === 'failed'))
    outcome = '个人通知发送失败';
  const note = `${event.reasonLabel ? event.reasonLabel + '。' : ''}${outcome}。${!acknowledged && groupSent ? '项目群通知已发送。' : ''}`;
  const id = crypto.randomUUID();
  const receipt: TaskNotification = {
    ...event,
    kind: 'handoff.receipt',
    actorName: 'Kanby',
    actorId: undefined,
    receiptFor: undefined,
    recipients: [{ userId: sender, name: event.actorName }],
    reasonLabel: '已交给 ' + target.name,
    note,
  };
  // Consume the request and create its auditable receipt and retry job atomically.
  const [claimed] = await db.batch([
    db
      .prepare(`UPDATE task_event_outbox SET payload = json_remove(payload, '$.receiptFor')
      WHERE event_id = ? AND attempts = ? AND json_extract(payload, '$.receiptFor') = ?
        AND EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)`)
      .bind(row.event_id, attempts, sender, event.projectId, sender),
    prepareTaskActivityStatement(
      db,
      {
        id,
        projectId: event.projectId,
        taskId: event.taskId,
        source: 'system',
        actorName: 'Kanby',
        kind: receipt.kind,
        summary: `交给 ${target.name} · ${outcome}`,
        body: note,
        metadata: { senderId: sender, recipientId: target.userId },
        correlationId: row.event_id,
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
    prepareTaskEventNotification(db, id, receipt, {
      availableAt: now,
      onlyIfPreviousStatementChanged: true,
    }),
  ]);
  if (claimed.meta.changes)
    return {
      event_id: id,
      payload: JSON.stringify(receipt),
      attempts: 0,
      review_guard: 0,
      created_at: now,
    };
}

async function drainOutbox(
  db: D1Database,
  table: OutboxTable,
  now: number,
  reviewRecipients: NotificationRecipients,
) {
  const due = await db
    .prepare(`SELECT event_id, payload, attempts, ${table === 'task_event_outbox' ? 'review_guard' : '1 AS review_guard'},
      (SELECT created_at FROM task_events e WHERE e.id = ${table}.event_id) AS created_at
    FROM ${table} WHERE next_attempt_at <= ? ORDER BY next_attempt_at, event_id LIMIT 30`)
    .bind(now)
    .all<PendingEvent>();
  const { sendTaskNotification } = await import('@/lib/notifications');
  for (const row of due.results) {
    const attempts = row.attempts + 1;
    const claim = await db
      .prepare(`UPDATE ${table} SET attempts = ?, next_attempt_at = ?
      WHERE event_id = ? AND next_attempt_at <= ? AND attempts = ?`)
      .bind(attempts, Date.now() + 60_000, row.event_id, now, row.attempts)
      .run();
    if (!claim.meta.changes) continue;
    const expired =
      row.created_at === null || Date.now() - row.created_at >= MAX_AGE_MS;
    let delivered = false;
    let skipped = expired;
    let event: TaskNotification | undefined;
    try {
      event = JSON.parse(row.payload) as TaskNotification;
      if (!expired && attempts <= MAX_ATTEMPTS) {
        const recipients =
          row.review_guard === 1
            ? await reviewRecipients(db, row.event_id, event)
            : await eligibleRecipients(db, row.event_id, event);
        skipped = !recipients.length;
        delivered =
          !recipients.length ||
          (await sendTaskNotification({ ...event, recipients }, row.event_id));
      }
    } catch {
      // A failed HTTP request or membership check can be retried by the next scheduled tick.
    }
    const terminal = delivered || expired || attempts >= MAX_ATTEMPTS;
    if (table === 'task_event_outbox' && event?.receiptFor) {
      const receipt = await queueHandoffReceipt(
        db,
        row,
        event,
        attempts,
        terminal,
        skipped,
        now,
      );
      // Deliver the newly persisted receipt on this tick. The normal claim also
      // protects it if another worker has already picked it up.
      if (receipt) due.results.push(receipt);
    }
    if (terminal) {
      await db
        .prepare(`DELETE FROM ${table} WHERE event_id = ? AND attempts = ?`)
        .bind(row.event_id, attempts)
        .run();
    } else {
      const delay = 2 ** row.attempts * 60_000;
      await db
        .prepare(
          `UPDATE ${table} SET next_attempt_at = ? WHERE event_id = ? AND attempts = ?`,
        )
        .bind(
          Math.min(Date.now() + delay, (row.created_at ?? now) + MAX_AGE_MS),
          row.event_id,
          attempts,
        )
        .run();
    }
  }
}

export async function runTaskEventOutbox(
  reviewRecipients: NotificationRecipients,
) {
  if (recoverySnapshot()) return;
  const now = Date.now();
  const db = database();
  // Earlier deployments still drain their own queue. A claim prevents concurrent delivery.
  for (const table of outboxTables)
    await drainOutbox(db, table, now, reviewRecipients);
}
