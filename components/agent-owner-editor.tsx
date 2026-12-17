import type { TaskAgentOwner } from '@/lib/task-agent-owner';

export function agentOwnerHint(agent: TaskAgentOwner) {
  if (agent.status === 'paused') return '已暂停';
  if (!agent.available) return '暂不可用';
  return null;
}
