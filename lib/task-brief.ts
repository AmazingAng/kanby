import { database, ensureSchema } from '@/lib/db';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import { TaskSubmissionError } from '@/lib/task-submissions';
import { actorDisplayName, type CollabActor } from '@/lib/turns';

import { MAX_TASK_BRIEF_LENGTH } from '@/lib/task-brief-row';

/**
 * Replace the card's brief as a whole, or clear it with an empty text. Like
 * a turn change, it leaves `updated_at` alone so it never conflicts with an
 * edit in progress. Writing the same text again changes nothing.
 */
export async function setTaskBrief(input: {
  projectId: string;
  taskId: string;
  brief: string;
  actor: CollabActor;
}) {
  await ensureSchema();
  const db = database();
  const text = input.brief.trim();
  if (text.length > MAX_TASK_BRIEF_LENGTH)
    throw new TaskSubmissionError(
      400,
      'invalid_brief',
      `当前状态最多 ${MAX_TASK_BRIEF_LENGTH} 字`,
    );
  const now = Date.now();
  const actorName = actorDisplayName(input.actor);
  const [changed] = await db.batch([
    db
      .prepare(
        `UPDATE tasks SET brief = ?, brief_updated_at = ?, brief_updated_by = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND brief IS NOT ?`,
      )
      .bind(
        text || null,
        text ? now : null,
        text ? actorName : null,
        input.taskId,
        input.projectId,
        text || null,
      ),
    prepareTaskActivityStatement(
      db,
      {
        projectId: input.projectId,
        taskId: input.taskId,
        kind: 'brief.updated',
        source: input.actor.source,
        actorId: input.actor.tokenId ?? input.actor.userId,
        actorName: input.actor.agentName ?? input.actor.userName,
        actorLogin: input.actor.userLogin,
        actorAvatarUrl: input.actor.avatarUrl,
        summary: text
          ? `${actorName} 更新了当前状态`
          : `${actorName} 清空了当前状态`,
        body: text || null,
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  ]);
  if (!changed?.meta.changes) {
    const exists = await db
      .prepare(
        'SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL',
      )
      .bind(input.taskId, input.projectId)
      .first();
    if (!exists)
      throw new TaskSubmissionError(404, 'not_found', '卡片不存在或已归档');
  }
  return { changed: Boolean(changed?.meta.changes) };
}
