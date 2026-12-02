import { database } from '@/lib/db';

export const AUTONOMY_LEVELS = ['supervised', 'peer', 'autonomous'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

export const AUTONOMY_LABELS: Record<Autonomy, string> = {
  supervised: '人工把关',
  peer: 'Agent 互审',
  autonomous: '自主交付',
};

export function isAutonomy(value: unknown): value is Autonomy {
  return AUTONOMY_LEVELS.some((level) => level === value);
}

export async function getProjectAutonomy(
  projectId: string,
  db: D1Database = database(),
): Promise<Autonomy> {
  const row = await db
    .prepare('SELECT autonomy FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ autonomy: string }>();
  return isAutonomy(row?.autonomy) ? row.autonomy : 'supervised';
}

/** Whether agents may accept each other's deliveries and archive cards. */
export function agentsMayDecide(autonomy: Autonomy) {
  return autonomy !== 'supervised';
}

export async function setProjectAutonomy(projectId: string, value: Autonomy) {
  await database()
    .prepare('UPDATE projects SET autonomy = ?, updated_at = ? WHERE id = ?')
    .bind(value, Date.now(), projectId)
    .run();
}
