import { listStageReviews, runStageReview } from '@/lib/stage-reviews';
import { stageCommandSchema } from '@/lib/stage-review-schema';
import {
  AcceptanceCriterionRevisionConflictError,
  getProjectRole,
  getTask,
  listProjects,
  listTasks,
  TaskRevisionConflictError,
} from '@/lib/db';
import {
  TaskSubmissionError,
  dispatchTaskEventNotifications,
} from '@/lib/task-submissions';
import { listTaskActivity } from '@/lib/task-activity';
import { runTaskCommand } from '@/lib/task-commands';
import {
  listTaskDecisions,
  MAX_DECISION_ANSWER_LENGTH,
} from '@/lib/task-decisions';
import { listTurnQueue } from '@/lib/turns';
import {
  MiniError,
  miniBody,
  miniBoundary,
  miniJson,
  miniRateLimit,
  miniString,
  miniUser,
} from '@/lib/weixin-mini';
import {
  criterionEvidence,
  CriterionVerificationError,
} from '@/lib/acceptance-verification';

export const dynamic = 'force-dynamic';
async function project(userId: string, value: unknown) {
  const id = miniString(value);
  if (!(await getProjectRole(id, userId)))
    throw new MiniError(403, '没有此项目的访问权限');
  return id;
}
async function taskInProject(projectId: string, value: unknown) {
  const id = miniString(value);
  const task = await getTask(projectId, id);
  if (!task) throw new MiniError(404, '卡片不存在或已归档');
  return task;
}
export async function GET(request: Request) {
  return miniBoundary(async () => {
    const user = await miniUser(request);
    const query = new URL(request.url).searchParams;
    if (!query.has('projectId'))
      return miniJson({ user, projects: await listProjects(user.id) });
    const projectId = await project(user.id, query.get('projectId'));
    if (!query.has('taskId') && query.get('view') === 'board')
      return miniJson({ tasks: await listTasks(projectId) });
    if (!query.has('taskId'))
      return miniJson({
        items: await listTurnQueue({
          projectId,
          userId: user.id,
          // Released mini program versions do not know resubmit entries.
          resubmits: false,
        }),
      });
    const task = await taskInProject(projectId, query.get('taskId'));
    let activity;
    try {
      activity = await listTaskActivity({
        projectId,
        taskId: task.id,
        cursor: query.get('cursor'),
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid activity cursor')
        throw new MiniError(400, '无效的活动分页');
      throw error;
    }
    return miniJson({
      task,
      decision:
        task.turn?.kind === 'member' &&
        task.turn.user.id === user.id &&
        task.turn.reason === 'awaiting_decision'
          ? ((await listTaskDecisions(projectId, task.id)).find(
              (d) =>
                d.targetUserId === user.id &&
                d.status === 'open' &&
                d.createdAt === task.turn?.since,
            ) ?? null)
          : null,
      reviews: await listStageReviews(projectId, task.id),
      activity: { items: activity.events, nextCursor: activity.nextCursor },
    });
  });
}
function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new MiniError(400, '缺少卡片版本，请刷新');
  return value;
}
export async function POST(request: Request) {
  return miniBoundary(async () => {
    const user = await miniUser(request);
    const body = await miniBody(request);
    const projectId = await project(user.id, body.projectId);
    const task = await taskInProject(projectId, body.taskId);
    await miniRateLimit(`write:${user.id}`, 60);
    if (body.action === 'stage_review') {
      const command = stageCommandSchema.safeParse({
        ...(typeof body.review === 'object' && body.review ? body.review : {}),
        taskId: task.id,
      });
      if (!command.success) throw new MiniError(400, '无效的阶段验收操作');
      if (!['approve', 'request_changes'].includes(command.data.action))
        throw new MiniError(400, '请在网页或 CLI 发起或重新提交阶段验收');
      try {
        const result = await runStageReview(
          projectId,
          {
            kind: 'human',
            userId: user.id,
            actorId: user.id,
            name: user.name,
          },
          command.data,
        );
        await dispatchTaskEventNotifications();
        return miniJson(result);
      } catch (error) {
        if (error instanceof TaskSubmissionError)
          return miniJson(
            { error: error.message, code: error.code },
            error.status,
          );
        throw error;
      }
    }
    if (body.action === 'answer') {
      try {
        return miniJson(
          await runTaskCommand(
            projectId,
            { kind: 'human', user },
            {
              type: 'decision.answer',
              taskId: task.id,
              decisionId: miniString(body.decisionId),
              answer: miniString(body.answer, MAX_DECISION_ANSWER_LENGTH),
            },
          ),
        );
      } catch (error) {
        if (error instanceof TaskSubmissionError)
          return miniJson(
            { error: error.message, code: error.code },
            error.status,
          );
        throw error;
      }
    }
    if (body.action === 'comment') {
      const result = await runTaskCommand(
        projectId,
        { kind: 'human', user },
        {
          type: 'comment',
          taskId: task.id,
          body: miniString(body.body, 2000),
        },
      );
      return miniJson({ event: result.event }, 201);
    }
    if (body.action !== 'check' && body.action !== 'accept')
      throw new MiniError(400, '未知的卡片操作');
    const expected = revision(body.updatedAt);
    if (task.updatedAt !== expected)
      throw new MiniError(409, '卡片已更新，请刷新后重试');
    try {
      if (body.action === 'check') {
        const evidence = criterionEvidence(body.evidence);
        if (evidence === null)
          throw new MiniError(400, '请提供验收证据，文字最多 1000 字');
        if (typeof body.completed !== 'boolean')
          throw new MiniError(400, '无效的验收项状态');
        const result = await runTaskCommand(
          projectId,
          { kind: 'human', user },
          {
            type: 'checklist.update',
            taskId: task.id,
            id: miniString(body.id),
            completed: body.completed,
            evidence,
            expectedUpdatedAt: revision(body.itemUpdatedAt),
            expectedTaskUpdatedAt: expected,
          },
        );
        if (!result) throw new MiniError(404, '验收项不存在');
        return miniJson(result);
      }
      const result = await runTaskCommand(
        projectId,
        { kind: 'human', user },
        {
          type: 'approve',
          taskId: task.id,
          expectedUpdatedAt: expected,
          mode: 'mini_legacy',
        },
      );
      if (!result) throw new MiniError(409, '卡片或负责人已变化，请刷新');
      return miniJson({ task: result });
    } catch (error) {
      if (
        error instanceof TaskSubmissionError ||
        error instanceof CriterionVerificationError
      )
        return miniJson(
          { error: error.message, code: error.code },
          error.status,
        );
      if (
        error instanceof TaskRevisionConflictError ||
        error instanceof AcceptanceCriterionRevisionConflictError
      )
        throw new MiniError(409, '卡片已更新，请刷新后重试');
      throw error;
    }
  });
}
