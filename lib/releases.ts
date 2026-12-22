import { database } from '@/lib/db';
import { TaskSubmissionError } from '@/lib/task-submissions';
import { taskRef } from '@/lib/turns';

// A project's release script reports which commit an environment now runs and
// which merged PRs that commit contains (it reads its own git history). The
// first release carrying a PR marks it live in that environment; cards read
// that to show "已上线" or "待上线" next to each delivery PR.

export const RELEASE_ENVIRONMENT = /^[a-z][a-z0-9-]{0,31}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const MAX_PULL_REQUESTS = 500;

export type ReleaseActor = {
  projectId: string;
  userId: string;
  agentId?: string | null;
};

export type PendingRelease = {
  repository: string;
  number: number;
  url: string;
};

const invalid = (message: string) =>
  new TaskSubmissionError(400, 'invalid_release', message);

export function parseReleaseEnvironment(value: unknown) {
  if (typeof value !== 'string' || !RELEASE_ENVIRONMENT.test(value))
    throw invalid(
      'environment 须为小写字母开头的 1-32 位名称，例如 production',
    );
  return value;
}

/** Merged PRs linked to this project's cards and not yet live in `environment`. */
export async function pendingReleases(
  projectId: string,
  environment: string,
): Promise<PendingRelease[]> {
  const rows = await database()
    .prepare(
      `SELECT gr.full_name AS repository, gtl.item_number AS number, MIN(gtl.url) AS url
       FROM github_task_links gtl JOIN github_repositories gr ON gr.id = gtl.repository_id
       WHERE gtl.project_id = ? AND gtl.kind = 'pull_request' AND gtl.state = 'merged'
         AND NOT EXISTS (SELECT 1 FROM github_released_items ri WHERE ri.project_id = gtl.project_id
           AND ri.repository_id = gtl.repository_id AND ri.item_number = gtl.item_number AND ri.environment = ?)
       GROUP BY gtl.repository_id, gtl.item_number
       ORDER BY gr.full_name, gtl.item_number
       LIMIT ${MAX_PULL_REQUESTS}`,
    )
    .bind(projectId, environment)
    .all<PendingRelease>();
  return rows.results.map((row) => ({ ...row, number: Number(row.number) }));
}

/**
 * Record that `commit` is live in `environment` and mark the listed merged
 * PRs as carried by it. Idempotent: the same commit reuses its release, and a
 * PR already live keeps its first release.
 */
export async function recordRelease(actor: ReleaseActor, body: unknown) {
  const input = (body ?? {}) as Record<string, unknown>;
  const environment = parseReleaseEnvironment(input.environment);
  const commit =
    typeof input.commit === 'string' ? input.commit.toLowerCase() : '';
  if (!COMMIT.test(commit)) throw invalid('commit 须为完整的 40 位提交 SHA');
  if (typeof input.repository !== 'string' || !input.repository.includes('/'))
    throw invalid('repository 须为 owner/name');
  const numbers = input.pullRequests ?? [];
  if (
    !Array.isArray(numbers) ||
    numbers.length > MAX_PULL_REQUESTS ||
    !numbers.every((n) => Number.isSafeInteger(n) && n > 0)
  )
    throw invalid(`pullRequests 须为最多 ${MAX_PULL_REQUESTS} 个 PR 编号`);

  const db = database();
  const repository = await db
    .prepare(
      `SELECT gr.id, gr.full_name FROM github_repositories gr
       WHERE lower(gr.full_name) = lower(?) AND (
         EXISTS (SELECT 1 FROM github_project_repositories p WHERE p.project_id = ? AND p.repository_id = gr.id)
         OR EXISTS (SELECT 1 FROM github_task_links l WHERE l.project_id = ? AND l.repository_id = gr.id))
       LIMIT 1`,
    )
    .bind(input.repository, actor.projectId, actor.projectId)
    .first<{ id: string; full_name: string }>();
  if (!repository)
    throw new TaskSubmissionError(
      404,
      'repository_not_found',
      `项目没有关联仓库 ${input.repository}`,
    );

  const now = Date.now();
  const releaseId = `SELECT id FROM project_releases WHERE project_id = ? AND repository_id = ? AND environment = ? AND commit_sha = ?`;
  const key = [actor.projectId, repository.id, environment, commit];
  const [, items, release] = await db.batch<{
    id: string;
    released_at: number;
  }>([
    db
      .prepare(
        `INSERT OR IGNORE INTO project_releases (id, project_id, repository_id, environment, commit_sha, released_at, user_id, agent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        ...key,
        now,
        actor.userId,
        actor.agentId ?? null,
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO github_released_items (project_id, repository_id, item_number, environment, release_id)
         SELECT DISTINCT gtl.project_id, gtl.repository_id, gtl.item_number, ?, (${releaseId})
         FROM github_task_links gtl
         WHERE gtl.project_id = ? AND gtl.repository_id = ? AND gtl.kind = 'pull_request' AND gtl.state = 'merged'
           AND gtl.item_number IN (SELECT value FROM json_each(?))`,
      )
      .bind(
        environment,
        ...key,
        actor.projectId,
        repository.id,
        JSON.stringify(numbers),
      ),
    db
      .prepare(
        `SELECT id, released_at FROM project_releases WHERE id = (${releaseId})`,
      )
      .bind(...key),
  ]);
  const row = release.results[0];
  const tasks = await db
    .prepare(
      `SELECT DISTINCT t.id, t.task_number FROM github_released_items ri
       JOIN github_task_links gtl ON gtl.project_id = ri.project_id AND gtl.repository_id = ri.repository_id
         AND gtl.item_number = ri.item_number AND gtl.kind = 'pull_request'
       JOIN tasks t ON t.id = gtl.task_id AND t.project_id = gtl.project_id AND t.archived_at IS NULL
       WHERE ri.release_id = ? ORDER BY t.task_number`,
    )
    .bind(row.id)
    .all<{ id: string; task_number: number | null }>();
  return {
    id: row.id,
    repository: repository.full_name,
    environment,
    commit,
    releasedAt: Number(row.released_at),
    newlyLive: items.meta.changes ?? 0,
    tasks: tasks.results.map((task) => taskRef(task)),
  };
}
