import { resolveAgentTask } from '@/lib/agent';
import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import { getProjectRole, getTaskById } from '@/lib/db';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';
import { runTaskCommand } from '@/lib/task-commands';
import { TaskSubmissionError } from '@/lib/task-submissions';

export const dynamic = 'force-dynamic';

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() && value.trim().length <= 80
    ? value.trim()
    : null;

/**
 * Mark a card as waiting for another card of the project (`blocker` is a ref
 * such as KANBY-12, or a card id), or stop waiting with `remove: true`.
 */
export async function POST(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request, 4 * 1024);
  if (!parsed.ok)
    return Response.json(
      {
        error:
          parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON',
      },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const projectId = text(parsed.body.projectId);
  const taskId = text(parsed.body.taskId);
  const reference = text(parsed.body.blocker);
  if (!projectId || !taskId || !reference)
    return Response.json({ error: 'Invalid dependency' }, { status: 400 });
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  const blockerTaskId = await resolveAgentTask(projectId, reference);
  if (!blockerTaskId)
    return Response.json(
      { error: `找不到卡片 ${reference}`, code: 'not_found' },
      { status: 404 },
    );
  try {
    await runTaskCommand(
      projectId,
      { kind: 'human', user },
      {
        type: 'dependency.set',
        taskId,
        blockerTaskId,
        remove: parsed.body.remove === true,
      },
    );
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    throw error;
  }
  const task = await getTaskById(projectId, taskId);
  return Response.json({ blockedBy: task?.blockedBy ?? [] });
}
