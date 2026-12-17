import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  inQuietHours,
  reminderSlot,
  runReviewReminders,
  setReviewReminderQuietHours,
  snoozeReviewReminders,
} from '@/lib/review-reminders';
import { weixinBotCommand } from '@/lib/weixin-bot-content';
import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedProject,
  seedTask,
} from './support/fixtures';

const minute = 60_000;
const hour = 60 * minute;
// 15:00 Beijing time: outside the default quiet window.
const afternoon = Date.parse('2026-12-17T07:00:00Z');
// 01:00 Beijing time: inside it.
const night = Date.parse('2026-12-17T17:00:00Z');

let db: TestD1Database;
let sent: { userId: string; text: string }[];
const send = async (userId: string, text: string) => {
  sent.push({ userId, text });
};

function addUser(id: string, login: string) {
  db.sqlite
    .prepare(
      'INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, 0)',
    )
    .run(id, login, login);
  db.sqlite
    .prepare(
      "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('project-1', ?, 'member', 0)",
    )
    .run(id);
}

/** A delivery from bob waiting on carol since `submittedAt`. */
function submit(
  taskId: string,
  number: number,
  submittedAt: number,
  options: { acceptor?: string; submitter?: string; snapshot?: string } = {},
) {
  seedTask(db, { id: taskId, title: `Card ${number}` });
  const acceptor = options.acceptor ?? 'carol';
  db.sqlite
    .prepare(
      `UPDATE tasks SET status='building', task_number=?, turn_user_id=?, turn_kind='member',
        turn_reason='awaiting_acceptance', turn_since=? WHERE id=?`,
    )
    .run(number, acceptor, submittedAt, taskId);
  db.sqlite
    .prepare(
      `INSERT INTO task_submissions (task_id, project_id, id, submitter_user_id, acceptor_user_id, status, snapshot, submitted_at)
       VALUES (?, 'project-1', ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(
      taskId,
      `sub-${taskId}`,
      options.submitter ?? 'bob',
      acceptor,
      options.snapshot ?? null,
      submittedAt,
    );
}

function userEvent(userId: string, at: number) {
  db.sqlite
    .prepare(
      `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_id, actor_name, summary, created_at)
       VALUES (?, 'project-1', 'task-a', 'user', 'comment', ?, ?, 'hi', ?)`,
    )
    .run(crypto.randomUUID(), userId, userId, at);
}

const recipients = () => sent.map((item) => item.userId);

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createMigratedDatabase();
  configureEnvironment(db);
  seedProject(db); // user-1 owns project-1
  addUser('bob', 'bob');
  addUser('carol', 'carol');
  sent = [];
});

afterEach(() => vi.restoreAllMocks());

it('schedules 5 min, 10 min, 1 hour, then hourly', () => {
  expect(reminderSlot(4 * minute)).toBeNull();
  expect(reminderSlot(5 * minute)).toBe('t5');
  expect(reminderSlot(10 * minute)).toBe('t10');
  expect(reminderSlot(59 * minute)).toBe('t10');
  expect(reminderSlot(hour)).toBe('t60');
  expect(reminderSlot(2 * hour)).toBe('r2');
  expect(reminderSlot(7 * hour + 30 * minute)).toBe('r7');
});

it('reads quiet hours in Beijing time, across midnight', () => {
  const defaults = { quietEnabled: true, quietStart: 1410, quietEnd: 810 };
  expect(inQuietHours(defaults, afternoon)).toBe(false);
  expect(inQuietHours(defaults, night)).toBe(true);
  // 23:29 and 13:30 Beijing are just outside.
  expect(inQuietHours(defaults, Date.parse('2026-12-17T15:29:00Z'))).toBe(
    false,
  );
  expect(inQuietHours(defaults, Date.parse('2026-12-17T05:30:00Z'))).toBe(
    false,
  );
  expect(inQuietHours({ ...defaults, quietEnabled: false }, night)).toBe(false);
  expect(
    inQuietHours(
      { quietEnabled: true, quietStart: 720, quietEnd: 840 },
      afternoon - 2 * hour,
    ),
  ).toBe(true);
});

it('sends each slot once even when the tick runs again', async () => {
  submit('task-a', 159, afternoon);
  await runReviewReminders(afternoon + 4 * minute, send);
  expect(sent).toHaveLength(0);
  await runReviewReminders(afternoon + 5 * minute, send);
  await runReviewReminders(afternoon + 6 * minute, send);
  await runReviewReminders(afternoon + 9 * minute, send);
  expect(recipients()).toEqual(['carol']);
  expect(sent[0].text).toContain('KANBY-159');
  expect(sent[0].text).toContain('已等 5 分钟');
  await runReviewReminders(afternoon + 10 * minute, send);
  await runReviewReminders(afternoon + 11 * minute, send);
  expect(recipients()).toEqual(['carol', 'carol']);
});

it('copies the project owner from the 1-hour reminder, then hourly', async () => {
  submit('task-a', 159, afternoon);
  await runReviewReminders(afternoon + 30 * minute, send);
  expect(recipients()).toEqual(['carol']);
  await runReviewReminders(afternoon + hour, send);
  expect(recipients().slice(1).sort()).toEqual(['carol', 'user-1']);
  expect(sent.find((item) => item.userId === 'user-1')!.text).toContain(
    '验收已超过 1 小时',
  );
  await runReviewReminders(afternoon + hour + 30 * minute, send);
  expect(sent).toHaveLength(3);
  await runReviewReminders(afternoon + 2 * hour, send);
  expect(sent).toHaveLength(5);
});

it('merges cards due for one reviewer into one message', async () => {
  submit('task-a', 159, afternoon);
  submit('task-b', 160, afternoon - minute);
  await runReviewReminders(afternoon + 5 * minute, send);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain('2 张卡等你处理');
  expect(sent[0].text).toContain('KANBY-159');
  expect(sent[0].text).toContain('KANBY-160');
});

it('marks self-acceptance', async () => {
  submit('task-a', 159, afternoon, { acceptor: 'bob', submitter: 'bob' });
  await runReviewReminders(afternoon + 5 * minute, send);
  expect(sent[0].text).toContain('自己验收自己');
});

it('holds reminders in quiet hours unless the reviewer is working', async () => {
  submit('task-a', 159, night - 2 * hour);
  await runReviewReminders(night, send);
  expect(sent).toHaveLength(0);
  // Carol comments on a card: she is working, so the reminder goes out.
  userEvent('carol', night - 10 * minute);
  await runReviewReminders(night + minute, send);
  expect(recipients()).toEqual(['carol']);
});

it('sends one summary when quiet hours end, not the missed repeats', async () => {
  // Submitted at 23:00 Beijing; the first slots fall inside quiet hours.
  const submitted = Date.parse('2026-12-17T15:00:00Z');
  submit('task-a', 159, submitted);
  await runReviewReminders(submitted + 5 * minute, send); // 23:05: before quiet
  expect(recipients()).toEqual(['carol']);
  for (const offset of [hour, 3 * hour, 10 * hour])
    await runReviewReminders(submitted + offset, send);
  expect(sent).toHaveLength(1);
  const end = Date.parse('2026-12-18T05:30:00Z'); // 13:30 Beijing
  await runReviewReminders(end, send);
  await runReviewReminders(end + minute, send);
  // Carol gets one summary; the owner, quiet too, is copied once as well.
  expect(recipients()).toEqual(['carol', 'carol', 'user-1']);
  expect(sent[1].text).toContain('已等 14 小时');
});

it('uses each member’s own quiet hours', async () => {
  await setReviewReminderQuietHours('carol', {
    quietEnabled: false,
    quietStart: 0,
    quietEnd: 0,
  });
  submit('task-a', 159, night - 10 * minute);
  await runReviewReminders(night, send);
  expect(recipients()).toEqual(['carol']);
});

it('pauses for an hour after 稍后', async () => {
  expect(weixinBotCommand('稍后')).toBe('snooze');
  submit('task-a', 159, afternoon);
  await snoozeReviewReminders('carol', afternoon + 2 * minute);
  await runReviewReminders(afternoon + 5 * minute, send);
  await runReviewReminders(afternoon + 30 * minute, send);
  expect(sent).toHaveLength(0);
  await runReviewReminders(afternoon + 62 * minute, send);
  expect(recipients().sort()).toEqual(['carol', 'user-1']);
});

it('reminds the submitter when the delivery went stale', async () => {
  submit('task-a', 159, afternoon - 3 * hour, { snapshot: '{"old":true}' });
  db.sqlite
    .prepare(
      `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_name, summary, created_at)
       VALUES ('stale:sub-task-a', 'project-1', 'task-a', 'system', 'submission.stale', 'Kanby', '交付已变化', ?)`,
    )
    .run(afternoon);
  await runReviewReminders(afternoon + 5 * minute, send);
  expect(recipients()).toEqual(['bob']);
  expect(sent[0].text).toContain('请重新提交');
});

it('stops once the submission is no longer pending', async () => {
  submit('task-a', 159, afternoon);
  await runReviewReminders(afternoon + 5 * minute, send);
  db.sqlite.exec("UPDATE task_submissions SET status='accepted'");
  await runReviewReminders(afternoon + 10 * minute, send);
  expect(sent).toHaveLength(1);
});

it('does not resend a slot whose send failed', async () => {
  submit('task-a', 159, afternoon);
  const failing = async () => {
    throw new Error('down');
  };
  await runReviewReminders(afternoon + 5 * minute, failing);
  await runReviewReminders(afternoon + 6 * minute, send);
  expect(sent).toHaveLength(0);
  expect(
    db.sqlite.prepare('SELECT status FROM review_reminders').all(),
  ).toEqual([{ status: 'failed' }]);
});

it('does not page a reviewer who left the project', async () => {
  submit('task-a', 159, afternoon);
  db.sqlite
    .prepare(
      "DELETE FROM project_members WHERE project_id='project-1' AND user_id='carol'",
    )
    .run();
  await runReviewReminders(afternoon + 5 * minute, send);
  expect(sent).toHaveLength(0);
  // A stale delivery whose submitter left is not paged either.
  submit('task-b', 160, afternoon - 3 * hour, { snapshot: '{"old":true}' });
  db.sqlite
    .prepare(
      `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_name, summary, created_at)
       VALUES ('stale:sub-task-b', 'project-1', 'task-b', 'system', 'submission.stale', 'Kanby', '交付已变化', ?)`,
    )
    .run(afternoon);
  db.sqlite
    .prepare(
      "DELETE FROM project_members WHERE project_id='project-1' AND user_id='bob'",
    )
    .run();
  await runReviewReminders(afternoon + 6 * minute, send);
  expect(sent).toHaveLength(0);
});

it('keeps new deliveries in view behind a backlog that pages no one', async () => {
  // Older deliveries waiting on an agent fill more than the candidate limit.
  for (let index = 0; index < 305; index++) {
    submit(`old-${index}`, 1000 + index, afternoon - 5 * hour - index);
    db.sqlite
      .prepare(
        "UPDATE task_submissions SET acceptor_agent_id='agent-1' WHERE id=?",
      )
      .run(`sub-old-${index}`);
  }
  submit('task-a', 159, afternoon);
  await runReviewReminders(afternoon + 5 * minute, send);
  expect(recipients()).toEqual(['carol']);
  expect(sent[0].text).toContain('KANBY-159');
});
