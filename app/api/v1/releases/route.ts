import { authenticateAgent } from '@/lib/agent';
import {
  parseReleaseEnvironment,
  pendingReleases,
  recordRelease,
} from '@/lib/releases';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';
import { TaskSubmissionError } from '@/lib/task-submissions';

export const dynamic = 'force-dynamic';

function fail(code: string, message: string, status: number) {
  return Response.json({ ok: false, error: { code, message } }, { status });
}

const unauthorized = () =>
  fail(
    'unauthorized',
    'Invalid, expired, or insufficiently scoped Agent Token',
    401,
  );

/** Merged PRs on this project's cards that are not yet live in `environment`. */
export async function GET(request: Request) {
  const identity = await authenticateAgent(request, 'task:read');
  if (!identity) return unauthorized();
  try {
    const environment = parseReleaseEnvironment(
      new URL(request.url).searchParams.get('environment') ?? 'production',
    );
    return Response.json({
      ok: true,
      data: {
        environment,
        pending: await pendingReleases(identity.projectId, environment),
      },
    });
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return fail(error.code, error.message, error.status);
    throw error;
  }
}

/** Record that a commit is live in an environment and which merged PRs it carries. */
export async function POST(request: Request) {
  const identity = await authenticateAgent(request, 'task:write');
  if (!identity) return unauthorized();
  if (!isJsonContentType(request))
    return fail('json_required', 'Content-Type must be application/json', 415);
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok)
    return parsed.reason === 'too_large'
      ? fail('payload_too_large', 'Request body is too large', 413)
      : fail('invalid_json', 'Request body must be a JSON object', 400);
  try {
    const release = await recordRelease(
      {
        projectId: identity.projectId,
        userId: identity.userId,
        agentId: identity.agentId,
      },
      parsed.body,
    );
    return Response.json({ ok: true, data: release });
  } catch (error) {
    if (error instanceof TaskSubmissionError)
      return fail(error.code, error.message, error.status);
    throw error;
  }
}
