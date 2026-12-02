import { ZodError } from 'zod';
import { authenticateAgent, resolveAgentTask } from '@/lib/agent';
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
import {
  listStageReviews,
  runStageReview,
  type StageActor,
} from '@/lib/stage-reviews';
import {
  TaskSubmissionError,
  dispatchTaskEventNotifications,
} from '@/lib/task-submissions';

export async function stageReviewHttp(request: Request, agent: boolean) {
  try {
    const write = request.method === 'POST';
    let actor: StageActor;
    let projectId: string;
    let body: Record<string, unknown> = {};
    if (write) {
      if (!isJsonContentType(request))
        return Response.json({ error: 'JSON required' }, { status: 415 });
      const parsed = await readJsonObjectWithLimit(request, 64 * 1024);
      if (!parsed.ok)
        return Response.json(
          { error: 'Invalid request' },
          { status: parsed.reason === 'too_large' ? 413 : 400 },
        );
      body = parsed.body;
    }
    const query = new URL(request.url).searchParams;
    if (agent) {
      const identity = await authenticateAgent(
        request,
        write ? 'task:write' : 'task:read',
      );
      if (!identity)
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      projectId = identity.projectId;
      actor = {
        kind: 'agent',
        userId: identity.userId,
        actorId: identity.tokenId,
        credentialId: identity.credentialId,
        name: identity.agentName,
      };
    } else {
      const config = getAuthConfig();
      const user = await getSessionUser(request);
      if (!config || !user || (write && !isSameOriginMutation(request, config)))
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      projectId = write
        ? typeof body.projectId === 'string'
          ? body.projectId
          : ''
        : (query.get('projectId') ?? '');
      actor = {
        kind: 'human',
        userId: user.id,
        actorId: user.id,
        name: user.name,
      };
    }
    if (!(await getProjectRole(projectId, actor.userId)))
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    const ref = write
      ? typeof body.taskId === 'string'
        ? body.taskId
        : ''
      : (query.get('taskId') ?? '');
    const taskId = agent
      ? ((await getTaskById(projectId, ref))?.id ??
        (await resolveAgentTask(projectId, ref)))
      : ref;
    if (!taskId || !(await getTaskById(projectId, taskId)))
      return Response.json({ error: 'Task not found' }, { status: 404 });
    const result = write
      ? await runStageReview(projectId, actor, { ...body, taskId })
      : await listStageReviews(projectId, taskId);
    if (write) await dispatchTaskEventNotifications();
    return Response.json(agent ? { ok: true, data: result } : result, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    if (error instanceof ZodError)
      return Response.json(
        { error: 'Invalid stage review plan', details: error.issues },
        { status: 400 },
      );
    throw error;
  }
}
