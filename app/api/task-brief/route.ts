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

const id = (value: unknown) =>
  typeof value === 'string' && value.trim() && value.trim().length <= 80
    ? value.trim()
    : null;

/** Replace the card's brief as a whole; an empty `brief` clears it. */
export async function POST(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request, 8 * 1024);
  if (!parsed.ok)
    return Response.json(
      {
        error:
          parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON',
      },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const projectId = id(parsed.body.projectId);
  const taskId = id(parsed.body.taskId);
  const brief = parsed.body.brief;
  if (!projectId || !taskId || typeof brief !== 'string')
    return Response.json({ error: 'Invalid brief' }, { status: 400 });
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  try {
    await runTaskCommand(
      projectId,
      { kind: 'human', user },
      { type: 'brief.set', taskId, brief },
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
  return Response.json({ brief: task?.brief ?? null });
}
