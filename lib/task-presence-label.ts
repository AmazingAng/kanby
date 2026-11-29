import type { SessionActivity } from '@/lib/interaction-sessions';

export type TaskAgentPresence = SessionActivity & {
  id: string;
  agentName: string;
  userName: string;
};

export const activityLabels: Record<SessionActivity['phase'], string> = {
  working: '正在处理',
  waiting_human: '等待人工',
  waiting_external: '等待外部',
  attention: '已请求操作授权',
  idle: '空闲',
  unknown: '状态未知',
  paused: '已暂停',
  ended: '已结束',
};

const humanWaitReasons: Record<string, string> = {
  input: '等指示',
  review: '等审阅',
  approval: '等批准',
  acceptance: '等验收',
};

export function activityLabel(item: SessionActivity, now = Date.now()) {
  const wait =
    item.phase === 'waiting_human' || item.phase === 'waiting_external';
  const reason = item.reason && humanWaitReasons[item.reason];
  const parts = [activityLabels[item.phase]];
  if (reason) parts.push(reason);
  if (wait && item.since !== null) {
    const minutes = Math.max(0, Math.floor((now - item.since) / 60_000));
    if (minutes >= 1440) parts.push(`${Math.floor(minutes / 1440)} 天`);
    else if (minutes >= 60) parts.push(`${Math.floor(minutes / 60)} 小时`);
    else parts.push(minutes === 0 ? '刚刚' : `${minutes} 分钟`);
  }
  if (item.stale) parts.push('活动信号过期');
  return parts.join(' · ');
}
