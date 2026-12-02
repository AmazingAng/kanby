import {
  database,
  getTaskById,
  TaskRevisionConflictError,
  updateTask,
} from '@/lib/db';
import type { TaskActivityActor } from '@/lib/db';
import { getProjectAutonomy } from '@/lib/project-autonomy';
import { TaskSubmissionError } from '@/lib/task-submissions';

export const KANBY_SYSTEM_ACTOR: TaskActivityActor = {
  source: 'system',
  actorId: 'kanby',
  actorName: 'Kanby 自动验收',
  actorLogin: 'kanby',
  actorAvatarUrl: null,
};

type Eligibility = {
  human_items: number;
  open_items: number;
  verified_items: number;
  required_prs: number;
  unmerged_prs: number;
};

/**
 * In an autonomous project, accepts a pending delivery that machines have
 * fully verified: every checklist item is checked, none needs a human, every
 * required PR is merged, and there is at least one agent/CI check or merged
 * PR behind it. Anything else waits for its acceptor. Returns whether the
 * card was accepted.
 */
export async function autoAcceptIfEligible(projectId: string, taskId: string) {
  const db = database();
  if ((await getProjectAutonomy(projectId, db)) !== 'autonomous') return false;
  const facts = await db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM task_acceptance_items WHERE task_id = ? AND project_id = ? AND verifier = 'human') AS human_items,
        (SELECT COUNT(*) FROM task_acceptance_items WHERE task_id = ? AND project_id = ? AND completed = 0) AS open_items,
        (SELECT COUNT(*) FROM task_acceptance_items WHERE task_id = ? AND project_id = ?
          AND verifier IN ('agent', 'ci') AND completed = 1) AS verified_items,
        (SELECT COUNT(*) FROM github_task_links WHERE task_id = ? AND project_id = ?
          AND kind = 'pull_request' AND delivery_role = 'required') AS required_prs,
        (SELECT COUNT(*) FROM github_task_links WHERE task_id = ? AND project_id = ?
          AND kind = 'pull_request' AND delivery_role = 'required' AND state <> 'merged') AS unmerged_prs`,
    )
    .bind(
      taskId,
      projectId,
      taskId,
      projectId,
      taskId,
      projectId,
      taskId,
      projectId,
      taskId,
      projectId,
    )
    .first<Eligibility>();
  if (
    !facts ||
    facts.human_items > 0 ||
    facts.open_items > 0 ||
    facts.unmerged_prs > 0 ||
    facts.verified_items + facts.required_prs === 0
  )
    return false;
  const task = await getTaskById(projectId, taskId);
  if (!task?.submission || task.submission.state !== 'pending') return false;
  const checks = [
    facts.verified_items ? `${facts.verified_items} 项 Agent/CI 验收` : '',
    facts.required_prs ? `${facts.required_prs} 个必需 PR 已合并` : '',
  ].filter(Boolean);
  try {
    const accepted = await updateTask(projectId, {
      ...task,
      ownerId: task.owner.id,
      ownerIds: task.owners.map((owner) => owner.id),
      status: 'shipped',
      expectedUpdatedAt: task.updatedAt,
      requireSubmission: true,
      expectedSubmissionId: task.submission.id,
      approval: {
        note: `项目为自主交付，验证已全部通过：${checks.join('，')}`,
      },
      activity: { actor: KANBY_SYSTEM_ACTOR },
    });
    return accepted?.status === 'shipped';
  } catch (error) {
    // Stage reviews, open subtasks or a concurrent change leave the delivery
    // with its acceptor.
    if (
      error instanceof TaskSubmissionError ||
      error instanceof TaskRevisionConflictError
    )
      return false;
    throw error;
  }
}
