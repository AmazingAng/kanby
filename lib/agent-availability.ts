/**
 * SQL that is true when the agent `idExpr` in project `projectExpr` can act
 * and receive work: it is active, its sponsor is still a project member and
 * it holds at least one live token. Binds one parameter, the current time,
 * after any placeholders used in `idExpr` and `projectExpr`.
 */
export function agentActiveSql(
  idExpr: string,
  projectExpr: string,
  requireWrite = false,
) {
  return `EXISTS (SELECT 1 FROM agents ag
    JOIN project_members agm ON agm.project_id = ag.project_id AND agm.user_id = ag.sponsor_user_id
    WHERE ag.id = ${idExpr} AND ag.project_id = ${projectExpr} AND ag.status = 'active'
      AND EXISTS (SELECT 1 FROM agent_tokens agt WHERE agt.agent_id = ag.id
        AND agt.revoked_at IS NULL ${requireWrite ? "AND instr(',' || agt.scopes || ',', ',task:write,') > 0" : ''} AND (agt.expires_at IS NULL OR agt.expires_at > ?)))`;
}
