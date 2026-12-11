import { agentActiveSql } from '@/lib/agent-availability';
import { database, ensureSchema } from '@/lib/db';
import { recoverySnapshot } from '@/lib/recovery';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import { prepareTaskEventNotification } from '@/lib/task-event-outbox';
import {
  dispatchTaskEventNotifications,
  pendingSubmissionSql,
  TaskSubmissionError,
} from '@/lib/task-submissions';
import { agentLabel, TURN_REASON_LABELS } from '@/lib/task-turn';
import { actorDisplayName, taskRef, type CollabActor } from '@/lib/turns';

export {
  blockedByColumn,
  mapTaskBlockers,
  waitingOnBlockerSql,
} from '@/lib/task-blockers';

/** Most cards a single card may wait for at once. */
export const MAX_TASK_BLOCKERS = 20;

function dependencyError(code: string, message: string, status = 409) {
  return new TaskSubmissionError(status, code, message);
}

type CardRow = {
  id: string;
  task_number: number | null;
  title: string;
  status: string;
  archived_at: number | null;
};

function card(projectId: string, taskId: string) {
  return database()
    .prepare(
      'SELECT id, task_number, title, status, archived_at FROM tasks WHERE id = ? AND project_id = ?',
    )
    .bind(taskId, projectId)
    .first<CardRow>();
}

/**
 * Mark card `taskId` as waiting for `blockerTaskId`, or stop waiting with
 * `remove`. Both cards belong to the project; a card cannot wait for itself,
 * for a card that is already done, or for a card that waits for it.
 */
export async function setTaskDependency(input: {
  projectId: string;
  taskId: string;
  blockerTaskId: string;
  remove: boolean;
  actor: CollabActor;
}) {
  await ensureSchema();
  const db = database();
  const [task, blocker] = await Promise.all([
    card(input.projectId, input.taskId),
    card(input.projectId, input.blockerTaskId),
  ]);
  if (!task || task.archived_at !== null || !blocker)
    throw dependencyError('not_found', '卡片不存在或已归档', 404);
  if (task.id === blocker.id)
    throw dependencyError('invalid_dependency', '卡片不能等待自己', 400);
  const now = Date.now();
  const actorName = actorDisplayName(input.actor);
  const blockerRef = taskRef(blocker);
  if (input.remove) {
    const [removed] = await db.batch([
      db
        .prepare(
          'DELETE FROM task_dependencies WHERE task_id = ? AND blocker_task_id = ? AND resolved_at IS NULL',
        )
        .bind(task.id, blocker.id),
      dependencyEvent(input, now, 'dependency.removed', {
        summary: `${actorName} 不再等待 ${blockerRef}`,
        blocker,
      }),
    ]);
    return { changed: Boolean(removed?.meta.changes) };
  }
  if (blocker.archived_at !== null || blocker.status === 'shipped')
    throw dependencyError('blocker_done', `${blockerRef} 已完成，无需等待`);
  const existing = await db
    .prepare(
      `SELECT
        EXISTS (SELECT 1 FROM task_dependencies WHERE task_id = ? AND blocker_task_id = ? AND resolved_at IS NULL) AS present,
        (SELECT count(*) FROM task_dependencies WHERE task_id = ? AND resolved_at IS NULL) AS open,
        EXISTS (
          WITH RECURSIVE upstream(id) AS (
            SELECT ? UNION
            SELECT d.blocker_task_id FROM task_dependencies d JOIN upstream u ON d.task_id = u.id
            WHERE d.resolved_at IS NULL
          ) SELECT 1 FROM upstream WHERE id = ?) AS cycle`,
    )
    .bind(task.id, blocker.id, task.id, blocker.id, task.id)
    .first<{ present: number; open: number; cycle: number }>();
  if (existing?.present) return { changed: false };
  if (existing?.cycle)
    throw dependencyError(
      'dependency_cycle',
      `${blockerRef} 已在等待这张卡，不能互相等待`,
    );
  if (Number(existing?.open ?? 0) >= MAX_TASK_BLOCKERS)
    throw dependencyError(
      'too_many_blockers',
      `一张卡最多等待 ${MAX_TASK_BLOCKERS} 张卡`,
    );
  // A wait released earlier for the same card is replaced by the new one.
  const [added] = await db.batch([
    db
      .prepare(
        `INSERT INTO task_dependencies (project_id, task_id, blocker_task_id, created_by, created_at)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (
           SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND status <> 'shipped' AND archived_at IS NULL)
         ON CONFLICT(task_id, blocker_task_id) DO UPDATE SET
           created_by = excluded.created_by, created_at = excluded.created_at, resolved_at = NULL
         WHERE task_dependencies.resolved_at IS NOT NULL`,
      )
      .bind(
        input.projectId,
        task.id,
        blocker.id,
        input.actor.tokenId ?? input.actor.userId,
        now,
        blocker.id,
        input.projectId,
      ),
    dependencyEvent(input, now, 'dependency.added', {
      summary: `${actorName} 标记这张卡等待 ${blockerRef} 完成`,
      blocker,
    }),
  ]);
  if (!added?.meta.changes)
    throw dependencyError('blocker_done', `${blockerRef} 已完成，无需等待`);
  return { changed: true };
}

