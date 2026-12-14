import { agentActiveSql } from '@/lib/agent-availability';
import type { AgentIdentity } from '@/lib/agent';
import type { AuthUser } from '@/lib/auth';
import { database, ensureSchema, getTaskById } from '@/lib/db';
import {
  prepareTaskActivityStatement,
  userActivityActor,
} from '@/lib/task-activity';
import { TaskSubmissionError } from '@/lib/task-submissions';
import { agentLabel } from '@/lib/task-turn';

/**
 * Makes the claiming agent the owner of a card nobody owns yet. A card that
 * is finished, archived or already owned keeps its owner. Returns whether the
 * agent became the owner.
 */
export async function takeOwnershipOnClaim(
  identity: AgentIdentity,
  taskId: string,
) {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  const [update] = await db.batch([
    db
      .prepare(
        `UPDATE tasks SET agent_id = ?
         WHERE id = ? AND project_id = ? AND agent_id IS NULL
           AND archived_at IS NULL AND status <> 'shipped'`,
      )
      .bind(identity.tokenId, taskId, identity.projectId),
    prepareTaskActivityStatement(
      db,
      {
        projectId: identity.projectId,
        taskId,
        source: 'agent',
        kind: 'task.agent_assigned',
        actorId: identity.tokenId,
        actorName: identity.agentName,
        actorLogin: identity.userLogin,
        actorAvatarUrl: identity.userAvatarUrl,
        summary: `${agentLabel(identity.userName, identity.agentName)} 开始负责这张卡`,
        metadata: {
          agentId: identity.tokenId,
          previousAgentId: null,
          via: 'claim',
        },
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  ]);
  return Number(update?.meta.changes ?? 0) > 0;
}

/**
 * A member assigns the card to one of the project's agents, or clears its
 * owner with `agentId: null`. Retired agents cannot own cards.
 */
export async function assignTaskAgent(input: {
  projectId: string;
  taskId: string;
  agentId: string | null;
  user: AuthUser;
}) {
  await ensureSchema();
  const db = database();
  const task = await db
    .prepare(
      `SELECT agent_id, status, archived_at FROM tasks WHERE id = ? AND project_id = ?`,
    )
    .bind(input.taskId, input.projectId)
    .first<{
      agent_id: string | null;
      status: string;
      archived_at: number | null;
    }>();
  if (!task) return null;
  if (task.archived_at !== null || task.status === 'shipped')
    throw new TaskSubmissionError(
      409,
      'task_finished',
      '已上线或已归档的卡不能更换负责 agent',
    );
  if (task.agent_id === input.agentId)
    return getTaskById(input.projectId, input.taskId);
  const agent = input.agentId
    ? await db
        .prepare(
          `SELECT a.id, a.name, u.name AS sponsor_name FROM agents a
           JOIN users u ON u.id = a.sponsor_user_id
           WHERE a.id = ? AND a.project_id = ? AND a.status <> 'retired'`,
        )
        .bind(input.agentId, input.projectId)
        .first<{ id: string; name: string; sponsor_name: string }>()
    : null;
  if (input.agentId && !agent)
    throw new TaskSubmissionError(
      400,
      'invalid_agent',
      '请选择本项目中未退役的 agent',
    );
  const actor = userActivityActor(input.user);
  const summary = agent
    ? `${input.user.name} 把这张卡交给 ${agentLabel(agent.sponsor_name, agent.name)} 负责`
    : `${input.user.name} 取消了负责 agent`;
  const [update] = await db.batch([
    db
      .prepare(
        `UPDATE tasks SET agent_id = ?
         WHERE id = ? AND project_id = ? AND agent_id IS ?
           AND archived_at IS NULL AND status <> 'shipped'
           AND (? IS NULL OR EXISTS (
             SELECT 1 FROM agents WHERE id = ? AND project_id = ? AND status <> 'retired'))`,
      )
      .bind(
        input.agentId,
        input.taskId,
        input.projectId,
        task.agent_id,
        input.agentId,
        input.agentId,
        input.projectId,
      ),
    prepareTaskActivityStatement(
      db,
      {
        projectId: input.projectId,
        taskId: input.taskId,
        source: 'user',
        kind: 'task.agent_assigned',
        ...actor,
        summary,
        metadata: {
          agentId: input.agentId,
          previousAgentId: task.agent_id,
          via: 'member',
        },
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  ]);
  if (Number(update?.meta.changes ?? 0) === 0)
    throw new TaskSubmissionError(
      409,
      'agent_owner_changed',
      '负责 agent 刚被其他人修改，请刷新后重试',
    );
  return getTaskById(input.projectId, input.taskId);
}

export type AssignableAgent = {
  id: string;
  name: string;
  label: string;
  status: 'active' | 'paused';
  sponsorUserId: string;
  canDelegate: boolean;
};

/** The project's agents a member may make responsible for a card. */
export async function listAssignableAgents(
  projectId: string,
): Promise<AssignableAgent[]> {
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT a.id, a.name, a.status, a.sponsor_user_id, u.name AS sponsor_name, ${agentActiveSql('a.id', 'a.project_id', true)} AS writable
       FROM agents a
       JOIN project_members pm ON pm.project_id = a.project_id AND pm.user_id = a.sponsor_user_id
       JOIN users u ON u.id = a.sponsor_user_id
       WHERE a.project_id = ? AND a.status <> 'retired'
       ORDER BY u.name, a.name, a.id`,
    )
    .bind(Date.now(), projectId)
    .all<{
      writable: number;
      id: string;
      name: string;
      status: 'active' | 'paused';
      sponsor_user_id: string;
      sponsor_name: string;
    }>();
  return result.results.map((row) => ({
    id: row.id,
    name: row.name,
    label: agentLabel(row.sponsor_name, row.name),
    status: row.status,
    sponsorUserId: row.sponsor_user_id,
    canDelegate: Boolean(row.writable),
  }));
}
