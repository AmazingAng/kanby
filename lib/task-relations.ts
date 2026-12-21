import { database, type TaskRecord } from '@/lib/db';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import { TaskSubmissionError } from '@/lib/task-submissions';
import { actorDisplayName, taskRef, type CollabActor } from '@/lib/turns';
import { relatedWork, type RelatedCard } from '@/lib/related-work';
import {
  typeNames,
  type RelationKind,
  mapRelations,
  relationColumns,
  type RelationRow,
} from '@/lib/task-relation-row';
import type { TaskCommand } from '@/lib/task-command-schema';

type Target = { id: string; task_number: number | null };
const missing = () =>
  new TaskSubmissionError(404, 'relation_not_found', '关联卡片不存在或已归档');
const conflict = () =>
  new TaskSubmissionError(
    409,
    'relation_conflict',
    '卡片或关系已变化，请刷新。修改已有关系请先解除。',
  );

export async function relationTarget(projectId: string, ref: string) {
  const number = /^KANBY-([1-9]\d{0,8})$/i.exec(ref)?.[1];
  const target = await database()
    .prepare(
      `SELECT id,task_number FROM tasks WHERE project_id=? AND archived_at IS NULL AND ${number ? 'task_number' : 'id'}=?`,
    )
    .bind(projectId, number ? Number(number) : ref)
    .first<Target>();
  if (!target) throw missing();
  return target;
}

function activity(
  projectId: string,
  taskId: string,
  actor: CollabActor,
  kind: string,
  message: string,
  metadata: Record<string, unknown>,
) {
  return prepareTaskActivityStatement(
    database(),
    {
      projectId,
      taskId,
      kind,
      source: actor.source,
      actorId: actor.tokenId ?? actor.userId,
      actorName: actor.agentName ?? actor.userName,
      actorLogin: actor.userLogin,
      actorAvatarUrl: actor.avatarUrl,
      summary: actorDisplayName(actor) + ' ' + message,
      metadata,
    },
    { onlyIfPreviousStatementChanged: true },
  );
}

// All three writes recheck the source at the write boundary, including a claim
// acquired after the API authorized the command. Only the source is edited.
const editable = `s.id=? AND s.project_id=? AND s.archived_at IS NULL
 AND EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=s.project_id AND m.user_id=?)
 AND (? IS NULL OR NOT EXISTS(SELECT 1 FROM task_agent_claims c WHERE c.task_id=s.id AND c.token_id<>? AND c.lease_expires_at>?))`;
function guard(projectId: string, taskId: string, actor: CollabActor) {
  return [
    taskId,
    projectId,
    actor.userId,
    actor.tokenId,
    actor.tokenId,
    Date.now(),
  ];
}
function linkStatements(
  projectId: string,
  taskId: string,
  target: Target,
  kind: RelationKind,
  actor: CollabActor,
  remove: boolean,
  creating = false,
) {
  const db = database();
  const args = guard(projectId, taskId, actor);
  const cards = `FROM tasks s JOIN tasks t ON t.project_id=s.project_id AND t.id=? AND t.archived_at IS NULL WHERE ${editable}`;
  const write = remove
    ? db
        .prepare(`DELETE FROM task_relations WHERE project_id=? AND kind=? AND
   ((task_id=? AND target_id=?) OR (kind='related' AND task_id=? AND target_id=?))
   AND EXISTS(SELECT 1 ${cards})`)
        .bind(
          projectId,
          kind,
          taskId,
          target.id,
          target.id,
          taskId,
          target.id,
          ...args,
        )
    : db
        .prepare(`INSERT INTO task_relations(project_id,task_id,target_id,kind,created_by,created_at)
   SELECT s.project_id,s.id,t.id,?,?,? ${cards} ${creating ? '' : 'ON CONFLICT DO NOTHING'}`)
        .bind(
          kind,
          actor.tokenId ?? actor.userId,
          Date.now(),
          target.id,
          ...args,
        );
  return [
    write,
    activity(
      projectId,
      taskId,
      actor,
      remove ? 'relation.removed' : 'relation.added',
      (remove ? '解除了' : '添加了') +
        (kind === 'fixes' ? '修复关系' : '关联') +
        ' ' +
        taskRef(target),
      { kind, target: target.id, ref: taskRef(target) },
    ),
  ];
}
export function createLinkStatements(
  projectId: string,
  taskId: string,
  target: Target,
  kind: RelationKind,
  actor: CollabActor,
) {
  return linkStatements(projectId, taskId, target, kind, actor, false, true);
}

