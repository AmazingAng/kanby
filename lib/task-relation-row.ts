export const workTypes = ['task', 'feature', 'bug', 'improvement'] as const;
export const priorities = ['P0', 'P1', 'P2', 'P3'] as const;
export type WorkType = (typeof workTypes)[number];
export type Priority = (typeof priorities)[number];
export type RelationKind = 'fixes' | 'related';
export type CardLink = { id: string; kind: RelationKind | 'fixedBy' };
export type WorkFields = {
  workType?: WorkType;
  priority?: Priority | null;
  relations?: CardLink[];
};
export const typeNames: Record<WorkType, string> = {
  task: '任务',
  feature: '功能',
  bug: 'Bug',
  improvement: '改进',
};

// Two indexed lookups per row. Never pull the target's text into a board poll.
export const relationColumns = `t.work_type,t.priority,
 (SELECT json_group_array(json_object('id',other.id,'kind',
   CASE WHEN r.kind='fixes' AND r.target_id=t.id THEN 'fixedBy' ELSE r.kind END))
  FROM task_relations r JOIN tasks other ON other.id=CASE WHEN r.task_id=t.id THEN r.target_id ELSE r.task_id END
  WHERE (r.task_id=t.id OR r.target_id=t.id) AND r.project_id=t.project_id
   AND other.project_id=t.project_id AND other.archived_at IS NULL) AS relations_json`;

export type RelationRow = {
  work_type?: WorkType;
  priority?: Priority | null;
  relations_json?: string;
};
export function mapRelations(row: RelationRow): WorkFields {
  return {
    workType: row.work_type ?? 'task',
    priority: row.priority ?? null,
    relations: JSON.parse(row.relations_json ?? '[]') as CardLink[],
  };
}
