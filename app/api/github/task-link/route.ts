import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import { isGitHubDeliveryRole } from '@/lib/github-link-role';
import { getProjectRole, taskBelongsToProject } from '@/lib/db';
import {
  deleteGitHubTaskLink,
  listGitHubTaskLinks,
  saveGitHubTaskLink,
  selectedGitHubRepository,
  setGitHubPullRequestRole,
} from '@/lib/github-db';
import {
  getGitHubAppConfig,
  getGitHubLinkedItem,
  parseGitHubItemUrl,
} from '@/lib/github';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

export const dynamic = 'force-dynamic';

async function authorized(request: Request, projectId: string, taskId: string) {
  const user = await getSessionUser(request);
  return Boolean(
    user &&
    projectId &&
    taskId &&
    (await getProjectRole(projectId, user.id)) &&
    (await taskBelongsToProject(taskId, projectId)),
  );
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId') ?? '';
  const taskId = url.searchParams.get('taskId') ?? '';
  if (!(await authorized(request, projectId, taskId)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  const links = await listGitHubTaskLinks(projectId, taskId);
  return Response.json(
    { link: links[0] ?? null, links },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: Request) {
  const auth = getAuthConfig();
  const app = getGitHubAppConfig();
  const user = await getSessionUser(request);
  if (!auth || !app || !user || !isSameOriginMutation(request, auth))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const bodyResult = await readJsonObjectWithLimit(request);
  if (!bodyResult.ok)
    return Response.json(
      {
        error:
          bodyResult.reason === 'too_large'
            ? 'Payload too large'
            : 'Invalid JSON',
      },
      { status: bodyResult.reason === 'too_large' ? 413 : 400 },
    );
  const body = bodyResult.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const taskId = typeof body.taskId === 'string' ? body.taskId : '';
  const parsed =
    typeof body.url === 'string' && body.url.length <= 500
      ? parseGitHubItemUrl(body.url)
      : null;
  if (
    !parsed ||
    !(await getProjectRole(projectId, user.id)) ||
    !(await taskBelongsToProject(taskId, projectId))
  )
    return Response.json({ error: 'Invalid link' }, { status: 400 });
  const deliveryRole = body.deliveryRole;
  if (
    deliveryRole !== undefined &&
    (parsed.kind !== 'pull_request' || !isGitHubDeliveryRole(deliveryRole))
  )
    return Response.json(
      { error: 'Choose required or reference for a pull request' },
      { status: 400 },
    );
  const repository = await selectedGitHubRepository(projectId, parsed.fullName);
  if (!repository)
    return Response.json(
      { error: 'Repository is not enabled for this project' },
      { status: 400 },
    );
  try {
    const item = await getGitHubLinkedItem(
      app,
      repository.installation_id,
      parsed.fullName,
      parsed.kind,
      parsed.number,
    );
    const link = await saveGitHubTaskLink(
      projectId,
      taskId,
      repository.id,
      item,
      undefined,
      deliveryRole,
    );
    if (!link)
      return Response.json(
        { error: 'Card or repository was changed' },
        { status: 409 },
      );
    return Response.json(
      { link, links: await listGitHubTaskLinks(projectId, taskId) },
      { status: 201 },
    );
  } catch {
    return Response.json(
      { error: 'GitHub item is unavailable' },
      { status: 400 },
    );
  }
}

export async function PATCH(request: Request) {
  const auth = getAuthConfig();
  const user = await getSessionUser(request);
  if (!auth || !user || !isSameOriginMutation(request, auth))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok)
    return Response.json(
      { error: 'Invalid JSON' },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const { projectId, taskId, url, deliveryRole } = parsed.body;
  if (
    typeof projectId !== 'string' ||
    typeof taskId !== 'string' ||
    typeof url !== 'string' ||
    url.length > 500 ||
    parseGitHubItemUrl(url)?.kind !== 'pull_request' ||
    !isGitHubDeliveryRole(deliveryRole)
  )
    return Response.json(
      { error: 'Choose required or reference for a linked pull request' },
      { status: 400 },
    );
  if (!(await getProjectRole(projectId, user.id)))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (
    !(await setGitHubPullRequestRole(
      projectId,
      taskId,
      url,
      deliveryRole,
      user.id,
    ))
  )
    return Response.json(
      { error: 'Editable pull request link not found' },
      { status: 404 },
    );
  return Response.json({ links: await listGitHubTaskLinks(projectId, taskId) });
}

export async function DELETE(request: Request) {
  const auth = getAuthConfig();
  const user = await getSessionUser(request);
  if (!auth || !user || !isSameOriginMutation(request, auth))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const bodyResult = await readJsonObjectWithLimit(request);
  if (!bodyResult.ok)
    return Response.json(
      {
        error:
          bodyResult.reason === 'too_large'
            ? 'Payload too large'
            : 'Invalid JSON',
      },
      { status: bodyResult.reason === 'too_large' ? 413 : 400 },
    );
  const body = bodyResult.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const taskId = typeof body.taskId === 'string' ? body.taskId : '';
  if (
    !(await getProjectRole(projectId, user.id)) ||
    !(await taskBelongsToProject(taskId, projectId))
  )
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  const url = body.url;
  if (
    url !== undefined &&
    (typeof url !== 'string' || url.length > 500 || !parseGitHubItemUrl(url))
  )
    return Response.json({ error: 'Invalid GitHub URL' }, { status: 400 });
  await deleteGitHubTaskLink(projectId, taskId, url);
  return Response.json({
    ok: true,
    links: await listGitHubTaskLinks(projectId, taskId),
  });
}
