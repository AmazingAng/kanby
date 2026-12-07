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
import { runTaskCommand } from '@/lib/task-commands';
import { MAX_DECISION_ANSWER_LENGTH } from '@/lib/task-decisions';
import { TaskSubmissionError } from '@/lib/task-submissions';

export const dynamic = 'force-dynamic';

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() && value.trim().length <= max
    ? value.trim()
    : null;

/** Answer a decision an agent asked; the card's turn returns to the agent. */
export async function POST(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request, 16 * 1024);
  if (!parsed.ok)
    return Response.json(
      {
        error:
          parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON',
      },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const projectId = text(parsed.body.projectId, 80);
  const taskId = text(parsed.body.taskId, 80);
  const decisionId = text(parsed.body.decisionId, 80);
  const answer = text(parsed.body.answer, MAX_DECISION_ANSWER_LENGTH);
  if (!projectId || !taskId || !decisionId || !answer)
    return Response.json({ error: 'Invalid answer' }, { status: 400 });
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  try {
    const decision = await runTaskCommand(
      projectId,
      { kind: 'human', user },
      { type: 'decision.answer', taskId, decisionId, answer },
    );
    return Response.json({ decision });
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    throw error;
  }
}
