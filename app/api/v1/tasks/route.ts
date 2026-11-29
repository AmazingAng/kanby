import {
  authenticateAgent,
  abortIdempotentRequest,
  beginIdempotentRequest,
  canMutateTask,
  claimTask,
  completeIdempotentRequest,
  getTaskClaim,
  heartbeatTask,
  listAgentUpdates,
  publicTask,
  recordAgentUpdate,
  releaseTask,
  resolveAgentTask,
  validColumn,
} from '@/lib/agent';
import {
  AcceptanceCriteriaLimitError,
  AcceptanceCriterionRevisionConflictError,
  createAcceptanceCriterion,
  createTask,
  deleteAcceptanceCriterion,
  getTaskById,
  listTasks,
  splitTask,
  TaskClaimConflictError,
  TaskHierarchyError,
  TaskRevisionConflictError,
  updateAcceptanceCriterion,
  updateTask,
  type TaskRecord,
  type TaskTag,
} from '@/lib/db';
import { selectedGitHubRepository, saveGitHubTaskLink } from '@/lib/github-db';
import {
  agentGitHubIssueRouting,
  routeGitHubIssue,
} from '@/lib/github-issue-publications';
import {
  getGitHubAppConfig,
  getGitHubLinkedItem,
  parseGitHubItemUrl,
} from '@/lib/github';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

import { parseTaskDueDate } from '@/lib/task-due';
import {
  agentCollabActor,
  agentTaskThread,
  isTurnReason,
  markTaskRead,
  MAX_COMMENT_LENGTH,
  MAX_TURN_NOTE_LENGTH,
  parseEventPosition,
  parseTargetSpec,
  postTaskComment,
  resolveTarget,
  setTaskTurn,
  TurnTaskNotFoundError,
  type EventPosition,
  type TurnTarget,
} from '@/lib/turns';
import {
  addTaskDeliveryEvidence,
  parseDeliveryEvidence,
  submitTaskForAcceptance,
  TaskSubmissionError,
} from '@/lib/task-submissions';
import type { AgentIdentity } from '@/lib/agent';

import {
  criterionConfiguration,
  criterionEvidence,
  CriterionVerificationError,
} from '@/lib/acceptance-verification';

export const dynamic = 'force-dynamic';

const tags = new Set<TaskTag>(['产品', '设计', '代码', '增长']);
const checklistActions = new Set([
  'checklist.add',
  'checklist.edit',
  'checklist.check',
  'checklist.uncheck',
  'checklist.remove',
]);

function fail(code: string, message: string, status: number) {
  return Response.json({ ok: false, error: { code, message } }, { status });
}

async function agentJsonBody(request: Request) {
  if (!isJsonContentType(request))
    return {
      ok: false as const,
      response: fail(
        'json_required',
        'Content-Type must be application/json',
        415,
      ),
    };
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok) {
    const tooLarge = parsed.reason === 'too_large';
    return {
      ok: false as const,
      response: fail(
        tooLarge ? 'payload_too_large' : 'invalid_json',
        tooLarge
          ? 'Request body is too large'
          : 'Request body must be a JSON object',
        tooLarge ? 413 : 400,
      ),
    };
  }
  return { ok: true as const, body: parsed.body, text: parsed.text };
}

async function authenticated(
  request: Request,
  scope: 'task:read' | 'task:write',
) {
  const identity = await authenticateAgent(request, scope);
  return (
    identity ??
    fail(
      'unauthorized',
      'Invalid, expired, or insufficiently scoped Agent Token',
      401,
    )
  );
}

async function taskByReference(projectId: string, reference: string) {
  const id = await resolveAgentTask(projectId, reference);
  return id ? getTaskById(projectId, id) : null;
}

function idempotencyKey(request: Request) {
  const value = request.headers.get('idempotency-key')?.trim() ?? '';
  return value.length >= 8 && value.length <= 128 ? value : null;
}

async function idempotent(
  identity: { tokenId: string },
  request: Request,
  operation: string,
  requestBody: string,
) {
  const key = idempotencyKey(request);
  if (!key) return { kind: 'none' as const };
  return beginIdempotentRequest(identity.tokenId, key, operation, requestBody);
}

