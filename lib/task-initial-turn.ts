import type { AuthUser } from '@/lib/auth';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import { prepareTaskEventNotification } from '@/lib/task-event-outbox';
import { TURN_REASON_LABELS, type TaskTurn } from '@/lib/task-turn';
import { actorDisplayName, type CollabActor } from '@/lib/turns';

export function prepareTaskInitialTurn(
  db: D1Database,
  input: {
    projectId: string;
    taskId: string;
    title: string;
    recipient: AuthUser;
    actor: CollabActor;
    now: number;
    assigneeRevision: string | null;
  },
) {
  const { projectId, taskId, title, recipient, actor, now, assigneeRevision } =
    input;
  const eventId = crypto.randomUUID();
  const kind = 'turn.changed';
  const actorName = actorDisplayName(actor);
  const turn: TaskTurn = {
    user: recipient,
    kind: 'member',
    tokenId: null,
    agentName: null,
    label: recipient.name,
    reason: 'developing',
    reasonLabel: TURN_REASON_LABELS.developing,
    note: null,
    since: now,
  };
  const notify = recipient.id !== actor.userId;

  return {
    turn,
    notify,
    statements: [
      db
        .prepare(`UPDATE tasks SET turn_kind = 'member', turn_user_id = ?,
        turn_token_id = NULL, turn_reason = 'developing', turn_note = NULL, turn_since = ?
        WHERE id = ? AND project_id = ? AND updated_at = ? AND assignee_revision IS ?
          AND status <> 'shipped' AND archived_at IS NULL AND turn_kind IS NULL
          AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = tasks.id
            AND e.kind IN ('turn.changed', 'turn.rejected'))
          AND NOT EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = tasks.id)`)
        .bind(recipient.id, now, taskId, projectId, now, assigneeRevision),
      prepareTaskActivityStatement(
        db,
        {
          id: eventId,
          projectId,
          taskId,
          source: actor.source,
          kind,
          actorId: actor.tokenId ?? actor.userId,
          actorName,
          actorLogin: actor.userLogin,
          actorAvatarUrl: actor.avatarUrl,
          summary: `${actorName} 将首轮交给 ${recipient.name}`,
          metadata: {
            from: null,
            to: {
              kind: 'member',
              userId: recipient.id,
              tokenId: null,
              reason: turn.reason,
              label: recipient.name,
            },
          },
          createdAt: now,
        },
        { onlyIfPreviousStatementChanged: true },
      ),
      ...(notify
        ? [
            prepareTaskEventNotification(
              db,
              eventId,
              {
                projectId,
                projectSlug: null,
                taskId,
                taskRef: taskId.slice(0, 8),
                taskTitle: title,
                kind,
                actorName,
                actorId: actor.userId,
                receiptFor: actor.userId,
                recipients: [{ userId: recipient.id, name: recipient.name }],
                reasonLabel: turn.reasonLabel,
                note: null,
              },
              { availableAt: now, resolveTaskLink: true },
            ),
          ]
        : []),
    ],
  };
}