function dependencyEvent(
  input: { projectId: string; taskId: string; actor: CollabActor },
  now: number,
  kind: string,
  details: { summary: string; blocker: CardRow },
) {
  return prepareTaskActivityStatement(
    database(),
    {
      projectId: input.projectId,
      taskId: input.taskId,
      kind,
      source: input.actor.source,
      actorId: input.actor.tokenId ?? input.actor.userId,
      actorName: input.actor.agentName ?? input.actor.userName,
      actorLogin: input.actor.userLogin,
      actorAvatarUrl: input.actor.avatarUrl,
      summary: details.summary,
      metadata: {
        blocker: { id: details.blocker.id, ref: taskRef(details.blocker) },
      },
      createdAt: now,
    },
    { onlyIfPreviousStatementChanged: true },
  );
}

type ReleaseRow = {
  task_id: string;
  project_id: string;
  blockers: string;
};

type DependentRow = {
  id: string;
  task_number: number | null;
  title: string;
  status: string;
  archived_at: number | null;
  project_slug: string;
  turn_kind: 'member' | 'agent' | null;
  turn_user_id: string | null;
  turn_token_id: string | null;
  turn_reason: string | null;
  owner_id: string;
  agent_id: string | null;
  agent_sponsor_id: string | null;
  agent_name: string | null;
  agent_active: number;
  owner_name: string | null;
  turn_user_name: string | null;
  turn_agent_name: string | null;
  pending_submission: number;
};

/**
 * Release waits on cards that are now shipped or archived. When a card no
 * longer waits for anything, its turn goes back to whoever was developing it
 * (or, with nobody holding it, to its responsible agent, else its owner) and
 * they are notified. A card waiting for a decision or an acceptance keeps
 * its turn.
 */
export async function releaseTaskDependencies(now = Date.now()) {
  if (recoverySnapshot()) return 0;
  await ensureSchema();
  const db = database();
  const finished = await db
    .prepare(
      `SELECT d.task_id, d.project_id, json_group_array(json_object('id', b.id, 'number', b.task_number)) AS blockers
       FROM task_dependencies d JOIN tasks b ON b.id = d.blocker_task_id
       WHERE d.resolved_at IS NULL AND (b.status = 'shipped' OR b.archived_at IS NOT NULL)
       GROUP BY d.task_id, d.project_id LIMIT 50`,
    )
    .all<ReleaseRow>();
  let released = 0;
  for (const row of finished.results) {
    const blockers = (
      JSON.parse(row.blockers) as { id: string; number: number | null }[]
    ).map((blocker) => ({
      id: blocker.id,
      ref: taskRef({ id: blocker.id, task_number: blocker.number }),
    }));
    const resolved = await db
      .prepare(
        `UPDATE task_dependencies SET resolved_at = ?
         WHERE task_id = ? AND resolved_at IS NULL AND blocker_task_id IN (
           SELECT id FROM tasks WHERE id IN (SELECT value FROM json_each(?))
             AND (status = 'shipped' OR archived_at IS NOT NULL))`,
      )
      .bind(now, row.task_id, JSON.stringify(blockers.map((b) => b.id)))
      .run();
    if (!resolved.meta.changes) continue;
    released++;
    await handBack(row.project_id, row.task_id, blockers, now);
  }
  return released;
}

