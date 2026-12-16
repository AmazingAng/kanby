import { pollResponse } from '@/lib/poll-response';
import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import {
  getProjectRole,
  InvalidTaskAssigneeError,
  listTasks,
  permanentlyDeleteArchivedTask,
  TaskRevisionConflictError,
  type ColumnId,
  type TaskTag,
} from '@/lib/db';
import { attachmentStorage } from '@/lib/storage';
import { TaskSubmissionError } from '@/lib/task-submissions';
import { taskStatuses, taskTags } from '@/packages/cli/bin/task-protocol.js';
import {
  approvalDetailsSchema,
  parseCreateAssignment,
  createWorkSchema,
  webCreateKeySchema,
} from '@/lib/task-command-schema';
import { runTaskCommand } from '@/lib/task-commands';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

import { isArchiveReason, TaskArchiveError } from '@/lib/task-archive';

export const dynamic = 'force-dynamic';

const statuses = new Set<ColumnId>(taskStatuses);
const tags = new Set<TaskTag>(taskTags);

async function taskJsonBody(request: Request) {
  if (!isJsonContentType(request))
    return {
      ok: false as const,
      response: Response.json({ error: 'JSON required' }, { status: 415 }),
    };
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok)
    return {
      ok: false as const,
      response: Response.json(
        {
          error:
            parsed.reason === 'too_large'
              ? 'Payload too large'
              : 'Invalid JSON',
        },
        { status: parsed.reason === 'too_large' ? 413 : 400 },
      ),
    };
  return { ok: true as const, body: parsed.body };
}

function submissionError(error: TaskSubmissionError) {
  return Response.json(
    { error: error.message, code: error.code },
    { status: error.status },
  );
}

