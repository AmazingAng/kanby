import { database } from '@/lib/db';
import { prepareTaskActivityStatement } from '@/lib/task-activity';

type AcceptanceRun = {
  repositoryId: string;
  projectIds: string[];
  workflow: string;
  headSha: string;
  runId: number;
  occurredAt: number;
  passed: boolean;
};

export async function verifyGitHubAcceptanceRun(run: AcceptanceRun) {
  const db = database();
  const pending = await db
    .prepare(`
    SELECT c.id, c.task_id, c.project_id, r.full_name
    FROM task_acceptance_items c JOIN tasks t ON t.id = c.task_id AND t.project_id = c.project_id
    JOIN github_repositories r ON r.id = ? AND r.active = 1
    JOIN github_project_repositories selected ON selected.project_id = c.project_id AND selected.repository_id = r.id
    WHERE c.verifier = 'ci' AND c.workflow = ? AND t.archived_at IS NULL AND t.status <> 'shipped'
      AND c.project_id IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM github_task_links l WHERE l.task_id = c.task_id AND l.project_id = c.project_id
        AND l.repository_id = r.id AND l.kind = 'pull_request' AND l.delivery_role = 'required' AND l.head_sha = ?)
  `)
    .bind(
      run.repositoryId,
      run.workflow,
      JSON.stringify(run.projectIds),
      run.headSha,
    )
    .all<{
      id: string;
      task_id: string;
      project_id: string;
      full_name: string;
    }>();
  const now = Date.now();
  const proofActor = `github:${run.repositoryId}`;
  for (const item of pending.results) {
    const proof = `https://github.com/${item.full_name}/actions/runs/${run.runId}`;
    await db.batch([
      db
        .prepare(`UPDATE task_acceptance_items SET completed = ?, evidence = ?, verified_by = ?,
        ci_repository_id = ?, ci_head_sha = ?, ci_updated_at = ?, updated_at = MAX(updated_at + 1, ?)
        WHERE id = ? AND task_id = ? AND project_id = ? AND verifier = 'ci' AND workflow = ?
          AND (ci_updated_at IS NULL OR ? > ci_updated_at OR (? = ci_updated_at AND ? = 0 AND completed = 1))
          AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_acceptance_items.task_id
            AND t.archived_at IS NULL AND t.status <> 'shipped')
          AND EXISTS (SELECT 1 FROM github_task_links l JOIN github_project_repositories p
              ON p.project_id = l.project_id AND p.repository_id = l.repository_id
            JOIN github_repositories r ON r.id = l.repository_id AND r.active = 1
            WHERE l.task_id = task_acceptance_items.task_id AND l.project_id = task_acceptance_items.project_id
              AND l.repository_id = ? AND l.kind = 'pull_request' AND l.delivery_role = 'required' AND l.head_sha = ?)`)
        .bind(
          Number(run.passed),
          proof,
          proofActor,
          run.repositoryId,
          run.headSha,
          run.occurredAt,
          now,
          item.id,
          item.task_id,
          item.project_id,
          run.workflow,
          run.occurredAt,
          run.occurredAt,
          Number(run.passed),
          run.repositoryId,
          run.headSha,
        ),
      prepareTaskActivityStatement(
        db,
        {
          projectId: item.project_id,
          taskId: item.task_id,
          source: 'github',
          actorId: proofActor,
          actorName: 'GitHub Actions',
          kind: run.passed ? 'acceptance.completed' : 'acceptance.reopened',
          summary: run.passed
            ? 'GitHub CI 通过了验收条件'
            : 'GitHub CI 未通过验收条件',
          body: proof,
          metadata: {
            criterionId: item.id,
            verifier: 'ci',
            headSha: run.headSha,
            workflow: run.workflow,
          },
          createdAt: now,
        },
        { onlyIfPreviousStatementChanged: true },
      ),
      db
        .prepare(
          'UPDATE tasks SET updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND changes() > 0',
        )
        .bind(now, item.task_id),
      db
        .prepare(
          'UPDATE projects SET updated_at = MAX(updated_at, ?) WHERE id = ? AND changes() > 0',
        )
        .bind(now, item.project_id),
    ]);
  }
}