async function handBack(
  projectId: string,
  taskId: string,
  blockers: { id: string; ref: string }[],
  now: number,
) {
  const db = database();
  const task = await db
    .prepare(
      `SELECT t.id, t.task_number, t.title, t.status, t.archived_at, p.slug AS project_slug,
        t.turn_kind, t.turn_user_id, t.turn_token_id, t.turn_reason, t.owner_id,
        t.agent_id, a.sponsor_user_id AS agent_sponsor_id, a.name AS agent_name,
        CASE WHEN a.id IS NULL THEN 0 ELSE ${agentActiveSql('a.id', 't.project_id')} END AS agent_active,
        (SELECT u.name FROM project_members pm JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = t.project_id AND pm.user_id = t.owner_id) AS owner_name,
        (SELECT u.name FROM project_members pm JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = t.project_id AND pm.user_id = coalesce(t.turn_user_id, a.sponsor_user_id)) AS turn_user_name,
        (SELECT name FROM agents WHERE id = t.turn_token_id) AS turn_agent_name,
        ${pendingSubmissionSql.replaceAll('tasks.id', 't.id')} AS pending_submission
       FROM tasks t JOIN projects p ON p.id = t.project_id
       LEFT JOIN agents a ON a.id = t.agent_id AND a.project_id = t.project_id
       WHERE t.id = ? AND t.project_id = ?`,
    )
    .bind(now, taskId, projectId)
    .first<DependentRow>();
  if (!task || task.archived_at !== null || task.status === 'shipped') return;
  const stillWaiting = await db
    .prepare(
      'SELECT 1 FROM task_dependencies WHERE task_id = ? AND resolved_at IS NULL',
    )
    .bind(taskId)
    .first();
  const refs = blockers.map((blocker) => blocker.ref).join('、');
  const target = stillWaiting ? null : turnTarget(task);
  const eventId = crypto.randomUUID();
  const note = `${refs} 已完成，这张卡不再等待，可以继续。`;
  const summary = target
    ? `${refs} 已完成，Kanby 把轮次交还给 ${target.label} · ${TURN_REASON_LABELS.developing}`
    : stillWaiting
      ? `${refs} 已完成，这张卡还在等待其他卡`
      : `${refs} 已完成，这张卡不再等待`;
  const ref = taskRef(task);
  await db.batch([
    ...(target
      ? [
          db
            .prepare(
              `UPDATE tasks SET turn_kind = ?, turn_user_id = ?, turn_token_id = ?, turn_reason = 'developing',
                 turn_note = ?, turn_since = ?
               WHERE id = ? AND project_id = ? AND archived_at IS NULL AND status <> 'shipped'
                 AND turn_kind IS ? AND turn_user_id IS ? AND turn_token_id IS ? AND turn_reason IS ?
                 AND NOT ${pendingSubmissionSql}`,
            )
            .bind(
              target.kind,
              target.userId,
              target.tokenId,
              note,
              now,
              taskId,
              projectId,
              task.turn_kind,
              task.turn_user_id,
              task.turn_token_id,
              task.turn_reason,
            ),
        ]
      : []),
    prepareTaskActivityStatement(
      db,
      {
        id: eventId,
        projectId,
        taskId,
        kind: target ? 'turn.changed' : 'dependency.released',
        source: 'system',
        actorName: 'Kanby',
        summary,
        body: target ? note : null,
        metadata: {
          blockers,
          ...(target
            ? {
                from: task.turn_kind
                  ? {
                      kind: task.turn_kind,
                      userId: task.turn_user_id,
                      tokenId: task.turn_token_id,
                      reason: task.turn_reason,
                    }
                  : null,
                to: {
                  kind: target.kind,
                  userId: target.userId,
                  tokenId: target.tokenId,
                  reason: 'developing',
                  label: target.label,
                },
              }
            : {}),
        },
        createdAt: now,
      },
      target ? { onlyIfPreviousStatementChanged: true } : undefined,
    ),
    ...(target
      ? [
          prepareTaskEventNotification(
            db,
            eventId,
            {
              projectId,
              projectSlug: task.project_slug,
              taskId,
              taskRef: ref,
              taskTitle: task.title,
              kind: 'turn.changed',
              actorName: 'Kanby',
              recipients: [{ userId: target.userId, name: target.label }],
              reasonLabel: TURN_REASON_LABELS.developing,
              note,
            },
            { availableAt: now },
          ),
        ]
      : []),
  ]);
  if (target) await dispatchTaskEventNotifications();
}

/** Who gets the turn back when a card stops waiting, if anyone. */
function turnTarget(task: DependentRow) {
  if (task.pending_submission) return null;
  if (task.turn_kind) {
    if (task.turn_reason !== 'developing' && task.turn_reason !== 'blocked')
      return null;
    if (!task.turn_user_id || !task.turn_user_name) return null;
    return {
      kind: task.turn_kind,
      userId: task.turn_user_id,
      tokenId: task.turn_kind === 'agent' ? task.turn_token_id : null,
      label:
        task.turn_kind === 'agent'
          ? agentLabel(task.turn_user_name, task.turn_agent_name ?? 'agent')
          : task.turn_user_name,
    };
  }
  if (
    task.agent_id &&
    task.agent_active &&
    task.agent_sponsor_id &&
    task.turn_user_name
  )
    return {
      kind: 'agent' as const,
      userId: task.agent_sponsor_id,
      tokenId: task.agent_id,
      label: agentLabel(task.turn_user_name, task.agent_name ?? 'agent'),
    };
  if (task.owner_name)
    return {
      kind: 'member' as const,
      userId: task.owner_id,
      tokenId: null,
      label: task.owner_name,
    };
  return null;
}