function replay(decision: Awaited<ReturnType<typeof idempotent>>) {
  if (decision.kind === 'cached')
    return Response.json(decision.response, { status: decision.status });
  if (decision.kind === 'conflict')
    return fail(
      'idempotency_conflict',
      'Idempotency key was used for another operation or payload',
      409,
    );
  if (decision.kind === 'in_progress')
    return fail(
      'idempotency_in_progress',
      'A request with this idempotency key is still in progress',
      409,
    );
  return null;
}

type ThreadOptions = {
  markRead: boolean;
  after: EventPosition | null;
  unreadLimit: number | undefined;
  threadCursor: EventPosition | null;
  threadLimit: number | undefined;
};

async function detailedTask(
  task: TaskRecord,
  identity: AgentIdentity,
  options: ThreadOptions,
) {
  const [claim, updates, conversation, githubIssue] = await Promise.all([
    getTaskClaim(task.id),
    listAgentUpdates(task.id),
    agentTaskThread({
      projectId: identity.projectId,
      taskId: task.id,
      readerId: identity.tokenId,
      after: options.after,
      unreadLimit: options.unreadLimit,
      threadCursor: options.threadCursor,
      threadLimit: options.threadLimit,
    }),
    agentGitHubIssueRouting(identity.projectId, task.id),
  ]);
  // Only what was delivered counts as read; the rest stays unread.
  if (options.markRead && conversation.unreadEnd)
    await markTaskRead(
      identity.projectId,
      task.id,
      identity.tokenId,
      conversation.unreadEnd,
    );
  return {
    ...publicTask(task),
    claim,
    updates,
    githubIssue,
    turn: task.turn ?? null,
    thread: conversation.thread,
    threadNextCursor: conversation.threadNextCursor,
    unread: conversation.unread,
    unreadHasMore: conversation.unreadHasMore,
    unreadNextCursor: conversation.unreadNextCursor,
    lastRead: conversation.lastRead,
    lastReadAt: conversation.lastReadAt,
  };
}

function optionalLimit(value: string | null) {
  if (value === null) return { ok: true as const, value: undefined };
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 50
    ? { ok: true as const, value: parsed }
    : { ok: false as const };
}

/** `@login`, `@login/agent`, `@login/<agent>`, `owner`, `self` or `none`. */
async function handoffTarget(
  identity: AgentIdentity,
  value: unknown,
): Promise<TurnTarget | null | 'invalid'> {
  if (typeof value !== 'string' || value.length > 100) return 'invalid';
  const spec = value.trim();
  if (spec === 'none') return null;
  if (spec === 'owner')
    return { kind: 'member', userId: identity.userId, tokenId: null };
  if (spec === 'self')
    return {
      kind: 'agent',
      userId: identity.userId,
      tokenId: identity.tokenId,
    };
  const parsed = parseTargetSpec(spec);
  if (!parsed) return 'invalid';
  const target = await resolveTarget(identity.projectId, parsed);
  if (!target) return 'invalid';
  return { kind: target.kind, userId: target.userId, tokenId: target.tokenId };
}