export async function editWork(
  projectId: string,
  input: Extract<TaskCommand, { type: 'classify' | 'relate' }>,
  actor: CollabActor,
) {
  const db = database();
  const { taskId } = input;
  if (input.type === 'classify') {
    const [result] = await db.batch([
      db
        .prepare(
          `UPDATE tasks AS s SET work_type=?,priority=? WHERE ${editable} AND s.work_type=? AND s.priority IS ?`,
        )
        .bind(
          input.workType,
          input.priority,
          ...guard(projectId, taskId, actor),
          input.expected.workType,
          input.expected.priority,
        ),
      activity(
        projectId,
        taskId,
        actor,
        'task.classified',
        '设置为 ' +
          typeNames[input.workType] +
          ' · ' +
          (input.priority ?? '未定优先级'),
        { workType: input.workType, priority: input.priority },
      ),
    ]);
    if (!result.meta.changes) throw conflict();
    return { changed: true };
  }
  const target = await relationTarget(projectId, input.relation.target);
  if (target.id === taskId)
    throw new TaskSubmissionError(400, 'self_relation', '不能关联卡片自身');
  const kind = input.relation.kind;
  const results = await db.batch<{
    direction: string | null;
    kind: RelationKind | null;
  }>([
    ...linkStatements(projectId, taskId, target, kind, actor, !!input.remove),
    db
      .prepare(`SELECT r.task_id AS direction,r.kind FROM tasks s
 JOIN tasks t ON t.project_id=s.project_id AND t.id=? AND t.archived_at IS NULL
 LEFT JOIN task_relations r ON r.project_id=s.project_id AND
 ((r.task_id=s.id AND r.target_id=t.id) OR (r.task_id=t.id AND r.target_id=s.id))
 WHERE ${editable}`)
      .bind(target.id, ...guard(projectId, taskId, actor)),
  ]);
  const row = results[2].results[0];
  // A fix is edited only on the fixing card, whose claim guards it. Any change
  // attempted from the fixed card (remove, inverse fix or a different kind)
  // names that card instead of asking for a refresh that cannot help.
  if (
    row?.kind === 'fixes' &&
    row.direction === target.id &&
    !results[0].meta.changes
  )
    throw new TaskSubmissionError(
      input.remove ? 400 : 409,
      'relation_direction',
      `${taskRef(target)} 修复这张卡。修复关系只能在 ${taskRef(target)} 上${input.remove ? '解除' : '修改'}。`,
    );
  if (
    !row ||
    (input.remove
      ? row.kind !== null
      : row.kind !== kind || (kind === 'fixes' && row.direction !== taskId))
  )
    throw conflict();
  return { changed: !!results[0].meta.changes };
}

// Collect lightweight rows first. Never expand a neighbour's own links.
// Only the 24 selected cards need text and PR history.
export async function relatedContext(projectId: string, task: TaskRecord) {
  const db = database();
  const neighbours = await db
    .prepare(`WITH children AS (
 SELECT t.id,t.status,t.task_number,t.parent_task_id,${relationColumns}
 FROM tasks t WHERE t.project_id=? AND t.parent_task_id=? AND t.archived_at IS NULL
), direct AS (
 SELECT t.id,t.parent_task_id FROM tasks t JOIN json_each(?) j ON j.value=t.id
 WHERE t.project_id=? AND t.archived_at IS NULL
), candidates AS (
 SELECT id FROM direct UNION SELECT parent_task_id FROM direct UNION SELECT ?
 UNION SELECT json_extract(j.value,'$.id') FROM children c,json_each(c.relations_json) j
)
SELECT * FROM children UNION ALL
SELECT t.id,t.status,t.task_number,t.parent_task_id,t.work_type,t.priority,NULL
FROM candidates c JOIN tasks t ON t.id=c.id
WHERE t.id<>? AND t.project_id=? AND t.archived_at IS NULL AND t.id NOT IN (SELECT id FROM children)`)
    .bind(
      projectId,
      task.id,
      JSON.stringify(task.relations?.map((link) => link.id) ?? []),
      projectId,
      task.parent?.id ?? null,
      task.id,
      projectId,
    )
    .all<
      Target & RelationRow & { parent_task_id: string | null; status: string }
    >();
  const cards: RelatedCard[] = neighbours.results.map((row) => ({
    id: row.id,
    number: row.task_number ?? undefined,
    status: row.status,
    parent: row.parent_task_id ? { id: row.parent_task_id } : undefined,
    ...mapRelations(row),
  }));
  const { rows, quality } = relatedWork(task, cards);
  const parent =
    task.parent && cards.find((card) => card.id === task.parent?.id);
  if (parent && !rows.some((row) => row.card.id === parent.id))
    rows.push({ card: parent, kind: 'feature' });
  const selected = rows.slice(0, 24);
  if (!selected.length) return { relatedContext: [], relatedQuality: quality };
  const result = await db
    .prepare(`SELECT t.id,t.task_number,t.title,t.status,t.work_type AS workType,t.priority,
 substr(coalesce(nullif(t.brief,''),t.note),1,320) AS summary,
 (SELECT json_group_array(json_object('url',url,'state',state,'head',head_sha,'role',delivery_role)) FROM
 (SELECT url,state,head_sha,delivery_role FROM github_task_links g WHERE g.task_id=t.id AND g.project_id=t.project_id AND g.kind='pull_request' ORDER BY g.updated_at DESC,g.url LIMIT 3)) AS links
 FROM tasks t WHERE t.id IN(SELECT value FROM json_each(?)) AND t.project_id=? AND t.archived_at IS NULL`)
    .bind(JSON.stringify(selected.map((row) => row.card.id)), projectId)
    .all<Target & { links: string }>();
  const byId = new Map(result.results.map((row) => [row.id, row]));
  const relatedContext = selected.flatMap(({ card, kind, via }) => {
    const detail = byId.get(card.id);
    if (!detail) return [];
    const { task_number, id, links, ...row } = detail;
    return [
      {
        ...row,
        ref: taskRef({ id, task_number }),
        kind,
        via: via?.map((origin) => ({
          ref: taskRef({
            id: origin.card.id,
            task_number: origin.card.number ?? null,
          }),
          kind: origin.kind,
        })),
        pullRequests: JSON.parse(links),
      },
    ];
  });
  return { relatedContext, relatedQuality: quality };
}
