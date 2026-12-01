import { parseSplitPlan } from '@/lib/task-split-schema';
import { runTaskCommand } from '@/lib/task-commands';
import { TaskSubmissionError } from '@/lib/task-submissions';
import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import {
  getProjectRole,
  TaskHierarchyError,
  TaskRevisionConflictError,
} from '@/lib/db';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

export const dynamic = 'force-dynamic';

const MAX_SPLIT_BODY = 64 * 1024;

export async function POST(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });

  const parsed = await readJsonObjectWithLimit(request, MAX_SPLIT_BODY);
  if (!parsed.ok)
    return Response.json(
      {
        error:
          parsed.reason === 'too_large'
            ? 'Payload too large'
            : 'Invalid split request',
      },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const body = parsed.body;

  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const parentTaskId =
    typeof body.parentTaskId === 'string' ? body.parentTaskId : '';
  const expectedUpdatedAt = Number(body.parentUpdatedAt);
  const children = parseSplitPlan(body);
  if (
    !projectId ||
    !parentTaskId ||
    parentTaskId.length > 80 ||
    !Number.isSafeInteger(expectedUpdatedAt) ||
    expectedUpdatedAt < 1 ||
    !children
  )
    return Response.json({ error: 'Invalid split request' }, { status: 400 });
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });

  try {
    const result = await runTaskCommand(
      projectId,
      { kind: 'human', user },
      {
        type: 'split',
        taskId: parentTaskId,
        expectedUpdatedAt,
        children: children!,
      },
    );
    if (!result)
      return Response.json({ error: 'Parent task not found' }, { status: 404 });
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    if (error instanceof TaskRevisionConflictError)
      return Response.json(
        {
          error: 'Parent task changed elsewhere',
          currentUpdatedAt: error.currentUpdatedAt,
        },
        { status: 409 },
      );
    if (error instanceof TaskHierarchyError)
      return Response.json(
        { error: 'A subtask cannot be split again' },
        { status: 409 },
      );
    throw error;
  }
}
