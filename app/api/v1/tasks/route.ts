import { relatedContext } from '@/lib/task-relations';
import { TaskArchiveError } from '@/lib/task-archive';
import { agentsMayDecide, getProjectAutonomy } from '@/lib/project-autonomy';
import { listStageReviews } from '@/lib/stage-reviews';
import { parseSplitPlan } from '@/lib/task-split-schema';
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
  getProjectRole,
  getTaskById,
  InvalidTaskAssigneeError,
  listTasks,
  TaskClaimConflictError,
  TaskHierarchyError,
  TaskRevisionConflictError,
  type TaskRecord,
  type TaskTag,
} from '@/lib/db';
import {
  agentGitHubIssueRouting,
  routeGitHubIssue,
} from '@/lib/github-issue-publications';
import {
  GitHubTaskLinkError,
  linkAgentGitHubItem,
} from '@/lib/integrations/github/task-links';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

import {
  checklistActions as checklistWireActions,
  taskTags,
} from '@/packages/cli/bin/task-protocol.js';
import {
  createWorkSchema,
  parseAgentWorkAction,
  parseCreateAssignment,
  taskCommandSchema,
} from '@/lib/task-command-schema';
import { runTaskCommand } from '@/lib/task-commands';
import { unknownAttachmentReferences } from '@/lib/attachments';
import { takeOwnershipOnClaim } from '@/lib/task-agent-assign';
import {
  MAX_DECISION_OPTION_LENGTH,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_LENGTH,
  parseDecisionOptions,
} from '@/lib/task-decisions';
import { parseTaskDueDate } from '@/lib/task-due';
import {
  MAX_PROGRESS_NEEDS_LENGTH,
  MAX_PROGRESS_NEXT_LENGTH,
  MAX_TASK_BRIEF_LENGTH,
} from '@/lib/task-brief-row';
import {
  agentCollabActor,
  agentTaskThread,
  isTurnReason,
  mentionProgressNeeds,
  markTaskRead,
  MAX_COMMENT_LENGTH,
  MAX_TURN_NOTE_LENGTH,
  parseEventPosition,
  parseTargetSpec,
  resolveTarget,
  TurnTaskNotFoundError,
  type EventPosition,
  type TurnTarget,
} from '@/lib/turns';
import {
  parseDeliveryEvidence,
  TaskSubmissionError,
} from '@/lib/task-submissions';
import type { AgentIdentity } from '@/lib/agent';

import {
  criterionConfiguration,
  criterionEvidence,
  CriterionVerificationError,
} from '@/lib/acceptance-verification';

export const dynamic = 'force-dynamic';

const tags = new Set<TaskTag>(taskTags);
const checklistActions = new Set<string>(Object.values(checklistWireActions));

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