export async function GET(request: Request) {
  const auth = await authenticated(request, 'task:read');
  if (auth instanceof Response) return auth;
  const params = new URL(request.url).searchParams;
  const reference = params.get('id');
  if (reference) {
    const task = await taskByReference(auth.projectId, reference);
    if (!task)
      return fail(
        'not_found',
        'Task reference was not found or is ambiguous',
        404,
      );
    const unreadLimit = optionalLimit(params.get('unreadLimit'));
    const threadLimit = optionalLimit(params.get('threadLimit'));
    const after = parseEventPosition(params.get('after'));
    const threadCursor = parseEventPosition(params.get('threadCursor'));
    if (
      !unreadLimit.ok ||
      !threadLimit.ok ||
      (params.get('after') && !after) ||
      (params.get('threadCursor') && !threadCursor)
    )
      return fail(
        'invalid_page',
        'unreadLimit/threadLimit must be 1–50; after/threadCursor must be cursors returned by this API',
        400,
      );
    return Response.json(
      {
        ok: true,
        data: await detailedTask(task, auth, {
          markRead: params.get('markRead') !== '0',
          after,
          unreadLimit: unreadLimit.value,
          threadCursor,
          threadLimit: threadLimit.value,
        }),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const status = params.get('status');
  if (status && !validColumn(status))
    return fail(
      'invalid_status',
      'Status must be ideas, building, or shipped',
      400,
    );
  const tasks = (await listTasks(auth.projectId)).filter(
    (task) => !status || task.status === status,
  );
  return Response.json(
    { ok: true, data: tasks.map(publicTask) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: Request) {
  const auth = await authenticated(request, 'task:write');
  if (auth instanceof Response) return auth;
  const parsed = await agentJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const requestBody = parsed.text;
  const body = parsed.body;
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const status = validColumn(body.status) ? body.status : 'ideas';
  if (status === 'shipped')
    return fail(
      'requires_human_acceptance',
      'Use kanby task submit for human acceptance',
      403,
    );
  if (!title || title.length > 160)
    return fail(
      'invalid_task',
      'Title is required and must be at most 160 characters',
      400,
    );
  const due = typeof body.due === 'string' ? body.due.trim() : undefined;
  if (
    (body.due !== undefined && typeof body.due !== 'string') ||
    (due && !parseTaskDueDate(due))
  )
    return fail(
      'invalid_due',
      'Due must be a valid YYYY-MM-DD date or an empty string',
      400,
    );
  const idempotency = await idempotent(
    auth,
    request,
    'task:create',
    requestBody,
  );
  const replayed = replay(idempotency);
  if (replayed) return replayed;
  let task = await createTask(
    {
      id: auth.userId,
      login: auth.userLogin,
      name: auth.userName,
      avatarUrl: auth.userAvatarUrl,
    },
    auth.projectId,
    { title, status, due },
  );
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note)
    task =
      (await updateTask(auth.projectId, {
        id: task.id,
        title: task.title,
        note: note.slice(0, 2000),
        due: task.due,
        tag: task.tag,
        ownerId: task.owner.id,
        status: task.status,
        expectedUpdatedAt: task.updatedAt,
      })) ?? task;
  await recordAgentUpdate(
    auth,
    task.id,
    'created',
    `Created task: ${task.title}`,
  );
  const response = { ok: true, data: publicTask(task) };
  if (idempotency.kind === 'acquired')
    await completeIdempotentRequest(idempotency.reservation, response, 201);
  return Response.json(response, { status: 201 });
}

export async function PATCH(request: Request) {
  const auth = await authenticated(request, 'task:write');
  if (auth instanceof Response) return auth;
  const parsed = await agentJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const requestBody = parsed.text;
  const body = parsed.body;
  const action = typeof body.action === 'string' ? body.action : 'update';
  const reference = typeof body.id === 'string' ? body.id.trim() : '';
  if (action === 'archive')
    return fail(
      'requires_human_archive',
      'Run kanby task archive <ref> to prepare a human confirmation link',
      403,
    );
  if (action === 'complete')
    return fail(
      'complete_removed',
      'Run kanby task submit <ref> --evidence <evidence> to request human acceptance',
      410,
    );
  if (action === 'update' && body.status === 'shipped')
    return fail(
      'requires_human_acceptance',
      'Use kanby task submit for human acceptance',
      403,
    );
  if (!reference)
    return fail('invalid_task', 'Task id or ref is required', 400);
  const task = await taskByReference(auth.projectId, reference);
  if (!task)
    return fail(
      'not_found',
      'Task reference was not found or is ambiguous',
      404,
    );
  if (
    // Claims guard code work and card structure only. Progress, comments,
    // handoffs and attachments stay open so reviewers can always speak.
    (['update', 'link', 'split'].includes(action) ||
      action === 'submit' ||
      (action === 'handoff' && body.reason === 'awaiting_acceptance') ||
      checklistActions.has(action)) &&
    !(await canMutateTask(auth, task.id))
  ) {
    return fail(
      'claimed_by_another_agent',
      'Task is actively claimed by another Agent Token',
      409,
    );
  }
  const idempotency = await idempotent(
    auth,
    request,
    `task:${action}`,
    requestBody,
  );
  const replayed = replay(idempotency);
  if (replayed) return replayed;
  const reject = async (code: string, message: string, status: number) => {
    if (idempotency.kind === 'acquired')
      await abortIdempotentRequest(idempotency.reservation);
    return fail(code, message, status);
  };

  let response: unknown;
  try {
    if (action === 'claim') {
      const result = await claimTask(
        auth,
        task.id,
        Number(body.leaseMinutes) || 15,
      );
      if (!result.ok) {
        return reject(
          'already_claimed',
          `Task is claimed by ${result.agentName} until ${new Date(result.leaseExpiresAt).toISOString()}`,
          409,
        );
      }
      await recordAgentUpdate(
        auth,
        task.id,
        'claimed',
        `Claimed for ${Number(body.leaseMinutes) || 15} minutes`,
      );
      response = { ok: true, data: { task: publicTask(task), claim: result } };
    } else if (action === 'heartbeat') {
      const claim = await heartbeatTask(
        auth,
        task.id,
        Number(body.leaseMinutes) || 15,
      );
      if (!claim)
        return reject(
          'not_claimed',
          'This Agent Token does not hold an active claim',
          409,
        );
      await recordAgentUpdate(
        auth,
        task.id,
        'heartbeat',
        `Heartbeat extended for ${Number(body.leaseMinutes) || 15} minutes`,
        undefined,
        true,
      );
      response = { ok: true, data: { task: publicTask(task), claim } };
    } else if (action === 'release') {
      if (!(await releaseTask(auth, task.id)))
        return reject(
          'not_claimed',
          'This Agent Token does not hold the claim',
          409,
        );
      await recordAgentUpdate(auth, task.id, 'released', 'Released task claim');
      response = { ok: true, data: publicTask(task) };
    } else if (action === 'progress') {
      const message =
        typeof body.message === 'string' ? body.message.trim() : '';
      if (!message || message.length > 1000)
        return reject(
          'invalid_progress',
          'Progress message is required and must be at most 1000 characters',
          400,
        );
      const update = await recordAgentUpdate(
        auth,
        task.id,
        'progress',
        message,
      );
      response = { ok: true, data: update };
    } else if (action === 'comment') {
      const comment = typeof body.body === 'string' ? body.body.trim() : '';
      if (!comment || comment.length > MAX_COMMENT_LENGTH)
        return reject(
          'invalid_comment',
          `Comment body is required and must be at most ${MAX_COMMENT_LENGTH} characters`,
          400,
        );
      const result = await postTaskComment({
        projectId: auth.projectId,
        taskId: task.id,
        body: comment,
        actor: agentCollabActor(auth),
      });
      response = {
        ok: true,
        data: {
          event: result.event,
          mentions: result.mentions.map((mention) => ({
            kind: mention.kind,
            login: mention.login,
            userId: mention.userId,
            tokenId: mention.tokenId,
          })),
        },
      };
    } else if (action === 'evidence.add') {
      const evidence = parseDeliveryEvidence([body.evidence])?.[0];
      if (!evidence)
        return reject(
          'invalid_evidence',
          'Provide an evidence link or description up to 500 characters',
          400,
        );
      response = {
        ok: true,
        data: await addTaskDeliveryEvidence({
          projectId: auth.projectId,
          taskId: task.id,
          actor: agentCollabActor(auth),
          evidence,
        }),
      };
    } else if (
      action === 'submit' ||
      (action === 'handoff' && body.reason === 'awaiting_acceptance')
    ) {
      const target =
        body.to === undefined || body.to === 'owner'
          ? { kind: 'member', userId: task.owner.id }
          : await handoffTarget(auth, body.to);
      if (!target || target === 'invalid' || target.kind !== 'member')
        return reject(
          'invalid_acceptor',
          'Use --to owner or @login to choose a human reviewer',
          400,
        );
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      const evidence = parseDeliveryEvidence(
        body.evidence === undefined ? [] : body.evidence,
      );
      if (
        !evidence ||
        (body.note !== undefined && typeof body.note !== 'string') ||
        note.length > MAX_TURN_NOTE_LENGTH
      )
        return reject(
          'invalid_submission',
          'Provide up to 12 delivery evidence entries of 500 characters and a valid handoff note',
          400,
        );
      const result = await submitTaskForAcceptance({
        projectId: auth.projectId,
        taskId: task.id,
        actor: agentCollabActor(auth),
        acceptorId: target.userId,
        note: note || null,
        evidence,
        release: body.release !== false,
      });
      const updated = await getTaskById(auth.projectId, task.id);
      if (!updated) return reject('not_found', 'Task no longer exists', 404);
      response = {
        ok: true,
        data: {
          task: publicTask(updated),
          turn: updated.turn,
          rejected: false,
          released: result.released,
          ...(action === 'handoff' ? { deprecated: 'use submit' } : {}),
        },
      };
    } else if (action === 'handoff') {
      const target = await handoffTarget(auth, body.to);
      if (target === 'invalid')
        return reject(
          'invalid_target',
          'to must be @login, @login/agent, @login/<agent name>, owner, self, or none, naming a project member',
          400,
        );
      const reason = body.reason === undefined ? 'developing' : body.reason;
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      if (
        (target && !isTurnReason(reason)) ||
        (body.note !== undefined && typeof body.note !== 'string') ||
        note.length > MAX_TURN_NOTE_LENGTH
      )
        return reject(
          'invalid_handoff',
          `reason must be developing, awaiting_acceptance, awaiting_decision, blocked, or awaiting_review; note at most ${MAX_TURN_NOTE_LENGTH} characters`,
          400,
        );
      const result = await setTaskTurn({
        projectId: auth.projectId,
        taskId: task.id,
        target,
        reason: target && isTurnReason(reason) ? reason : null,
        note: note || null,
        actor: agentCollabActor(auth),
      });
      if (!result)
        return reject('invalid_target', 'Handoff target is not available', 400);
      const released =
        body.release !== false &&
        !(target?.kind === 'agent' && target.tokenId === auth.tokenId) &&
        (await releaseTask(auth, task.id));
      if (released)
        await recordAgentUpdate(
          auth,
          task.id,
          'released',
          'Released task claim',
        );
      response = {
        ok: true,
        data: {
          task: publicTask({ ...task, turn: result.turn ?? undefined }),
          turn: result.turn,
          rejected: result.rejected,
          released,
        },
      };
    } else if (action === 'split') {
      const rawTitles = Array.isArray(body.titles) ? body.titles : [];
      const titles = rawTitles.map((title) =>
        typeof title === 'string' ? title.trim() : null,
      );
      if (
        titles.length < 1 ||
        titles.length > 20 ||
        titles.some((title) => !title || title.length > 160)
      )
        return reject(
          'invalid_subtasks',
          'Provide 1–20 non-empty titles of at most 160 characters',
          400,
        );
      const result = await splitTask(
        {
          id: auth.userId,
          login: auth.userLogin,
          name: auth.userName,
          avatarUrl: auth.userAvatarUrl,
        },
        auth.projectId,
        {
          parentTaskId: task.id,
          expectedUpdatedAt: task.updatedAt,
          titles: titles as string[],
        },
        {
          source: 'agent',
          actorId: auth.tokenId,
          actorName: auth.agentName,
          actorLogin: auth.userLogin,
          actorAvatarUrl: auth.userAvatarUrl,
        },
      );
      if (!result) return reject('not_found', 'Task no longer exists', 404);
      response = {
        ok: true,
        data: {
          parentUpdatedAt: result.parentUpdatedAt,
          tasks: result.tasks.map(publicTask),
        },
      };
    } else if (checklistActions.has(action)) {
      const configuration = criterionConfiguration(
        body.verifier,
        body.workflow,
      );
      const evidence = criterionEvidence(body.evidence);
      if (configuration === null || evidence === null)
        return reject(
          'invalid_verification',
          'Provide a supported verifier, workflow ID for CI, and nonempty evidence',
          400,
        );
      if (
        configuration &&
        action !== 'checklist.add' &&
        action !== 'checklist.edit'
      )
        return reject(
          'invalid_verification',
          'Set the verifier when adding or editing a criterion',
          400,
        );
      if (evidence !== undefined && action !== 'checklist.check')
        return reject(
          'invalid_verification',
          'Attach verification evidence when checking the item',
          400,
        );
      const actor = {
        source: 'agent' as const,
        actorId: auth.tokenId,
        actorName: auth.agentName,
        actorLogin: auth.userLogin,
        actorAvatarUrl: auth.userAvatarUrl,
      };
      if (action === 'checklist.add') {
        const criterionBody =
          typeof body.body === 'string' ? body.body.trim() : '';
        if (!criterionBody || criterionBody.length > 240)
          return reject(
            'invalid_criterion',
            'Acceptance criterion is required and must be at most 240 characters',
            400,
          );
        const result = await createAcceptanceCriterion(
          auth.projectId,
          task.id,
          criterionBody,
          task.updatedAt,
          actor,
          configuration,
        );
        if (!result) return reject('not_found', 'Task no longer exists', 404);
        response = { ok: true, data: result };
      } else {
        const criterionId =
          typeof body.criterionId === 'string' ? body.criterionId.trim() : '';
        const criterion = task.acceptanceCriteria.find(
          (item) => item.id === criterionId,
        );
        if (!criterion)
          return reject(
            'criterion_not_found',
            'Acceptance criterion was not found on this task',
            404,
          );
        if (action === 'checklist.remove') {
          const result = await deleteAcceptanceCriterion(
            auth.projectId,
            task.id,
            {
              id: criterion.id,
              expectedUpdatedAt: criterion.updatedAt,
              expectedTaskUpdatedAt: task.updatedAt,
            },
            actor,
          );
          if (!result)
            return reject(
              'criterion_not_found',
              'Acceptance criterion no longer exists',
              404,
            );
          response = { ok: true, data: result };
        } else {
          const criterionBody =
            action === 'checklist.edit' && typeof body.body === 'string'
              ? body.body.trim()
              : undefined;
          if (
            action === 'checklist.edit' &&
            (!criterionBody || criterionBody.length > 240)
          )
            return reject(
              'invalid_criterion',
              'Acceptance criterion is required and must be at most 240 characters',
              400,
            );
          const result = await updateAcceptanceCriterion(
            auth.projectId,
            task.id,
            {
              id: criterion.id,
              body: criterionBody,
              configuration,
              evidence,
              completed:
                action === 'checklist.check'
                  ? true
                  : action === 'checklist.uncheck'
                    ? false
                    : undefined,
              expectedUpdatedAt: criterion.updatedAt,
              expectedTaskUpdatedAt: task.updatedAt,
            },
            actor,
          );
          if (!result)
            return reject(
              'criterion_not_found',
              'Acceptance criterion no longer exists',
              404,
            );
          response = { ok: true, data: result };
        }
      }
    } else if (action === 'issue.route') {
      const repository =
        typeof body.repository === 'string' ? body.repository.trim() : '';
      if (
        !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repository) ||
        /\/(?:\.|\.\.)$/.test(repository)
      )
        return reject(
          'invalid_repository',
          'Use an owner/repo name from the task’s GitHub repository list',
          400,
        );
      const result = await routeGitHubIssue({
        projectId: auth.projectId,
        taskId: task.id,
        tokenId: auth.tokenId,
        repository,
      });
      if (result.kind === 'repository_not_allowed')
        return reject(
          result.kind,
          'Issue routing is disabled or this repository is not connected to this project',
          403,
        );
      if (result.kind === 'public_repository_requires_human')
        return reject(
          result.kind,
          'Ask a project owner to approve the public Issue on the card, or choose a private repository',
          403,
        );
      if (result.kind === 'not_claimed_for_development')
        return reject(
          result.kind,
          'Hold the task claim and be on a development turn to route its Issue',
          409,
        );
      if (result.kind === 'repository_locked')
        return reject(
          result.kind,
          'An Issue publication was already routed to another repository',
          409,
        );
      response = { ok: true, data: result.data };
    } else if (action === 'link') {
      const url = typeof body.url === 'string' ? body.url : '';
      const parsed = parseGitHubItemUrl(url);
      const config = getGitHubAppConfig();
      if (!parsed || !config)
        return reject(
          'invalid_github_link',
          'A GitHub issue or pull request URL is required',
          400,
        );
      const repository = await selectedGitHubRepository(
        auth.projectId,
        parsed.fullName,
      );
      if (!repository)
        return reject(
          'repository_not_allowed',
          'Repository is not selected for this Kanby project',
          403,
        );
      const item = await getGitHubLinkedItem(
        config,
        repository.installation_id,
        parsed.fullName,
        parsed.kind,
        parsed.number,
      );
      const link = await saveGitHubTaskLink(
        auth.projectId,
        task.id,
        repository.id,
        item,
        auth.tokenId,
      );
      if (!link)
        return reject(
          'claimed_by_another_agent',
          'Task is actively claimed by another Agent Token',
          409,
        );
      await recordAgentUpdate(
        auth,
        task.id,
        'linked',
        `Linked ${parsed.fullName}#${parsed.number}`,
        { url: item.url },
      );
      response = { ok: true, data: link };
    } else if (action === 'update') {
      const title =
        typeof body.title === 'string' ? body.title.trim() : task.title;
      const note = typeof body.note === 'string' ? body.note.trim() : task.note;
      const due = typeof body.due === 'string' ? body.due.trim() : task.due;
      const status =
        body.status === undefined
          ? task.status
          : validColumn(body.status)
            ? body.status
            : null;
      const tag =
        body.tag === undefined
          ? task.tag
          : typeof body.tag === 'string' && tags.has(body.tag as TaskTag)
            ? (body.tag as TaskTag)
            : null;
      const legacyOwnerId =
        typeof body.ownerId === 'string' ? body.ownerId.trim() : '';
      const ownerIds = Array.isArray(body.ownerIds)
        ? body.ownerIds.map((ownerId) =>
            typeof ownerId === 'string' ? ownerId.trim() : '',
          )
        : legacyOwnerId
          ? [legacyOwnerId]
          : task.owners.map((owner) => owner.id);
      const ownerId = ownerIds[0] ?? '';
      if (
        !title ||
        title.length > 160 ||
        note.length > 2000 ||
        (due?.length ?? 0) > 40 ||
        ownerIds.length < 1 ||
        ownerIds.length > 3 ||
        ownerIds.some((candidate) => !candidate || candidate.length > 80) ||
        new Set(ownerIds).size !== ownerIds.length ||
        !status ||
        !tag
      )
        return reject('invalid_task', 'Invalid task fields', 400);
      const updated = await updateTask(auth.projectId, {
        id: task.id,
        title,
        note,
        due,
        ownerId,
        ownerIds,
        status,
        tag,
        expectedUpdatedAt: task.updatedAt,
        agentTokenId: auth.tokenId,
      });
      if (!updated)
        return reject('invalid_owner', 'Task or assignee was not found', 404);
      await recordAgentUpdate(auth, task.id, 'updated', 'Updated task fields');
      response = { ok: true, data: publicTask(updated) };
    } else {
      return reject(
        'invalid_action',
        'Action must be update, split, claim, heartbeat, progress, comment, handoff, submit, evidence.add, release, link, issue.route, or checklist.*',
        400,
      );
    }
  } catch (error) {
    if (
      error instanceof TaskSubmissionError ||
      error instanceof CriterionVerificationError
    )
      return reject(error.code, error.message, error.status);
    if (
      error instanceof TaskRevisionConflictError ||
      error instanceof AcceptanceCriterionRevisionConflictError ||
      error instanceof AcceptanceCriteriaLimitError ||
      error instanceof TaskClaimConflictError ||
      error instanceof TaskHierarchyError ||
      error instanceof TurnTaskNotFoundError
    ) {
      if (idempotency.kind === 'acquired')
        await abortIdempotentRequest(idempotency.reservation);
      if (error instanceof TurnTaskNotFoundError)
        return fail('not_found', error.message, 404);
      return fail(
        error instanceof TaskClaimConflictError
          ? 'claimed_by_another_agent'
          : error instanceof AcceptanceCriteriaLimitError
            ? 'acceptance_limit'
            : error instanceof TaskHierarchyError
              ? 'invalid_hierarchy'
              : 'task_conflict',
        error.message,
        409,
      );
    }
    throw error;
  }
  if (idempotency.kind === 'acquired')
    await completeIdempotentRequest(idempotency.reservation, response);
  return Response.json(response);
}
