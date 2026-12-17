import { database } from '@/lib/db';
import { sendMemberNotice, taskLink } from '@/lib/notifications';
import { recoverySnapshot } from '@/lib/recovery';
import { taskRef } from '@/lib/turns';
import { versionMatchesSql } from '@/lib/task-submissions';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A member counts as working when they acted themselves this recently. */
export const REVIEW_REMINDER_ACTIVE_MS = 30 * MINUTE;
export const REVIEW_REMINDER_SNOOZE_MS = HOUR;
/** Beijing time has no daylight saving, so a fixed offset is exact. */
const BEIJING_OFFSET_MS = 8 * HOUR;
const CANDIDATE_LIMIT = 300;
const ITEMS_SHOWN = 6;

export const DEFAULT_QUIET_START = 23 * 60 + 30;
export const DEFAULT_QUIET_END = 13 * 60 + 30;

export type ReviewReminderPreferences = {
  quietEnabled: boolean;
  /** Minutes after midnight, Beijing time. */
  quietStart: number;
  quietEnd: number;
  snoozedUntil: number | null;
};

export const defaultReviewReminderPreferences: ReviewReminderPreferences = {
  quietEnabled: true,
  quietStart: DEFAULT_QUIET_START,
  quietEnd: DEFAULT_QUIET_END,
  snoozedUntil: null,
};

/**
 * The reminder due after waiting `elapsed`: 5 and 10 minutes, 1 hour, then
 * one per hour (`r2` at 2 hours, `r3` at 3 hours…). Only the latest due slot
 * is ever sent, so slots missed while quiet or snoozed are not replayed.
 */
export function reminderSlot(elapsed: number): string | null {
  if (elapsed < 5 * MINUTE) return null;
  if (elapsed < 10 * MINUTE) return 't5';
  if (elapsed < HOUR) return 't10';
  if (elapsed < 2 * HOUR) return 't60';
  return `r${Math.floor(elapsed / HOUR)}`;
}

/** From the 1-hour slot on, the project owner is copied. */
const copiesOwner = (slot: string) => slot !== 't5' && slot !== 't10';

export function beijingMinute(now: number) {
  return Math.floor((now + BEIJING_OFFSET_MS) / MINUTE) % 1440;
}

export function inQuietHours(
  preferences: Pick<
    ReviewReminderPreferences,
    'quietEnabled' | 'quietStart' | 'quietEnd'
  >,
  now: number,
) {
  const { quietEnabled, quietStart: start, quietEnd: end } = preferences;
  if (!quietEnabled || start === end) return false;
  const minute = beijingMinute(now);
  return start < end
    ? minute >= start && minute < end
    : minute >= start || minute < end;
}

export function formatWait(elapsed: number) {
  if (elapsed < HOUR)
    return `${Math.max(1, Math.floor(elapsed / MINUTE))} 分钟`;
  if (elapsed < 24 * HOUR) return `${Math.floor(elapsed / HOUR)} 小时`;
  return `${Math.floor(elapsed / (24 * HOUR))} 天`;
}

type PreferenceRow = {
  user_id: string;
  quiet_enabled: number;
  quiet_start: number;
  quiet_end: number;
  snoozed_until: number | null;
};

function mapPreferences(row: PreferenceRow | null): ReviewReminderPreferences {
  if (!row) return { ...defaultReviewReminderPreferences };
  return {
    quietEnabled: Boolean(row.quiet_enabled),
    quietStart: Number(row.quiet_start),
    quietEnd: Number(row.quiet_end),
    snoozedUntil: row.snoozed_until === null ? null : Number(row.snoozed_until),
  };
}

export async function getReviewReminderPreferences(userId: string) {
  return mapPreferences(
    await database()
      .prepare('SELECT * FROM review_reminder_preferences WHERE user_id = ?')
      .bind(userId)
      .first<PreferenceRow>(),
  );
}

export async function setReviewReminderQuietHours(
  userId: string,
  input: { quietEnabled: boolean; quietStart: number; quietEnd: number },
  now = Date.now(),
) {
  await database()
    .prepare(
      `INSERT INTO review_reminder_preferences (user_id, quiet_enabled, quiet_start, quiet_end, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET quiet_enabled = excluded.quiet_enabled,
         quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, updated_at = excluded.updated_at`,
    )
    .bind(
      userId,
      input.quietEnabled ? 1 : 0,
      input.quietStart,
      input.quietEnd,
      now,
    )
    .run();
  return getReviewReminderPreferences(userId);
}

/** Pauses this member's acceptance reminders for an hour. */
export async function snoozeReviewReminders(userId: string, now = Date.now()) {
  const until = now + REVIEW_REMINDER_SNOOZE_MS;
  await database()
    .prepare(
      `INSERT INTO review_reminder_preferences (user_id, quiet_enabled, quiet_start, quiet_end, snoozed_until, updated_at)
       VALUES (?, 1, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET snoozed_until = excluded.snoozed_until, updated_at = excluded.updated_at`,
    )
    .bind(userId, DEFAULT_QUIET_START, DEFAULT_QUIET_END, until, now)
    .run();
  return until;
}