/** First candidate who is still a project member; the owner otherwise. */
async function defaultAcceptor(
  projectId: string,
  candidates: (string | null | undefined)[],
) {
  const ids = candidates.filter((id): id is string => Boolean(id));
  for (const id of ids) if (await getProjectRole(projectId, id)) return id;
  return ids.at(-1)!;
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
  if (decision.kind === 'outcome_unknown')
    return fail(
      'idempotency_outcome_unknown',
      'Check whether the original operation took effect before issuing another mutation',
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
  const [claim, updates, conversation, githubIssue, stageReviews, context] =
    await Promise.all([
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
      listStageReviews(identity.projectId, task.id),
      relatedContext(identity.projectId, task),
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
    ...context,
    stageReviews,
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
      'Use kanby task submit for review and explicit approval',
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
  const work = createWorkSchema.safeParse(body);
  if (!work.success)
    return fail('invalid_work', 'Invalid work type, priority or relation', 400);
  const assignment = parseCreateAssignment(body);
  if (!assignment.success)
    return fail(
      'invalid_owner',
      'Provide valid owner and first-turn member IDs',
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
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  let task: TaskRecord;
  try {
    task = await runTaskCommand(
      auth.projectId,
      { kind: 'agent', identity: auth },
      {
        type: 'create',
        title,
        status,
        due,
        note: note.slice(0, 2000),
        ...assignment.data,
        ...work.data,
      },
    );
  } catch (error) {
    if (error instanceof TaskSubmissionError) {
      if (idempotency.kind === 'acquired')
        await abortIdempotentRequest(idempotency.reservation);
      return fail(error.code, error.message, error.status);
    }
    if (!(error instanceof InvalidTaskAssigneeError)) throw error;
    if (idempotency.kind === 'acquired')
      await abortIdempotentRequest(idempotency.reservation);
    return fail(
      'invalid_owner',
      'Assignee or first-turn member is not in this project',
      404,
    );
  }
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
  if (
    action === 'archive' &&
    !agentsMayDecide(await getProjectAutonomy(auth.projectId))
  )
    return fail(
      'requires_human_archive',
      'Run kanby task archive <ref> to prepare a human confirmation link',
      403,
    );
  if (action === 'complete')
    return fail(
      'complete_removed',
      'Run kanby task submit <ref> --evidence <evidence> to request acceptance',
      410,
    );
  if (action === 'update' && body.status === 'shipped')
    return fail(
      'requires_human_acceptance',
      'Use kanby task submit for review and explicit approval',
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
  const idempotency = await idempotent(
    auth,
    request,
    `task:${action}`,
    requestBody,
  );
  // Replay first: a retried submit that already succeeded (and released the
  // claim) must return its original result, not a later claim conflict.
  const replayed = replay(idempotency);
  if (replayed) return replayed;
  const reject = async (code: string, message: string, status: number) => {
    if (idempotency.kind === 'acquired')
      await abortIdempotentRequest(idempotency.reservation);
    return fail(code, message, status);
  };
  if (
    // Claims guard code work and card structure only. Progress, comments,
    // handoffs and attachments stay open so reviewers can always speak.
    (['update', 'link', 'split'].includes(action) ||
      action === 'submit' ||
      (action === 'handoff' && body.reason === 'awaiting_acceptance')) &&
    !(await canMutateTask(auth, task.id))
  )
    return reject(
      'claimed_by_another_agent',
      'Task is actively claimed by another Agent Token',
      409,
    );

  // `attachment:<id>` in evidence links an attachment (usually a report) of
  // this card; reject typos before anything is recorded.
  const evidenceText = [
    body.evidence,
    body.approval && typeof body.approval === 'object'
      ? (body.approval as { evidence?: unknown }).evidence
      : undefined,
  ]
    .flat()
    .filter((value): value is string => typeof value === 'string');
  const unknownReports = await unknownAttachmentReferences(
    auth.projectId,
    task.id,
    evidenceText,
  );
  if (unknownReports.length)
    return reject(
      'unknown_attachment',
      `Evidence names attachments that are not on this card: ${unknownReports.map((id) => `attachment:${id}`).join(', ')}`,
      400,
    );

  let response: unknown;
  try {
    if (action === 'relate' || action === 'classify') {
      const command = parseAgentWorkAction(task, body);
      if (!command.success)
        return reject(
          'invalid_work',
          'Invalid classification or relation',
          400,
        );
      const result = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        command.data,
      );
      response = { ok: true, data: result };
    } else if (action === 'approve') {
      const command = taskCommandSchema.safeParse({
        type: 'approve',
        taskId: task.id,
        expectedUpdatedAt: body.updatedAt,
        expectedSubmissionId: body.submissionId,
        approval: body.approval,
        acceptCurrentVersion: body.acceptCurrentVersion,
        mode: 'submission',
      });
      if (
        !command.success ||
        command.data.type !== 'approve' ||
        !command.data.approval?.note?.trim()
      )
        return reject(
          'invalid_approval',
          'Approval requires a valid task revision, submission ID and approval details',
          400,
        );
      const updated = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        command.data,
      );
      if (!updated) return reject('not_found', 'Task not found', 404);
      response = { ok: true, data: publicTask(updated) };
    } else if (action === 'claim') {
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
      // Claiming a card nobody owns makes this agent responsible for it.
      const owned = await takeOwnershipOnClaim(auth, task.id);
      const claimed = owned
        ? ((await getTaskById(auth.projectId, task.id)) ?? task)
        : task;
      response = {
        ok: true,
        data: { task: publicTask(claimed), claim: { ...result, owned } },
      };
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
      const part = (value: unknown) =>
        typeof value === 'string' ? value.trim() : '';
      const next = part(body.next);
      const needs = part(body.needs);
      if (
        !message ||
        message.length > 1000 ||
        next.length > MAX_PROGRESS_NEXT_LENGTH ||
        needs.length > MAX_PROGRESS_NEEDS_LENGTH ||
        (body.next !== undefined && typeof body.next !== 'string') ||
        (body.needs !== undefined && typeof body.needs !== 'string')
      )
        return reject(
          'invalid_progress',
          `Progress message is required (at most 1000 characters); next is at most ${MAX_PROGRESS_NEXT_LENGTH} and needs at most ${MAX_PROGRESS_NEEDS_LENGTH}`,
          400,
        );
      // Structured progress: the conclusion, then what comes next and who
      // is needed. The text keeps all three for readers of plain progress.
      const structured = next || needs;
      const update = await recordAgentUpdate(
        auth,
        task.id,
        'progress',
        structured
          ? [
              message,
              next ? `下一步：${next}` : '',
              needs ? `需要：${needs}` : '',
            ]
              .filter(Boolean)
              .join('\n')
          : message,
        structured
          ? {
              progress: {
                conclusion: message,
                next: next || null,
                needs: needs || null,
              },
            }
          : undefined,
      );
      const mentions =
        update && needs
          ? await mentionProgressNeeds({
              projectId: auth.projectId,
              taskId: task.id,
              eventId: update.eventId,
              actor: agentCollabActor(auth),
              needs,
            })
          : [];
      response = {
        ok: true,
        data: update && {
          ...update,
          mentions: mentions.map((mention) => ({
            kind: mention.kind,
            login: mention.login,
            userId: mention.userId,
            tokenId: mention.tokenId,
          })),
        },
      };
    } else if (action === 'brief') {
      if (typeof body.brief !== 'string')
        return reject(
          'invalid_brief',
          `Send the whole brief as \`brief\` (at most ${MAX_TASK_BRIEF_LENGTH} characters, empty to clear)`,
          400,
        );
      const result = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        { type: 'brief.set', taskId: task.id, brief: body.brief },
      );
      const updated = await getTaskById(auth.projectId, task.id);
      response = {
        ok: true,
        data: { changed: result.changed, brief: updated?.brief ?? null },
      };
    } else if (action === 'comment') {
      const comment = typeof body.body === 'string' ? body.body.trim() : '';
      if (!comment || comment.length > MAX_COMMENT_LENGTH)
        return reject(
          'invalid_comment',
          `Comment body is required and must be at most ${MAX_COMMENT_LENGTH} characters`,
          400,
        );
      const result = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        {
          type: 'comment',
          taskId: task.id,
          body: comment,
        },
      );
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
    } else if (action === 'depend') {
      const blocker =
        typeof body.on === 'string'
          ? await resolveAgentTask(auth.projectId, body.on)
          : null;
      if (!blocker)
        return reject(
          'invalid_dependency',
          'Name the card to wait for with `on`: a ref such as KANBY-12',
          400,
        );
      const result = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        {
          type: 'dependency.set',
          taskId: task.id,
          blockerTaskId: blocker,
          remove: body.remove === true,
        },
      );
      const updated = await getTaskById(auth.projectId, task.id);
      response = {
        ok: true,
        data: {
          changed: result.changed,
          blockedBy: updated?.blockedBy ?? [],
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
        data: await runTaskCommand(
          auth.projectId,
          { kind: 'agent', identity: auth },
          {
            type: 'evidence.add',
            taskId: task.id,
            evidence,
          },
        ),
      };
    } else if (
      action === 'submit' ||
      (action === 'handoff' && body.reason === 'awaiting_acceptance')
    ) {
      const pendingAcceptor = task.submission;
      const target: TurnTarget | null | 'invalid' =
        body.to === undefined
          ? pendingAcceptor?.acceptorAgentId
            ? {
                kind: 'agent',
                userId: pendingAcceptor.acceptorId,
                tokenId: pendingAcceptor.acceptorAgentId,
              }
            : {
                kind: 'member',
                userId: await defaultAcceptor(auth.projectId, [
                  pendingAcceptor?.acceptorId,
                  task.reviewerId,
                  task.owner.id,
                ]),
                tokenId: null,
              }
          : action === 'submit' && body.to === 'owner'
            ? { kind: 'member', userId: task.owner.id, tokenId: null }
            : await handoffTarget(auth, body.to);
      if (
        !target ||
        target === 'invalid' ||
        (target.kind === 'agent' && !target.tokenId)
      )
        return reject(
          'invalid_acceptor',
          'Use --to owner, @login, or @login/<agent name> to choose one reviewer',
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
      const result = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        {
          type: 'submit',
          taskId: task.id,
          acceptorId: target.userId,
          acceptorAgentId: target.kind === 'agent' ? target.tokenId : null,
          note: note || null,
          evidence,
          release: body.release !== false,
        },
      );
      const updated = await getTaskById(auth.projectId, task.id);
      if (!updated) return reject('not_found', 'Task no longer exists', 404);
      response = {
        ok: true,
        data: {
          task: publicTask(updated),
          turn: updated.turn,
          rejected: false,
          released: result.released,
          autoAccepted: result.autoAccepted,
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
      const result = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        {
          type: 'handoff',
          taskId: task.id,
          target,
          reason: target && isTurnReason(reason) ? reason : null,
          note: note || null,
        },
      );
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
      const children = parseSplitPlan(body);
      if (
        !children ||
        (body.children !== undefined &&
          (!Number.isSafeInteger(body.updatedAt) || Number(body.updatedAt) < 1))
      )
        return reject(
          'invalid_subtasks',
          'Provide a valid plan with updatedAt, or 1–20 titles',
          400,
        );
      const result = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        {
          type: 'split',
          taskId: task.id,
          expectedUpdatedAt:
            body.children !== undefined
              ? Number(body.updatedAt)
              : task.updatedAt,
          children,
        },
      );
      if (!result) return reject('not_found', 'Task no longer exists', 404);
      response = {
        ok: true,
        data: {
          parentUpdatedAt: result.parentUpdatedAt,
          parent: result.parent ? publicTask(result.parent) : null,
          tasks: result.tasks.map(publicTask),
        },
      };
    } else if (checklistActions.has(action)) {
      const configuration = criterionConfiguration(
        body.verifier,
        body.workflow,
        body.requires,
      );
      const evidence = criterionEvidence(body.evidence);
      if (configuration === null || evidence === null)
        return reject(
          'invalid_verification',
          'Provide a supported verifier, workflow ID for CI, requires screenshot only on a human check, and nonempty evidence',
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
      if (action === 'checklist.add') {
        const criterionBody =
          typeof body.body === 'string' ? body.body.trim() : '';
        if (!criterionBody || criterionBody.length > 240)
          return reject(
            'invalid_criterion',
            'Acceptance criterion is required and must be at most 240 characters',
            400,
          );
        const result = await runTaskCommand(
          auth.projectId,
          { kind: 'agent', identity: auth },
          {
            type: 'checklist.add',
            taskId: task.id,
            body: criterionBody,
            expectedTaskUpdatedAt: task.updatedAt,
            configuration,
          },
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
          const result = await runTaskCommand(
            auth.projectId,
            { kind: 'agent', identity: auth },
            {
              type: 'checklist.remove',
              taskId: task.id,
              id: criterion.id,
              expectedUpdatedAt: criterion.updatedAt,
              expectedTaskUpdatedAt: task.updatedAt,
            },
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
          const result = await runTaskCommand(
            auth.projectId,
            { kind: 'agent', identity: auth },
            {
              type: 'checklist.update',
              taskId: task.id,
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
      response = {
        ok: true,
        data: await linkAgentGitHubItem(auth, task.id, url, body.deliveryRole),
      };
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
      const updated = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        {
          type: 'update',
          taskId: task.id,
          title,
          note,
          due,
          ownerIds,
          status: body.status === undefined ? undefined : status,
          tag,
          expectedUpdatedAt: task.updatedAt,
        },
      );
      if (!updated)
        return reject('invalid_owner', 'Task or assignee was not found', 404);
      response = { ok: true, data: publicTask(updated) };
    } else if (action === 'accept' || action === 'return') {
      // Deciding a delivery submitted to this agent (peer and autonomous
      // projects). The submission id pins the version that was reviewed.
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      const evidence = parseDeliveryEvidence(
        body.evidence === undefined ? [] : body.evidence,
      );
      const submissionId =
        typeof body.submissionId === 'string'
          ? body.submissionId
          : task.submission?.id;
      if (
        !evidence ||
        note.length > MAX_TURN_NOTE_LENGTH ||
        (action === 'return' && !note) ||
        !submissionId
      )
        return reject(
          'invalid_review',
          action === 'return'
            ? 'Returning a delivery needs a note saying what to change'
            : 'The card has no pending submission to accept',
          400,
        );
      const updated =
        action === 'accept'
          ? await runTaskCommand(
              auth.projectId,
              { kind: 'agent', identity: auth },
              {
                type: 'approve',
                taskId: task.id,
                expectedUpdatedAt: task.updatedAt,
                expectedSubmissionId: submissionId,
                approval: {
                  ...(note ? { note } : {}),
                  ...(evidence.length ? { evidence } : {}),
                },
                mode: 'submission',
              },
            )
          : await runTaskCommand(
              auth.projectId,
              { kind: 'agent', identity: auth },
              {
                type: 'request_changes',
                taskId: task.id,
                expectedUpdatedAt: task.updatedAt,
                expectedSubmissionId: submissionId,
                reason: note,
              },
            );
      if (!updated)
        return reject('task_conflict', 'Task changed, read it again', 409);
      response = { ok: true, data: publicTask(updated) };
    } else if (action === 'withdraw') {
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      if (note.length > MAX_TURN_NOTE_LENGTH)
        return reject('invalid_withdraw', 'note is too long', 400);
      const updated = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        { type: 'withdraw', taskId: task.id, reason: note || null },
      );
      if (!updated) return reject('not_found', 'Task no longer exists', 404);
      response = { ok: true, data: publicTask(updated) };
    } else if (action === 'ask') {
      const question =
        typeof body.question === 'string' ? body.question.trim() : '';
      const options = parseDecisionOptions(body.options);
      if (
        !question ||
        question.length > MAX_DECISION_QUESTION_LENGTH ||
        options === null
      )
        return reject(
          'invalid_decision',
          `question is required (at most ${MAX_DECISION_QUESTION_LENGTH} characters); options must be at most ${MAX_DECISION_OPTIONS} distinct strings of at most ${MAX_DECISION_OPTION_LENGTH} characters`,
          400,
        );
      let targetUserId: string | null = null;
      if (body.to !== undefined && body.to !== null) {
        const parsedTarget =
          typeof body.to === 'string' ? parseTargetSpec(body.to) : null;
        const resolved =
          parsedTarget && !parsedTarget.agent
            ? await resolveTarget(auth.projectId, parsedTarget)
            : null;
        if (!resolved)
          return reject(
            'invalid_target',
            'to must be @login of a project member; it defaults to your sponsor',
            400,
          );
        targetUserId = resolved.userId;
      }
      const decision = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        { type: 'ask', taskId: task.id, targetUserId, question, options },
      );
      response = { ok: true, data: { decision } };
    } else if (action === 'archive') {
      const reason = body.reason;
      if (reason !== 'cancelled' && reason !== 'duplicate')
        return reject(
          'archive_reason_required',
          'reason must be cancelled or duplicate',
          400,
        );
      const archived = await runTaskCommand(
        auth.projectId,
        { kind: 'agent', identity: auth },
        {
          type: 'archive',
          taskId: task.id,
          expectedUpdatedAt: task.updatedAt,
          reason,
        },
      );
      if (!archived) return reject('not_found', 'Task no longer exists', 404);
      if (typeof body.note === 'string' && body.note.trim())
        await runTaskCommand(
          auth.projectId,
          { kind: 'agent', identity: auth },
          {
            type: 'comment',
            taskId: task.id,
            body: body.note.trim().slice(0, MAX_TURN_NOTE_LENGTH),
          },
        );
      response = { ok: true, data: publicTask(archived) };
    } else {
      return reject(
        'invalid_action',
        'Action must be approve, update, classify, relate, split, claim, heartbeat, progress, comment, handoff, submit, withdraw, ask, accept, return, archive, evidence.add, release, link, issue.route, or checklist.*',
        400,
      );
    }
  } catch (error) {
    if (
      error instanceof TaskSubmissionError ||
      error instanceof TaskArchiveError ||
      error instanceof CriterionVerificationError ||
      error instanceof GitHubTaskLinkError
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
