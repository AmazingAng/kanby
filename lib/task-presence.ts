import { database } from '@/lib/db';
import { activity, type SessionState } from '@/lib/interaction-sessions';
import type { TaskAgentPresence } from '@/lib/task-presence-label';

export async function taskPresence(projectId: string, taskId?: string) {
  const db = database();
  const query =
    db.prepare(`SELECT task_id,id,agent_name,user_name,state_json FROM (
    SELECT task_id,id,agent_name,user_name,state_json,
      ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY
        json_extract(state_json, '$.wait.id') IS NULL, updated_at DESC, id) AS rank
    FROM interaction_sessions
    WHERE project_id=? AND task_id IS NOT NULL AND ended_at IS NULL
    ${taskId === undefined ? '' : 'AND task_id=?'}
    ) WHERE rank<=5 ORDER BY task_id,rank`);
  const { results } = await (
    taskId === undefined ? query.bind(projectId) : query.bind(projectId, taskId)
  ).all<{
    task_id: string;
    id: string;
    agent_name: string;
    user_name: string;
    state_json: string;
  }>();
  const now = Date.now();
  const byTask = new Map<string, TaskAgentPresence[]>();
  for (const row of results) {
    const items = byTask.get(row.task_id) ?? [];
    items.push({
      id: row.id,
      agentName: row.agent_name,
      userName: row.user_name,
      ...activity(JSON.parse(row.state_json) as SessionState, now),
    });
    byTask.set(row.task_id, items);
  }
  return byTask;
}
