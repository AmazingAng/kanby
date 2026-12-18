import { agentLabel } from '@/lib/task-turn';
import {
  canMutateTask,
  recordAgentUpdate,
  type AgentIdentity,
} from '@/lib/agent';
import type { AuthUser } from '@/lib/auth';
import {
  splitTask,
  createAcceptanceCriterion,
  createTask,
  deleteAcceptanceCriterion,
  getProjectRole,
  getTaskById,
  getTaskForApproval,
  reorderTasks,
  setTaskArchived,
  updateAcceptanceCriterion,
  updateTask,
} from '@/lib/db';
import { userActivityActor } from '@/lib/task-activity';
import { taskCommandSchema, type TaskCommand } from '@/lib/task-command-schema';
import {
  addTaskDeliveryEvidence,
  requestTaskChanges,
  submitTaskForAcceptance,
  TaskSubmissionError,
  withdrawSubmission,
} from '@/lib/task-submissions';
import { autoAcceptIfEligible } from '@/lib/task-autonomy';
import { assignTaskAgent } from '@/lib/task-agent-assign';
import { editWork } from '@/lib/task-relations';
import { setTaskDependency } from '@/lib/task-dependencies';
import { setTaskBrief } from '@/lib/task-brief';
import {
  answerByComment,
  answerDecision,
  askDecision,
  DecisionError,
} from '@/lib/task-decisions';
import {
  agentCollabActor,
  postTaskComment,
  setTaskTurn,
  userCollabActor,
} from '@/lib/turns';

export type TaskCommandActor =
  | { kind: 'human'; user: AuthUser }
  | { kind: 'agent'; identity: AgentIdentity };

async function authorizeTaskCommandActor(
  projectId: string,
  actor: TaskCommandActor,
) {
  if (actor.kind === 'agent') {
    if (
      actor.identity.projectId === projectId &&
      actor.identity.scopes.has('task:write')
    )
      return;
  } else if (await getProjectRole(projectId, actor.user.id)) {
    return;
  }
  throw new TaskSubmissionError(403, 'forbidden', 'Forbidden');
}

type CommandResults = {
  classify: Awaited<ReturnType<typeof editWork>>;
  relate: Awaited<ReturnType<typeof editWork>>;
  split: Awaited<ReturnType<typeof splitTask>>;
  create: Awaited<ReturnType<typeof createTask>>;
  update: Awaited<ReturnType<typeof updateTask>>;
  reorder: Awaited<ReturnType<typeof reorderTasks>>;
  archive: Awaited<ReturnType<typeof setTaskArchived>>;
  restore: Awaited<ReturnType<typeof setTaskArchived>>;
  approve: Awaited<ReturnType<typeof updateTask>>;
  request_changes: Awaited<ReturnType<typeof getTaskById>>;
  submit: Awaited<ReturnType<typeof submitTaskForAcceptance>> & {
    autoAccepted: boolean;
  };
  withdraw: Awaited<ReturnType<typeof getTaskById>>;
  'evidence.add': Awaited<ReturnType<typeof addTaskDeliveryEvidence>>;
  comment: Awaited<ReturnType<typeof postTaskComment>> & {
    turnReturned: boolean;
  };
  ask: Awaited<ReturnType<typeof askDecision>>;
  'decision.answer': Awaited<ReturnType<typeof answerDecision>>;
  handoff: Awaited<ReturnType<typeof setTaskTurn>>;
  'agent.assign': Awaited<ReturnType<typeof assignTaskAgent>>;
  'dependency.set': Awaited<ReturnType<typeof setTaskDependency>>;
  'brief.set': Awaited<ReturnType<typeof setTaskBrief>>;
  'checklist.add': Awaited<ReturnType<typeof createAcceptanceCriterion>>;
  'checklist.update': Awaited<ReturnType<typeof updateAcceptanceCriterion>>;
  'checklist.remove': Awaited<ReturnType<typeof deleteAcceptanceCriterion>>;
};