export async function GET(request: Request) {
  const user = await getSessionUser(request);
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const projectId = new URL(request.url).searchParams.get('projectId');
  if (!projectId || !(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  return pollResponse(request, {
    tasks: await listTasks(
      projectId,
      new URL(request.url).searchParams.get('archived') === '1',
    ),
  });
}

export async function POST(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  const parsed = await taskJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const status =
    typeof body.status === 'string' && statuses.has(body.status as ColumnId)
      ? (body.status as ColumnId)
      : null;
  const key = webCreateKeySchema
    .optional()
    .safeParse(request.headers.get('Idempotency-Key') ?? undefined);
  if (!key.success)
    return Response.json({ error: 'Invalid Idempotency-Key' }, { status: 400 });
  const work = createWorkSchema.safeParse(body);
  if (!work.success)
    return Response.json(
      { error: '任务类型、优先级或关系无效' },
      { status: 400 },
    );
  const note =
    typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : undefined;
  const assignment = parseCreateAssignment(body);
  if (
    !title ||
    title.length > 160 ||
    !status ||
    !projectId ||
    !assignment.success
  )
    return Response.json({ error: 'Invalid task' }, { status: 400 });
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  try {
    const task = await runTaskCommand(
      projectId,
      { kind: 'human', user },
      {
        type: 'create',
        webCreateKey: key.data,
        title,
        status,
        note,
        ...assignment.data,
        ...work.data,
      },
    );
    return Response.json({ task }, { status: 201 });
  } catch (error) {
    if (error instanceof TaskSubmissionError) return submissionError(error);
    if (error instanceof InvalidTaskAssigneeError)
      return Response.json(
        { error: error.message, code: 'invalid_owner' },
        { status: 404 },
      );
    throw error;
  }
}

export async function PUT(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  const parsed = await taskJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const id = typeof body.id === 'string' ? body.id : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  const due = typeof body.due === 'string' ? body.due.trim() : '';
  const legacyOwnerId =
    typeof body.ownerId === 'string' ? body.ownerId.trim() : '';
  const ownerIds = Array.isArray(body.ownerIds)
    ? body.ownerIds.map((ownerId) =>
        typeof ownerId === 'string' ? ownerId.trim() : '',
      )
    : legacyOwnerId
      ? [legacyOwnerId]
      : [];
  const expectedUpdatedAt = Number(body.updatedAt);
  const editSessionId =
    typeof body.editSessionId === 'string' &&
    /^[A-Za-z0-9_-]{8,100}$/.test(body.editSessionId)
      ? body.editSessionId
      : undefined;
  const status =
    typeof body.status === 'string' && statuses.has(body.status as ColumnId)
      ? (body.status as ColumnId)
      : null;
  const tag =
    typeof body.tag === 'string' && tags.has(body.tag as TaskTag)
      ? (body.tag as TaskTag)
      : null;
  const acceptCurrentVersion = deliveryVersionParam(body.acceptCurrentVersion);
  if (
    !projectId ||
    !id ||
    id.length > 80 ||
    !title ||
    title.length > 160 ||
    note.length > 2000 ||
    due.length > 40 ||
    ownerIds.length < 1 ||
    ownerIds.length > 3 ||
    ownerIds.some((candidate) => !candidate || candidate.length > 80) ||
    new Set(ownerIds).size !== ownerIds.length ||
    !status ||
    !tag ||
    !Number.isSafeInteger(expectedUpdatedAt) ||
    expectedUpdatedAt < 1 ||
    acceptCurrentVersion === null
  ) {
    return Response.json({ error: 'Invalid task' }, { status: 400 });
  }
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  let task;
  try {
    task = await runTaskCommand(
      projectId,
      { kind: 'human', user },
      {
        type: 'update',
        taskId: id,
        title,
        note,
        due: due || undefined,
        ownerIds,
        status,
        tag,
        expectedUpdatedAt,
        editSessionId,
        acceptCurrentVersion,
      },
    );
  } catch (error) {
    if (error instanceof TaskSubmissionError) return submissionError(error);
    if (error instanceof TaskRevisionConflictError) {
      return Response.json(
        {
          error: 'Task changed elsewhere',
          currentUpdatedAt: error.currentUpdatedAt,
        },
        { status: 409 },
      );
    }
    throw error;
  }
  if (!task)
    return Response.json({ error: 'Task or owner not found' }, { status: 404 });
  return Response.json({ task });
}

/** undefined when absent, null when malformed. */
function deliveryVersionParam(value: unknown) {
  if (value === undefined) return undefined;
  return typeof value === 'string' && /^[0-9a-z]{8,40}$/.test(value)
    ? value
    : null;
}

export async function PATCH(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  const parsed = await taskJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  if (!projectId || !(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (body.action === 'approve' || body.action === 'request_changes') {
    const id = typeof body.id === 'string' ? body.id : '';
    const updatedAt = body.updatedAt;
    const submissionId =
      typeof body.submissionId === 'string' ? body.submissionId : undefined;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const acceptCurrentVersion = deliveryVersionParam(
      body.acceptCurrentVersion,
    );
    const approval = approvalDetailsSchema
      .optional()
      .safeParse(body.action === 'approve' ? body.approval : undefined);
    if (
      !id ||
      id.length > 80 ||
      !approval.success ||
      typeof updatedAt !== 'number' ||
      !Number.isSafeInteger(updatedAt) ||
      updatedAt < 1 ||
      (body.submissionId !== undefined &&
        (!submissionId || submissionId.length > 120)) ||
      (body.action === 'request_changes' &&
        (!reason || reason.length > 1000)) ||
      acceptCurrentVersion === null
    )
      return Response.json({ error: '无效的验收操作' }, { status: 400 });
    try {
      const task = await runTaskCommand(
        projectId,
        { kind: 'human', user },
        body.action === 'request_changes'
          ? {
              type: 'request_changes',
              taskId: id,
              expectedUpdatedAt: updatedAt,
              expectedSubmissionId: submissionId,
              reason,
            }
          : {
              type: 'approve',
              taskId: id,
              expectedUpdatedAt: updatedAt,
              expectedSubmissionId: submissionId,
              mode: 'submission',
              approval: approval.data,
              acceptCurrentVersion,
            },
      );
      if (!task) return Response.json({ error: '卡片不存在' }, { status: 404 });
      return Response.json({ task });
    } catch (error) {
      if (error instanceof TaskSubmissionError) return submissionError(error);
      if (error instanceof TaskRevisionConflictError)
        return Response.json(
          { error: '卡片已更新，请刷新后重试' },
          { status: 409 },
        );
      throw error;
    }
  }
  if (body.action === 'archive' || body.action === 'restore') {
    const id = typeof body.id === 'string' ? body.id : '';
    const expectedUpdatedAt = Number(body.updatedAt);
    if (
      body.reason !== undefined &&
      (body.action !== 'archive' || !isArchiveReason(body.reason))
    )
      return Response.json(
        { error: '无效的归档原因', code: 'invalid_archive_reason' },
        { status: 400 },
      );
    if (
      !id ||
      id.length > 80 ||
      !Number.isSafeInteger(expectedUpdatedAt) ||
      expectedUpdatedAt < 1
    ) {
      return Response.json(
        { error: 'Invalid lifecycle request' },
        { status: 400 },
      );
    }
    try {
      const task = await runTaskCommand(
        projectId,
        { kind: 'human', user },
        body.action === 'archive'
          ? {
              type: 'archive',
              taskId: id,
              expectedUpdatedAt,
              reason: isArchiveReason(body.reason) ? body.reason : undefined,
            }
          : { type: 'restore', taskId: id, expectedUpdatedAt },
      );
      if (!task)
        return Response.json({ error: 'Task not found' }, { status: 404 });
      return Response.json({ task });
    } catch (error) {
      if (error instanceof TaskArchiveError)
        return Response.json(
          { error: error.message, code: error.code },
          { status: error.status },
        );
      if (error instanceof TaskRevisionConflictError) {
        return Response.json(
          {
            error: 'Task changed elsewhere',
            currentUpdatedAt: error.currentUpdatedAt,
          },
          { status: 409 },
        );
      }
      throw error;
    }
  }
  if (!Array.isArray(body.items) || body.items.length > 500)
    return Response.json({ error: 'Invalid order' }, { status: 400 });
  const items = body.items.map((item) => {
    if (!item || typeof item !== 'object') return null;
    const value = item as {
      id?: unknown;
      status?: unknown;
      position?: unknown;
      updatedAt?: unknown;
    };
    if (
      typeof value.id !== 'string' ||
      value.id.length > 80 ||
      typeof value.status !== 'string' ||
      !statuses.has(value.status as ColumnId) ||
      !Number.isInteger(value.position) ||
      Number(value.position) < 0
    )
      return null;
    return {
      id: value.id,
      status: value.status as ColumnId,
      position: Number(value.position),
      updatedAt:
        typeof value.updatedAt === 'number' &&
        Number.isSafeInteger(value.updatedAt)
          ? value.updatedAt
          : undefined,
    };
  });
  if (
    items.some((item) => item === null) ||
    new Set(items.map((item) => item?.id)).size !== items.length
  )
    return Response.json({ error: 'Invalid order' }, { status: 400 });
  let moved: { id: string; updatedAt: number } | null;
  try {
    moved = await runTaskCommand(
      projectId,
      { kind: 'human', user },
      {
        type: 'reorder',
        items: items.filter((item) => item !== null),
        movedTaskId:
          typeof body.movedTaskId === 'string' && body.movedTaskId.length <= 80
            ? body.movedTaskId
            : undefined,
      },
    );
  } catch (error) {
    if (error instanceof TaskSubmissionError) return submissionError(error);
    if (error instanceof TaskRevisionConflictError)
      return Response.json(
        { error: '卡片已更新，请刷新后重试' },
        { status: 409 },
      );
    throw error;
  }
  return Response.json({ ok: true, moved });
}

export async function DELETE(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  const parsed = await taskJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const id = typeof body.id === 'string' ? body.id : '';
  const expectedUpdatedAt = Number(body.updatedAt);
  if (
    !projectId ||
    !id ||
    id.length > 80 ||
    !Number.isSafeInteger(expectedUpdatedAt) ||
    expectedUpdatedAt < 1
  ) {
    return Response.json({ error: 'Invalid delete request' }, { status: 400 });
  }
  if ((await getProjectRole(projectId, user.id)) !== 'owner')
    return Response.json(
      { error: 'Owner permission required' },
      { status: 403 },
    );
  try {
    const directChildren = [
      ...(await listTasks(projectId)),
      ...(await listTasks(projectId, true)),
    ].filter((task) => task.parent?.id === id);
    const objectKeys = await permanentlyDeleteArchivedTask(
      projectId,
      id,
      expectedUpdatedAt,
    );
    if (!objectKeys)
      return Response.json(
        { error: 'Archived task not found' },
        { status: 404 },
      );
    const bucket = attachmentStorage();
    const cleanup = await Promise.allSettled(
      objectKeys.map((objectKey) => bucket.delete(objectKey)),
    );
    const promotedIds = new Set(directChildren.map((task) => task.id));
    const promotedTasks = promotedIds.size
      ? [
          ...(await listTasks(projectId)),
          ...(await listTasks(projectId, true)),
        ].filter((task) => promotedIds.has(task.id))
      : [];
    return Response.json({
      ok: true,
      cleanupPending: cleanup.some((result) => result.status === 'rejected'),
      ...(promotedTasks.length > 0 ? { promotedTasks } : {}),
    });
  } catch (error) {
    if (error instanceof TaskRevisionConflictError) {
      return Response.json(
        {
          error: 'Task changed elsewhere',
          currentUpdatedAt: error.currentUpdatedAt,
        },
        { status: 409 },
      );
    }
    throw error;
  }
}
