import { database } from '@/lib/db';
import { prepareTaskEventNotification } from '@/lib/task-event-outbox';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import {
  dispatchTaskEventNotifications,
  pendingSubmissionSql,
} from '@/lib/task-submissions';
import { TURN_REASON_LABELS } from '@/lib/task-turn';

type GitHubDeliverySignal =
  | { kind: 'review'; userId: string }
  | { kind: 'changes'; userId: string; reviewerId: string };

type DeliveryEvent = {
  deliveryId: string;
  repositoryId: string;
  projectIds: string[];
  number: number;
  url: string;
  eventAt: number;
  actorLogin: string;
  actorAvatarUrl: string | null;
  signal: GitHubDeliverySignal;
};

export async function applyGitHubDeliverySignal(event: DeliveryEvent) {
  const db = database();
  const tasks = await db
    .prepare(`
    SELECT t.id, t.project_id, assigned.id AS assigned_id, assigned.name AS assigned_name, t.title, t.task_number, project.slug,
      pilot.repository_id AS pilot_repository_id
    FROM github_task_links pr
    JOIN tasks t ON t.id = pr.task_id AND t.project_id = pr.project_id
    JOIN users assigned ON assigned.id = ?
    JOIN projects project ON project.id = t.project_id
    JOIN github_delivery_repositories pilot ON pilot.project_id = t.project_id
    JOIN github_project_repositories selected ON selected.project_id = pilot.project_id AND selected.repository_id = pilot.repository_id
    WHERE pr.repository_id = ? AND pr.kind = 'pull_request' AND pr.item_number = ?
      AND pr.repository_id = pilot.repository_id
      AND t.project_id IN (SELECT value FROM json_each(?))
      AND t.archived_at IS NULL AND t.status <> 'shipped'
      AND pr.state = 'open' AND pr.delivery_role = 'required'
  `)
    .bind(
      event.signal.userId,
      event.repositoryId,
      event.number,
      JSON.stringify(event.projectIds),
    )
    .all<{
      id: string;
      project_id: string;
      assigned_id: string;
      assigned_name: string;
      title: string;
      task_number: number | null;
      slug: string | null;
      pilot_repository_id: string;
    }>();

  const reason =
    event.signal.kind === 'review' ? 'awaiting_review' : 'developing';
  let enqueued = false;
  for (const task of tasks.results) {
    const userId = task.assigned_id;
    const reviewerId =
      event.signal.kind === 'changes' ? event.signal.reviewerId : null;
    const at = event.eventAt;
    const note = `GitHub PR #${event.number} · ${TURN_REASON_LABELS[reason]}`;
    const dedupeKey = `github:${event.deliveryId}:${task.id}:turn`;
    const now = Date.now();
    const eventId = crypto.randomUUID();
    const [handoff] = await db.batch([
      db
        .prepare(`
        UPDATE tasks SET status = 'building', turn_kind = 'member', turn_user_id = ?, turn_token_id = NULL,
          turn_reason = ?, turn_note = ?, turn_since = ?, updated_at = MAX(updated_at + 1, ?)
        WHERE id = ? AND project_id = ? AND archived_at IS NULL AND status <> 'shipped'
          AND COALESCE(turn_since, 0) < ?
          AND NOT ${pendingSubmissionSql}
          AND (turn_reason IS NULL OR turn_reason <> 'awaiting_acceptance')
          AND (turn_reason IS NOT ? OR turn_user_id IS NOT ?)
          AND EXISTS (SELECT 1 FROM project_members member WHERE member.project_id = tasks.project_id AND member.user_id = ?)
          AND (? IS NULL OR EXISTS (SELECT 1 FROM project_members reviewer WHERE reviewer.project_id = tasks.project_id AND reviewer.user_id = ?))
          AND EXISTS (SELECT 1 FROM github_delivery_repositories WHERE project_id = tasks.project_id AND repository_id = ?)
          AND EXISTS (SELECT 1 FROM github_task_links current_pr WHERE current_pr.project_id = tasks.project_id
            AND current_pr.task_id = tasks.id AND current_pr.repository_id = ? AND current_pr.kind = 'pull_request'
            AND current_pr.item_number = ? AND current_pr.state = 'open' AND current_pr.delivery_role = 'required')
          AND NOT EXISTS (SELECT 1 FROM task_events manual WHERE manual.project_id = tasks.project_id
            AND manual.task_id = tasks.id AND manual.kind IN ('turn.changed', 'turn.rejected')
            AND manual.source IN ('user', 'agent') AND manual.created_at >= ?)
          AND NOT EXISTS (SELECT 1 FROM task_events WHERE project_id = tasks.project_id AND dedupe_key = ?)
      `)
        .bind(
          userId,
          reason,
          note,
          at,
          now,
          task.id,
          task.project_id,
          at,
          reason,
          userId,
          userId,
          reviewerId,
          reviewerId,
          task.pilot_repository_id,
          event.repositoryId,
          event.number,
          at,
          dedupeKey,
        ),
      prepareTaskActivityStatement(
        db,
        {
          id: eventId,
          projectId: task.project_id,
          taskId: task.id,
          source: 'github',
          correlationId: event.deliveryId,
          kind: `github.turn.${reason}`,
          actorId: event.actorLogin,
          actorName: event.actorLogin,
          actorLogin: event.actorLogin,
          actorAvatarUrl: event.actorAvatarUrl,
          summary: note,
          metadata: { url: event.url, userId, reason, eventAt: at },
          dedupeKey,
          createdAt: at,
        },
        { onlyIfPreviousStatementChanged: true },
      ),
      db
        .prepare(
          'UPDATE projects SET updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND changes() > 0',
        )
        .bind(now, task.project_id),
      prepareTaskEventNotification(
        db,
        eventId,
        {
          projectId: task.project_id,
          projectSlug: task.slug,
          taskId: task.id,
          taskRef:
            task.task_number === null
              ? task.id.slice(0, 8)
              : `KANBY-${task.task_number}`,
          taskTitle: task.title,
          kind: 'turn.changed',
          actorName: event.actorLogin,
          recipients: [{ userId, name: task.assigned_name }],
          reasonLabel: TURN_REASON_LABELS[reason],
          note,
        },
        { availableAt: now },
      ),
    ]);
    enqueued ||= Boolean(handoff.meta.changes);
  }
  if (enqueued) await dispatchTaskEventNotifications();
}
