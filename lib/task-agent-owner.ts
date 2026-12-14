import { agentLabel } from '@/lib/task-turn';

/**
 * The agent responsible for a card over time (`tasks.agent_id`). Unlike a
 * claim, which is a short lease that keeps two agents from editing at once,
 * ownership stays when the lease ends. Claiming an unowned card makes the
 * claiming agent its owner; a member may assign or clear the owner.
 */
export type TaskAgentOwner = {
  id: string;
  name: string;
  /** "Alice 的 codex". */
  label: string;
  sponsorUserId: string;
  status: 'active' | 'paused' | 'retired';
  /** Active, sponsor still a member and holding a live token. */
  available: boolean;
  runnerAttempted?: boolean;
};

const nowMs = `CAST(strftime('%s','now') AS INTEGER) * 1000`;

export const AGENT_OWNER_COLUMNS = `t.agent_id, oa.name AS owner_agent_name, oa.status AS owner_agent_status,
  oa.sponsor_user_id AS owner_agent_sponsor_id, ou.name AS owner_agent_sponsor_name,
  EXISTS (SELECT 1 FROM task_events re WHERE re.project_id=t.project_id AND re.dedupe_key='runner:'||t.id||':'||t.turn_since) AS runner_attempted,
  CASE WHEN oa.status = 'active'
    AND EXISTS (SELECT 1 FROM project_members opm WHERE opm.project_id = oa.project_id AND opm.user_id = oa.sponsor_user_id)
    AND EXISTS (SELECT 1 FROM agent_tokens oat WHERE oat.agent_id = oa.id AND oat.revoked_at IS NULL
      AND (oat.expires_at IS NULL OR oat.expires_at > ${nowMs}))
  THEN 1 ELSE 0 END AS owner_agent_available`;

export const AGENT_OWNER_JOINS = `LEFT JOIN agents oa ON oa.id = t.agent_id AND oa.project_id = t.project_id
  LEFT JOIN users ou ON ou.id = oa.sponsor_user_id`;

export type AgentOwnerRow = {
  runner_attempted?: number;
  agent_id?: string | null;
  owner_agent_name?: string | null;
  owner_agent_status?: string | null;
  owner_agent_sponsor_id?: string | null;
  owner_agent_sponsor_name?: string | null;
  owner_agent_available?: number | null;
};

export function mapAgentOwner(row: AgentOwnerRow): TaskAgentOwner | undefined {
  if (!row.agent_id || !row.owner_agent_name || !row.owner_agent_sponsor_id)
    return undefined;
  const status =
    row.owner_agent_status === 'paused' || row.owner_agent_status === 'retired'
      ? row.owner_agent_status
      : 'active';
  return {
    id: row.agent_id,
    name: row.owner_agent_name,
    label: row.owner_agent_sponsor_name
      ? agentLabel(row.owner_agent_sponsor_name, row.owner_agent_name)
      : row.owner_agent_name,
    sponsorUserId: row.owner_agent_sponsor_id,
    status,
    available: Boolean(row.owner_agent_available),
    ...(row.runner_attempted ? { runnerAttempted: true } : {}),
  };
}