type CandidateRow = {
  submission_id: string;
  task_id: string;
  project_id: string;
  project_slug: string | null;
  title: string;
  task_number: number | null;
  submitter_user_id: string;
  acceptor_user_id: string;
  acceptor_agent_id: string | null;
  submitted_at: number;
  fresh: number;
  stale_at: number | null;
  owners: string;
};

export type ReminderItem = {
  key: string;
  submissionId: string;
  taskId: string;
  projectId: string;
  projectSlug: string | null;
  ref: string;
  title: string;
  kind: 'review' | 'resubmit' | 'owner';
  slot: string;
  waited: number;
  selfReview: boolean;
  acceptorId: string;
};

/** Every reminder that is due now, keyed by recipient. */
export async function dueReviewReminders(now: number) {
  const { results } = await database()
    .prepare(
      `SELECT s.id AS submission_id, s.task_id, s.project_id, p.slug AS project_slug,
        t.title, t.task_number, s.submitter_user_id, s.acceptor_user_id, s.acceptor_agent_id,
        s.submitted_at, (${versionMatchesSql}) AS fresh,
        (SELECT e.created_at FROM task_events e WHERE e.id = 'stale:' || s.id) AS stale_at,
        (SELECT json_group_array(pm.user_id) FROM project_members pm
          WHERE pm.project_id = s.project_id AND pm.role = 'owner') AS owners
      FROM task_submissions s
      JOIN tasks t ON t.id = s.task_id AND t.project_id = s.project_id
      JOIN projects p ON p.id = s.project_id
      WHERE s.status = 'pending' AND t.archived_at IS NULL
        AND t.turn_reason = 'awaiting_acceptance' AND s.submitted_at <= ?
        -- Only rows that can page someone take a candidate slot, and only a
        -- current member is paged: an agent acceptor is skipped, a stale
        -- delivery waits for its notice, and removed members hear nothing.
        AND CASE WHEN (${versionMatchesSql})
          THEN s.acceptor_agent_id IS NULL AND EXISTS (SELECT 1 FROM project_members am
            WHERE am.project_id = s.project_id AND am.user_id = s.acceptor_user_id)
          ELSE EXISTS (SELECT 1 FROM task_events se WHERE se.id = 'stale:' || s.id)
            AND EXISTS (SELECT 1 FROM project_members sm
              WHERE sm.project_id = s.project_id AND sm.user_id = s.submitter_user_id)
        END
      ORDER BY s.submitted_at LIMIT ${CANDIDATE_LIMIT}`,
    )
    .bind(now - 5 * MINUTE)
    .all<CandidateRow>();
  const due = new Map<string, ReminderItem[]>();
  const add = (userId: string, item: Omit<ReminderItem, 'key'>) => {
    const key = `${item.submissionId}:${item.kind}:${userId}:${item.slot}`;
    due.set(userId, [...(due.get(userId) ?? []), { ...item, key }]);
  };
  for (const row of results) {
    const fresh = Boolean(row.fresh);
    // A stale delivery waits on its submitter, from the moment it went stale.
    const start = fresh ? Number(row.submitted_at) : row.stale_at;
    if (start === null) continue;
    if (fresh && row.acceptor_agent_id) continue; // Agents are not paged.
    const waited = now - Number(start);
    const slot = reminderSlot(waited);
    if (!slot) continue;
    const recipient = fresh ? row.acceptor_user_id : row.submitter_user_id;
    const base = {
      submissionId: row.submission_id,
      taskId: row.task_id,
      projectId: row.project_id,
      projectSlug: row.project_slug,
      ref: taskRef({ id: row.task_id, task_number: row.task_number }),
      title: row.title,
      slot,
      waited,
      selfReview: row.acceptor_user_id === row.submitter_user_id,
      acceptorId: row.acceptor_user_id,
    };
    add(recipient, { ...base, kind: fresh ? 'review' : 'resubmit' });
    if (!fresh || !copiesOwner(slot)) continue;
    for (const owner of JSON.parse(row.owners) as string[])
      if (owner !== recipient) add(owner, { ...base, kind: 'owner' });
  }
  return due;
}

/** Whether the member acted themselves recently: on the web or to the bot. */
async function activeUsers(userIds: string[], now: number) {
  if (userIds.length === 0) return new Set<string>();
  const since = now - REVIEW_REMINDER_ACTIVE_MS;
  const { results } = await database()
    .prepare(
      `SELECT value AS user_id FROM json_each(?) WHERE
        EXISTS (SELECT 1 FROM weixin_accounts w WHERE w.user_id = value AND w.last_inbound_at > ?)
        OR EXISTS (SELECT 1 FROM task_events e
          WHERE e.project_id IN (SELECT project_id FROM project_members WHERE user_id = value)
            AND e.created_at > ? AND e.source = 'user' AND e.actor_id = value)`,
    )
    .bind(JSON.stringify(userIds), since, since)
    .all<{ user_id: string }>();
  return new Set(results.map((row) => row.user_id));
}

