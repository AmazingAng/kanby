/** Agents retain their durable identity; permissions use the current sponsor. */
const activeTokenSql = `a.revoked_at IS NULL
  AND ag.status = 'active'
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id = ag.project_id AND p.autonomy IN ('peer','autonomous'))
  AND (a.expires_at IS NULL OR a.expires_at > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
  AND instr(',' || a.scopes || ',', ',task:write,') > 0`;

export async function approvalPrincipal(
  db: D1Database,
  projectId: string,
  actorId: string,
  agent: boolean,
  credentialId?: string,
): Promise<string | null> {
  if (!agent) return actorId;
  const row = await db
    .prepare(`SELECT ag.sponsor_user_id AS user_id FROM agent_tokens a
    JOIN agents ag ON ag.id = COALESCE(a.agent_id, a.id) AND ag.project_id = a.project_id
    JOIN project_members pm ON pm.project_id = ag.project_id AND pm.user_id = ag.sponsor_user_id
    WHERE ag.id = ? AND ag.project_id = ? AND a.id = ? AND ${activeTokenSql}`)
    .bind(actorId, projectId, credentialId ?? '')
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

export function approvalActorGuard(
  projectId: string,
  actorId: string,
  userId: string,
  agent: boolean,
  credentialId?: string,
) {
  return agent
    ? {
        sql: `EXISTS (SELECT 1 FROM agent_tokens a
      JOIN agents ag ON ag.id = COALESCE(a.agent_id, a.id) AND ag.project_id = a.project_id
      JOIN project_members pm ON pm.project_id = ag.project_id AND pm.user_id = ag.sponsor_user_id
      WHERE ag.id = ? AND ag.project_id = ? AND ag.sponsor_user_id = ? AND a.id = ? AND ${activeTokenSql})`,
        values: [actorId, projectId, userId, credentialId ?? ''],
      }
    : { sql: '1', values: [] as string[] };
}
