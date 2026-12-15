import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';
import { parseWorkAction } from '@/lib/task-command-schema';
import { runTaskCommand } from '@/lib/task-commands';
import { TaskSubmissionError } from '@/lib/task-submissions';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request, 4096);
  if (!parsed.ok)
    return Response.json(
      { error: 'Invalid request' },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const { taskId, projectId } = parsed.body;
  if (typeof projectId !== 'string' || typeof taskId !== 'string')
    return Response.json({ error: 'Invalid task' }, { status: 400 });
  const command = parseWorkAction(taskId, parsed.body);
  if (!command.success)
    return Response.json(
      { error: '任务类型、优先级或关系无效' },
      { status: 400 },
    );
  try {
    return Response.json(
      await runTaskCommand(projectId, { kind: 'human', user }, command.data),
    );
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    throw error;
  }
}
