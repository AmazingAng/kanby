import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import { getProjectRole } from '@/lib/db';
import {
  approvePublicIssue,
  publicIssuePreview,
} from '@/lib/github-public-issue-approval';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const error = (status: number, message: string) =>
  Response.json({ error: message }, { status, headers });

async function owner(request: Request) {
  const params = new URL(request.url).searchParams;
  const projectId = params.get('projectId') ?? '';
  const taskId = params.get('taskId') ?? '';
  const user = await getSessionUser(request);
  const config = getAuthConfig();
  if (
    !config ||
    !user ||
    !projectId ||
    projectId.length > 80 ||
    !taskId ||
    taskId.length > 80 ||
    (await getProjectRole(projectId, user.id)) !== 'owner'
  )
    return null;
  return { projectId, taskId, userId: user.id, config };
}

export async function GET(request: Request) {
  const identity = await owner(request);
  if (!identity) return error(403, 'Project owner required');
  const { projectId, taskId, config } = identity;
  const draft = await publicIssuePreview(projectId, taskId, config.origin);
  return draft
    ? Response.json(draft, { headers })
    : error(404, 'Active task not found');
}

export async function POST(request: Request) {
  const identity = await owner(request);
  if (!identity || !isSameOriginMutation(request, identity.config))
    return error(403, 'Project owner required');
  if (!isJsonContentType(request)) return error(415, 'JSON required');
  const payload = await readJsonObjectWithLimit(request, 4096);
  if (!payload.ok) return error(400, 'Invalid approval');
  const { repository, repositoryId, title, cardUrl } = payload.body;
  if (
    typeof repository !== 'string' ||
    repository.length > 140 ||
    typeof title !== 'string' ||
    typeof repositoryId !== 'string' ||
    !/^\d{1,24}$/.test(repositoryId) ||
    typeof cardUrl !== 'string'
  )
    return error(400, 'Repository, title and card URL are required');
  const approved = await approvePublicIssue({
    ...identity,
    origin: identity.config.origin,
    repository,
    repositoryId,
    title,
    cardUrl,
  });
  return approved
    ? Response.json({ queued: true }, { status: 202, headers })
    : error(
        409,
        'The publication is locked, already linked, or its details changed. Refresh the preview.',
      );
}
