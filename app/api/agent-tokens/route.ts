import {
  createAgentToken,
  issueAgentToken,
  listAgents,
  listAgentTokens,
  revokeAgentToken,
  setAgentStatus,
  type AgentStatus,
} from '@/lib/agent';
import {
  getAuthConfig,
  getSessionUser,
  isSameOriginMutation,
} from '@/lib/auth';
import { normalizeAgentTokenName } from '@/lib/agent-token-policy';
import { getProjectRole } from '@/lib/db';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await getSessionUser(request);
  const projectId = new URL(request.url).searchParams.get('projectId') ?? '';
  const role =
    user && projectId ? await getProjectRole(projectId, user.id) : null;
  if (!user || !projectId || !role) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }
  return Response.json(await listing(projectId, user.id, role === 'owner'), {
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function listing(projectId: string, userId: string, isOwner: boolean) {
  const [tokens, agents] = await Promise.all([
    listAgentTokens(projectId, userId, isOwner),
    listAgents(projectId, userId, isOwner),
  ]);
  return {
    tokens: tokens.map((token) => ({ ...token, canRevoke: true })),
    agents: agents.map((agent) => ({ ...agent, canManage: true })),
  };
}

async function readMutation(request: Request) {
  const config = getAuthConfig();
  const user = await getSessionUser(request);
  if (!config || !user || !isSameOriginMutation(request, config))
    return {
      ok: false,
      response: Response.json({ error: 'Forbidden' }, { status: 403 }),
    } as const;
  if (!isJsonContentType(request))
    return {
      ok: false,
      response: Response.json({ error: 'JSON required' }, { status: 415 }),
    } as const;
  const parsed = await readJsonObjectWithLimit(request);
  if (!parsed.ok)
    return {
      ok: false,
      response: Response.json(
        {
          error:
            parsed.reason === 'too_large'
              ? 'Payload too large'
              : 'Invalid JSON',
        },
        { status: parsed.reason === 'too_large' ? 413 : 400 },
      ),
    } as const;
  return { ok: true, user, body: parsed.body } as const;
}

const AGENT_STATUSES: AgentStatus[] = ['active', 'paused', 'retired'];

/** Pause, resume or retire an agent: `{ projectId, agentId, status }`. */
export async function PATCH(request: Request): Promise<Response> {
  const mutation = await readMutation(request);
  if (!mutation.ok) return mutation.response;
  const { user, body } = mutation;
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const agentId = typeof body.agentId === 'string' ? body.agentId : '';
  const status = AGENT_STATUSES.find((value) => value === body.status);
  if (!projectId || !agentId || !status)
    return Response.json({ error: 'Invalid agent request' }, { status: 400 });
  const role = await getProjectRole(projectId, user.id);
  if (!role) return Response.json({ error: 'Forbidden' }, { status: 403 });
  const changed = await setAgentStatus({
    projectId,
    agentId,
    status,
    actorUserId: user.id,
    canManageProject: role === 'owner',
  });
  if (!changed)
    return Response.json({ error: 'Agent not found' }, { status: 404 });
  return Response.json(await listing(projectId, user.id, role === 'owner'));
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
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  const agentId = typeof body.agentId === 'string' ? body.agentId : '';
  const name = agentId ? '' : normalizeAgentTokenName(body.name);
  const expiresInDays =
    body.expiresInDays === null ? null : Number(body.expiresInDays);
  if (
    !projectId ||
    (!agentId && !name) ||
    (expiresInDays !== null &&
      (!Number.isInteger(expiresInDays) ||
        expiresInDays < 1 ||
        expiresInDays > 365))
  ) {
    return Response.json({ error: 'Invalid token request' }, { status: 400 });
  }
  const role = await getProjectRole(projectId, user.id);
  if (!role) return Response.json({ error: 'Forbidden' }, { status: 403 });
  const expiresAt =
    expiresInDays === null ? null : Date.now() + expiresInDays * 86_400_000;
  if (agentId) {
    const issued = await issueAgentToken({
      projectId,
      agentId,
      user,
      canManageProject: role === 'owner',
      expiresAt,
    });
    if (!issued.ok)
      return issued.reason === 'not_found'
        ? Response.json({ error: 'Agent not found' }, { status: 404 })
        : Response.json(
            { error: 'Active token limit reached' },
            { status: 409 },
          );
    return Response.json(
      {
        token: issued.token,
        record: { ...issued.record, canRevoke: true },
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const result = await createAgentToken({
    projectId,
    user,
    name: name as string,
    description:
      typeof body.description === 'string' ? body.description : undefined,
    expiresAt,
  });
  if (!result) {
    if (!(await getProjectRole(projectId, user.id)))
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    return Response.json(
      { error: 'Active token limit reached' },
      { status: 409 },
    );
  }
  return Response.json(
    { ...result, record: { ...result.record, canRevoke: true } },
    {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

export async function DELETE(request: Request) {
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
  const tokenId = typeof body.tokenId === 'string' ? body.tokenId : '';
  if (!projectId || !tokenId)
    return Response.json({ error: 'Invalid token' }, { status: 400 });
  const role = await getProjectRole(projectId, user.id);
  if (!role) return Response.json({ error: 'Forbidden' }, { status: 403 });
  const revoked = await revokeAgentToken(
    projectId,
    tokenId,
    user.id,
    role === 'owner',
  );
  if (!revoked)
    return Response.json({ error: 'Token not found' }, { status: 404 });
  return Response.json(await listing(projectId, user.id, role === 'owner'));
}