export function runTaskCommand<T extends TaskCommand>(
  projectId: string,
  actor: TaskCommandActor,
  command: T,
): Promise<CommandResults[T['type']]>;
export async function runTaskCommand(
  projectId: string,
  actor: TaskCommandActor,
  command: TaskCommand,
): Promise<CommandResults[keyof CommandResults]> {
  const input = taskCommandSchema.parse(command);
  await authorizeTaskCommandActor(projectId, actor);
  const agent = actor.kind === 'agent' ? actor.identity : null;

  if (agent) {
    // Archiving is checked against the project's autonomy in setTaskArchived.
    if (input.type === 'restore')
      throw new TaskSubmissionError(
        403,
        'requires_human_archive',
        'A human must manage the task archive',
      );
    // Agents decide only deliveries submitted to them, where the project
    // lets agents accept; prepareTaskReview enforces both.
    if (input.type === 'approve' && input.mode !== 'submission')
      throw new TaskSubmissionError(
        403,
        'requires_human_acceptance',
        'Agents accept only through a submission',
      );
    if (
      input.type === 'reorder' ||
      ((input.type === 'create' || input.type === 'update') &&
        input.status === 'shipped')
    )
      throw new TaskSubmissionError(
        403,
        'requires_human_acceptance',
        'Use kanby task submit for review and explicit approval',
      );
    if (
      (input.type === 'classify' ||
        input.type === 'relate' ||
        input.type === 'split' ||
        input.type === 'update' ||
        input.type === 'submit' ||
        input.type === 'checklist.add' ||
        input.type === 'checklist.update' ||
        input.type === 'checklist.remove') &&
      !(await canMutateTask(agent, input.taskId))
    )
      throw new TaskSubmissionError(
        409,
        'claimed_by_another_agent',
        'Task is actively claimed by another Agent Token',
      );
    // Agents become owners by claiming an unowned card; members reassign.
    if (input.type === 'agent.assign')
      throw new TaskSubmissionError(
        403,
        'requires_human',
        'A member assigns the responsible agent',
      );
    if (input.type === 'decision.answer')
      throw new DecisionError(
        403,
        'requires_human',
        'The person asked answers a decision',
      );
  } else if (input.type === 'submit' || input.type === 'withdraw') {
    throw new TaskSubmissionError(
      403,
      'requires_agent',
      'An agent must submit the delivery',
    );
  } else if (input.type === 'ask') {
    throw new DecisionError(
      403,
      'requires_agent',
      'Only an agent asks for a decision',
    );
  }

  const user =
    actor.kind === 'human'
      ? actor.user
      : {
          id: actor.identity.userId,
          login: actor.identity.userLogin,
          name: actor.identity.userName,
          avatarUrl: actor.identity.userAvatarUrl,
        };
  const activityActor = agent
    ? {
        source: 'agent' as const,
        actorId: agent.tokenId,
        credentialId: agent.credentialId,
        actorName: agent.agentName,
        actorLogin: agent.userLogin,
        actorAvatarUrl: agent.userAvatarUrl,
        summaryName: agentLabel(agent.userName, agent.agentName),
      }
    : userActivityActor(user);
  const collabActor = agent ? agentCollabActor(agent) : userCollabActor(user);

  switch (input.type) {
    case 'relate':
    case 'classify':
      return editWork(projectId, input, collabActor);
    case 'split':
      return splitTask(
        user,
        projectId,
        {
          parentTaskId: input.taskId,
          expectedUpdatedAt: input.expectedUpdatedAt,
          children: input.children,
        },
        activityActor,
      );
    case 'create': {
      const task = await createTask(
        user,
        projectId,
        input,
        agent ? undefined : activityActor,
        collabActor,
      );
      if (agent)
        await recordAgentUpdate(
          agent,
          task.id,
          'created',
          `Created task: ${task.title}`,
        );
      return task;
    }
    case 'update': {
      const status =
        input.status ?? (await getTaskById(projectId, input.taskId))?.status;
      if (!status) return null;
      const task = await updateTask(projectId, {
        ...input,
        id: input.taskId,
        status,
        ownerId: input.ownerIds[0],
        agentTokenId: agent?.tokenId,
        assignmentActor: collabActor,
        activity: agent
          ? undefined
          : { actor: activityActor, editSessionId: input.editSessionId },
      });
      if (task && agent)
        await recordAgentUpdate(
          agent,
          task.id,
          'updated',
          'Updated task fields',
        );
      return task;
    }
    case 'archive':
    case 'restore':
      return setTaskArchived(
        projectId,
        input.taskId,
        input.type === 'archive',
        input.expectedUpdatedAt,
        activityActor,
        input.type === 'archive' ? input.reason : undefined,
      );
    case 'reorder':
      return reorderTasks(projectId, input.items, {
        movedTaskId: input.movedTaskId,
        actor: activityActor,
        requireClientRevision: true,
      });
    case 'approve': {
      if (input.approval && !input.expectedSubmissionId)
        throw new TaskSubmissionError(
          400,
          'invalid_approval',
          '保存验收记录需要当前提交版本，请刷新卡片后重试',
        );
      const miniLegacy = input.mode === 'mini_legacy';
      if (miniLegacy && input.approval)
        throw new TaskSubmissionError(
          400,
          'invalid_approval',
          '旧版小程序验收不支持验收记录，请使用提交验收模式',
        );
      const task = await getTaskForApproval(projectId, input.taskId);
      if (!task) return null;
      if (miniLegacy && task.status !== 'building')
        throw new TaskSubmissionError(
          409,
          'not_ready_for_acceptance',
          '请先完成开发和全部验收项',
        );
      return updateTask(projectId, {
        ...task,
        status: 'shipped',
        expectedUpdatedAt: input.expectedUpdatedAt,
        requireSubmission: !miniLegacy,
        expectedSubmissionId: input.expectedSubmissionId,
        acceptCurrentVersion: input.acceptCurrentVersion,
        approval: input.approval,
        requireCompleteChecklist: miniLegacy,
        activity: { actor: activityActor },
      });
    }
    case 'request_changes':
      if (!(await getTaskById(projectId, input.taskId))) return null;
      await requestTaskChanges(
        projectId,
        input.taskId,
        activityActor,
        input.expectedUpdatedAt,
        input.reason,
        input.expectedSubmissionId,
      );
      return getTaskById(projectId, input.taskId);
    case 'submit': {
      const result = await submitTaskForAcceptance({
        ...input,
        projectId,
        actor: collabActor,
      });
      return {
        ...result,
        autoAccepted: await autoAcceptIfEligible(projectId, input.taskId),
      };
    }
    case 'withdraw':
      await withdrawSubmission({ ...input, projectId, actor: collabActor });
      return getTaskById(projectId, input.taskId);
    case 'evidence.add':
      return addTaskDeliveryEvidence({
        ...input,
        projectId,
        actor: collabActor,
      });
    case 'comment': {
      const result = await postTaskComment({
        ...input,
        projectId,
        actor: collabActor,
      });
      // A member's comment on a card an agent handed them for a decision or
      // an unblock hands it back; the agent reads whether it is an answer, a
      // follow-up or a request to pause.
      const turnReturned = agent
        ? false
        : await answerByComment({
            projectId,
            taskId: input.taskId,
            user,
            body: input.body,
          });
      return { ...result, turnReturned };
    }
    case 'ask':
      return askDecision({ ...input, projectId, actor: collabActor });
    case 'decision.answer':
      return answerDecision({ ...input, projectId, user });
    case 'handoff':
      return setTaskTurn({ ...input, projectId, actor: collabActor });
    case 'agent.assign':
      return assignTaskAgent({ ...input, projectId, user });
    case 'dependency.set':
      return setTaskDependency({ ...input, projectId, actor: collabActor });
    case 'brief.set':
      return setTaskBrief({ ...input, projectId, actor: collabActor });
    case 'checklist.add':
      return createAcceptanceCriterion(
        projectId,
        input.taskId,
        input.body,
        input.expectedTaskUpdatedAt,
        activityActor,
        input.configuration,
      );
    case 'checklist.update':
      return updateAcceptanceCriterion(
        projectId,
        input.taskId,
        input,
        activityActor,
      );
    case 'checklist.remove':
      return deleteAcceptanceCriterion(
        projectId,
        input.taskId,
        input,
        activityActor,
      );
  }
}
