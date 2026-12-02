import type { TaskActivityActor } from '@/lib/db';
import { TaskSubmissionError } from '@/lib/task-submissions';
import type { SplitChild } from '@/lib/task-split-schema';

// Capture BEFORE loading rows; compare again in the first child INSERT. CI and
// evidence can change without bumping the parent's editor revision.
export const splitSnapshotSql = `json_object(
  'checks', (SELECT json_group_array(json_array(id, body, completed, verifier, workflow, evidence, verified_by, updated_at)) FROM (SELECT * FROM task_acceptance_items WHERE task_id = tasks.id ORDER BY id)),
  'links', (SELECT json_group_array(json_array(repository_id, kind, item_number, url, head_sha, state, delivery_role, updated_at)) FROM (SELECT * FROM github_task_links WHERE task_id = tasks.id ORDER BY repository_id, kind, item_number)),
  'evidence', (SELECT json_group_array(value) FROM (SELECT value FROM task_delivery_evidence WHERE task_id = tasks.id ORDER BY value)),
  'submission', (SELECT json_object('id', id, 'status', status, 'reviewer', acceptor_user_id, 'snapshot', snapshot, 'evidence', evidence) FROM task_submissions WHERE task_id = tasks.id))`;

type Criterion = {
  id: string;
  body: string;
  verifier: string | null;
  workflow: string | null;
  completed: number;
  evidence: string | null;
  verified_by: string | null;
};
export async function prepareSplitAllocation(
  db: D1Database,
  projectId: string,
  parentId: string,
  children: SplitChild[],
  actor: TaskActivityActor | undefined,
  userId: string,
) {
  const snapshot = await db
    .prepare(
      `SELECT ${splitSnapshotSql} AS snapshot FROM tasks WHERE id = ? AND project_id = ?`,
    )
    .bind(parentId, projectId)
    .first<{ snapshot: string }>();
  if (!snapshot)
    throw new TaskSubmissionError(404, 'not_found', '父卡已不存在');
  const [criteria, links, evidence, members, pending] = await Promise.all([
    db
      .prepare(
        'SELECT * FROM task_acceptance_items WHERE task_id = ? AND project_id = ? ORDER BY position, id',
      )
      .bind(parentId, projectId)
      .all<Criterion>(),
    db
      .prepare(
        "SELECT url FROM github_task_links WHERE task_id = ? AND project_id = ? AND kind = 'pull_request'",
      )
      .bind(parentId, projectId)
      .all<{ url: string }>(),
    db
      .prepare(
        "SELECT value FROM task_delivery_evidence WHERE task_id = ? UNION SELECT value FROM task_submissions s, json_each(s.evidence) WHERE s.task_id = ? AND s.status = 'pending'",
      )
      .bind(parentId, parentId)
      .all<{ value: string }>(),
    db
      .prepare('SELECT user_id, role FROM project_members WHERE project_id = ?')
      .bind(projectId)
      .all<{ user_id: string; role: string }>(),
    db
      .prepare(
        "SELECT acceptor_user_id FROM task_submissions WHERE task_id = ? AND project_id = ? AND status = 'pending'",
      )
      .bind(parentId, projectId)
      .first<{ acceptor_user_id: string }>(),
  ]);
  const sourceCriteria = new Map(criteria.results.map((c) => [c.id, c]));
  const member = members.results.find((m) => m.user_id === userId);
  if (!member) throw new TaskSubmissionError(403, 'forbidden', 'Forbidden');
  const movesRequirements = children.some((c) => c.acceptanceIds.length);
  // Splitting stales the pending delivery and adds children only a human can
  // ship, so an agent must not restructure a card that awaits acceptance.
  if (pending && actor?.source === 'agent')
    throw new TaskSubmissionError(
      403,
      'requires_designated_acceptor',
      '卡片正在等待验收，请由验收人或项目负责人拆分',
    );
  if (
    pending &&
    movesRequirements &&
    (actor?.source === 'agent' ||
      (member.role !== 'owner' && pending.acceptor_user_id !== userId))
  )
    throw new TaskSubmissionError(
      403,
      'requires_designated_acceptor',
      '待验收清单只能由指定验收人或项目负责人拆分',
    );
  for (const child of children) {
    if (
      child.acceptanceIds.some((id) => !sourceCriteria.has(id)) ||
      child.pullRequests.some(
        (pr) => !links.results.some((link) => link.url === pr.url),
      ) ||
      child.evidence.some(
        (value) => !evidence.results.some((e) => e.value === value),
      ) ||
      !members.results.some((m) => m.user_id === child.reviewerId)
    )
      throw new TaskSubmissionError(
        400,
        'invalid_split_selection',
        '请选择父卡现有的验收项、PR、证据和有效的项目成员',
      );
  }
  const guard = `(${splitSnapshotSql}) = ?
    AND EXISTS (SELECT 1 FROM project_members WHERE project_id = tasks.project_id AND user_id = ?)
    AND NOT EXISTS (SELECT 1 FROM json_each(?) chosen WHERE NOT EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = tasks.project_id AND pm.user_id = chosen.value))
    ${actor?.source === 'agent' ? 'AND NOT EXISTS (SELECT 1 FROM task_agent_claims WHERE task_id = tasks.id AND lease_expires_at > ? AND token_id <> ?)' : ''}
    ${pending && movesRequirements ? `AND EXISTS (SELECT 1 FROM project_members pm JOIN task_submissions s ON s.project_id = pm.project_id WHERE s.task_id = tasks.id AND pm.user_id = ? AND (pm.role = 'owner' OR pm.user_id = s.acceptor_user_id))` : ''}`;
  const values: (string | number)[] = [
    snapshot.snapshot,
    userId,
    JSON.stringify(children.map((c) => c.reviewerId)),
  ];
  if (actor?.source === 'agent') values.push(Date.now(), actor.actorId);
  if (pending && movesRequirements) values.push(userId);
  return {
    guard,
    values,
    audit: children.map((child) => ({
      ...child,
      acceptance: child.acceptanceIds.map((id) => sourceCriteria.get(id)),
    })),
    statements(child: SplitChild, childId: string, now: number) {
      const created =
        'EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND created_at = ?)';
      const statements: D1PreparedStatement[] = [];
      for (const [position, id] of child.acceptanceIds.entries())
        statements.push(
          db
            .prepare(
              `UPDATE task_acceptance_items SET task_id = ?, position = ?, completed = 0, evidence = NULL, verified_by = NULL,
         ci_repository_id = NULL, ci_head_sha = NULL, ci_updated_at = NULL, updated_at = MAX(updated_at + 1, ?)
         WHERE id = ? AND task_id = ? AND project_id = ? AND ${created}`,
            )
            .bind(
              childId,
              position,
              now,
              id,
              parentId,
              projectId,
              childId,
              projectId,
              now,
            ),
        );
      for (const pr of child.pullRequests)
        statements.push(
          db
            .prepare(
              `INSERT INTO github_task_links (task_id, project_id, repository_id, kind, item_number, branch, url, title, state, ci_status, head_sha, head_updated_at, issue_updated_at, delivery_role, updated_at)
         SELECT ?, project_id, repository_id, kind, item_number, branch, url, title, state, ci_status, head_sha, head_updated_at, issue_updated_at, ?, ?
         FROM github_task_links WHERE task_id = ? AND project_id = ? AND url = ? AND kind = 'pull_request' AND ${created}`,
            )
            .bind(
              childId,
              pr.deliveryRole,
              now,
              parentId,
              projectId,
              pr.url,
              childId,
              projectId,
              now,
            ),
        );
      for (const value of new Set(child.evidence))
        statements.push(
          db
            .prepare(
              `INSERT INTO task_delivery_evidence (task_id, value) SELECT ?, value FROM (SELECT value FROM task_delivery_evidence WHERE task_id = ? UNION SELECT value FROM task_submissions s, json_each(s.evidence) WHERE s.task_id = ? AND s.status = 'pending') WHERE value = ? AND ${created}`,
            )
            .bind(childId, parentId, parentId, value, childId, projectId, now),
        );
      return statements;
    },
  };
}