async function preferencesFor(userIds: string[]) {
  const { results } = await database()
    .prepare(
      'SELECT * FROM review_reminder_preferences WHERE user_id IN (SELECT value FROM json_each(?))',
    )
    .bind(JSON.stringify(userIds))
    .all<PreferenceRow>();
  const map = new Map(results.map((row) => [row.user_id, mapPreferences(row)]));
  return (userId: string) =>
    map.get(userId) ?? { ...defaultReviewReminderPreferences };
}

function itemLine(item: ReminderItem) {
  const label =
    item.kind === 'resubmit'
      ? '交付已变化，请重新提交'
      : item.kind === 'owner'
        ? '验收超时'
        : item.selfReview
          ? '待验收（自己验收自己）'
          : '待验收';
  const title = Array.from(item.title.replace(/\s+/g, ' ').trim())
    .slice(0, 40)
    .join('');
  return `· ${item.ref} ${title}\n  ${label} · 已等 ${formatWait(item.waited)}\n  ${taskLink({ projectSlug: item.projectSlug, taskRef: item.ref })}`;
}

export function reviewReminderText(items: ReminderItem[]) {
  const mine = items.filter((item) => item.kind !== 'owner');
  const copied = items.filter((item) => item.kind === 'owner');
  const headline = mine.length
    ? `${mine.length} 张卡等你处理`
    : `${copied.length} 张卡验收已超过 1 小时`;
  const ordered = [...mine, ...copied].sort((a, b) => b.waited - a.waited);
  const shown = ordered.slice(0, ITEMS_SHOWN);
  return [
    `[Kanby] ${headline}`,
    ...shown.map(itemLine),
    ...(ordered.length > shown.length
      ? [`还有 ${ordered.length - shown.length} 张，发 /next 查看。`]
      : []),
    '回复「稍后」暂停提醒 1 小时。',
  ].join('\n');
}

export type ReminderSender = (userId: string, text: string) => Promise<void>;

const defaultSender: ReminderSender = (userId, text) =>
  sendMemberNotice(userId, 'review.reminder', text);

/**
 * Sends the acceptance reminders that are due, one message per member.
 * Runs from the per-minute tick. Each slot is claimed by its primary key
 * before sending, so overlapping or retried ticks never send it twice.
 */
export async function runReviewReminders(
  now = Date.now(),
  send: ReminderSender = defaultSender,
) {
  if (recoverySnapshot()) return { sent: 0 };
  const due = await dueReviewReminders(now);
  if (due.size === 0) return { sent: 0 };
  const db = database();
  const recipients = [...due.keys()];
  const sentKeys = new Set(
    (
      await db
        .prepare(
          'SELECT id FROM review_reminders WHERE id IN (SELECT value FROM json_each(?))',
        )
        .bind(JSON.stringify([...due.values()].flat().map((i) => i.key)))
        .all<{ id: string }>()
    ).results.map((row) => row.id),
  );
  const pending = recipients.filter((userId) =>
    due.get(userId)!.some((item) => !sentKeys.has(item.key)),
  );
  if (pending.length === 0) return { sent: 0 };
  const [preferences, active] = await Promise.all([
    preferencesFor(pending),
    activeUsers(pending, now),
  ]);
  let sent = 0;
  for (const userId of pending) {
    const settings = preferences(userId);
    if (settings.snoozedUntil !== null && settings.snoozedUntil > now) continue;
    // Quiet hours hold reminders only while the member is not working; the
    // slot due when they end is sent then, so nothing is lost or replayed.
    if (inQuietHours(settings, now) && !active.has(userId)) continue;
    const fresh = due.get(userId)!.filter((item) => !sentKeys.has(item.key));
    const claims = await db.batch(
      fresh.map((item) =>
        db
          .prepare(
            `INSERT INTO review_reminders (id, submission_id, task_id, project_id, recipient_user_id, kind, slot, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', ?) ON CONFLICT(id) DO NOTHING`,
          )
          .bind(
            item.key,
            item.submissionId,
            item.taskId,
            item.projectId,
            userId,
            item.kind,
            item.slot,
            now,
          ),
      ),
    );
    const claimed = fresh.filter((_, index) =>
      Number(claims[index]?.meta.changes ?? 0),
    );
    if (claimed.length === 0) continue;
    const text = reviewReminderText(claimed);
    let status: 'sent' | 'failed' = 'sent';
    try {
      await send(userId, text);
    } catch {
      status = 'failed';
      console.error('Kanby review reminder failed');
    }
    await db
      .prepare(
        `UPDATE review_reminders SET status = ? WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .bind(status, JSON.stringify(claimed.map((item) => item.key)))
      .run();
    if (status === 'sent') sent += 1;
  }
  return { sent };
}
