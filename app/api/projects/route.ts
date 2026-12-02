import { isAutonomy, setProjectAutonomy } from '@/lib/project-autonomy';
import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import {
  createProject,
  getProjectRole,
  listProjects,
  touchSessionUser,
  renameProject,
} from '@/lib/db';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await getSessionUser(request);
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  await touchSessionUser(user);
  return Response.json(
    { projects: await listProjects(user.id) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok)
    return Response.json(
      {
        error:
          parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON',
      },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const body = parsed.body;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80)
    return Response.json({ error: 'Invalid project' }, { status: 400 });
  return Response.json(
    { project: await createProject(user, name) },
    { status: 201 },
  );
}

export async function PATCH(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  if (!isJsonContentType(request))
    return Response.json({ error: 'JSON required' }, { status: 415 });
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok)
    return Response.json(
      {
        error:
          parsed.reason === 'too_large' ? 'Payload too large' : 'Invalid JSON',
      },
      { status: parsed.reason === 'too_large' ? 413 : 400 },
    );
  const body = parsed.body;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const autonomy = body.autonomy;
  if (
    !projectId ||
    (body.name !== undefined && (!name || name.length > 80)) ||
    (autonomy !== undefined && !isAutonomy(autonomy)) ||
    (body.name === undefined && autonomy === undefined)
  )
    return Response.json({ error: 'Invalid project' }, { status: 400 });
  if ((await getProjectRole(projectId, user.id)) !== 'owner')
    return Response.json({ error: 'Owner required' }, { status: 403 });
  if (name) await renameProject(projectId, name);
  if (isAutonomy(autonomy)) await setProjectAutonomy(projectId, autonomy);
  return Response.json({ projects: await listProjects(user.id) });
}
