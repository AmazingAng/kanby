/** Token actors retain their identity; permissions use the owning member. */
const activeTokenSql = `a.revoked_at IS NULL
  AND (a.expires_at IS NULL OR a.expires_at > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
  AND instr(',' || a.scopes || ',', ',task:write,') > 0`;

export async function approvalPrincipal(
  db: D1Database,
  projectId: string,
  actorId: string,
  agent: boolean,
): Promise<string | null> {
  if (!agent) return actorId;
  const row = await db
    .prepare(`SELECT a.user_id FROM agent_tokens a
    JOIN project_members pm ON pm.project_id = a.project_id AND pm.user_id = a.user_id
    WHERE a.id = ? AND a.project_id = ? AND ${activeTokenSql}`)
    .bind(actorId, projectId)
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

export function approvalActorGuard(
  projectId: string,
  actorId: string,
  userId: string,
  agent: boolean,
) {
  return agent
    ? {
        sql: `EXISTS (SELECT 1 FROM agent_tokens a JOIN project_members pm ON pm.project_id = a.project_id AND pm.user_id = a.user_id
      WHERE a.id = ? AND a.project_id = ? AND a.user_id = ? AND ${activeTokenSql})`,
        values: [actorId, projectId, userId],
      }
    : { sql: '1', values: [] as string[] };
}
