import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import { getProjectRole } from '@/lib/db';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';
import { listAssignableAgents } from '@/lib/task-agent-assign';
import { runTaskCommand } from '@/lib/task-commands';
import { TaskSubmissionError } from '@/lib/task-submissions';

export const dynamic = 'force-dynamic';

const id = (value: unknown) =>
  typeof value === 'string' && value.trim() && value.trim().length <= 80
    ? value.trim()
    : null;

/** Agents any member may make responsible for a card. */
export async function GET(request: Request) {
  const user = await getSessionUser(request);
  const projectId = id(new URL(request.url).searchParams.get('projectId'));
  if (!user || !projectId || !(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  return Response.json(
    { agents: await listAssignableAgents(projectId) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

/** Assign the card's responsible agent, or clear it with `agentId: null`. */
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
  const projectId = id(parsed.body.projectId);
  const taskId = id(parsed.body.taskId);
  const agentId = parsed.body.agentId === null ? null : id(parsed.body.agentId);
  if (
    !projectId ||
    !taskId ||
    (agentId === null && parsed.body.agentId !== null)
  )
    return Response.json({ error: 'Invalid agent' }, { status: 400 });
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  try {
    const task = await runTaskCommand(
      projectId,
      { kind: 'human', user },
      { type: 'agent.assign', taskId, agentId },
    );
    if (!task)
      return Response.json({ error: 'Task not found' }, { status: 404 });
    return Response.json({ agent: task.agent ?? null });
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    throw error;
  }
}
