import { getAuthConfig } from '@/lib/auth';
import { database } from '@/lib/db';
import {
  createInstallationToken,
  getGitHubAppConfig,
  githubApiRequest,
  parseGitHubItemUrl,
  type GitHubAppConfig,
} from '@/lib/github';

const retryMs = 10 * 60 * 1000;
const markerPattern = /<!-- kanby-issue:([a-f0-9-]{36}) -->/;

type Publication = {
  task_id: string;
  project_id: string;
  repository_id: string;
  marker: string;
  status: 'pending' | 'sending' | 'uncertain';
  created_at: number;
  installation_id: string;
  full_name: string;
  title: string;
  task_number: number | null;
  slug: string | null;
};

export type PublishedGitHubIssue = {
  number: number;
  title: string;
  html_url: string;
  state: string;
  body?: string;
  user?: { login?: string; type?: string };
  performed_via_github_app?: { id?: number };
};
type Issue = PublishedGitHubIssue;

export function enqueueGitHubIssue(
  db: D1Database,
  projectId: string,
  taskId: string,
  now: number,
) {
  return db
    .prepare(`
    INSERT INTO github_issue_publications (task_id, project_id, repository_id, marker, created_at, next_attempt_at)
    SELECT t.id, t.project_id, config.repository_id, ?, ?, ?
    FROM tasks t JOIN github_issue_repositories config ON config.project_id = t.project_id
    WHERE t.id = ? AND t.project_id = ? AND t.archived_at IS NULL AND t.status <> 'shipped'
      AND t.turn_reason = 'developing' AND t.turn_kind IN ('member', 'agent')
      AND NOT EXISTS (SELECT 1 FROM github_task_links link WHERE link.task_id = t.id AND link.project_id = t.project_id AND link.kind = 'issue')
    ON CONFLICT(task_id) DO UPDATE SET repository_id = excluded.repository_id, next_attempt_at = excluded.next_attempt_at, error = NULL
    WHERE github_issue_publications.status = 'pending' AND github_issue_publications.repository_id <> excluded.repository_id
  `)
    .bind(crypto.randomUUID(), now, now, taskId, projectId);
}

async function savePublishedIssue(
  db: D1Database,
  job: Pick<
    Publication,
    'task_id' | 'project_id' | 'repository_id' | 'full_name'
  >,
  issue: Issue,
) {
  const parsed =
    typeof issue.html_url === 'string'
      ? parseGitHubItemUrl(issue.html_url)
      : null;
  if (
    !parsed ||
    parsed.kind !== 'issue' ||
    parsed.number !== issue.number ||
    parsed.fullName.toLowerCase() !== job.full_name.toLowerCase() ||
    typeof issue.title !== 'string'
  )
    throw new Error('GitHub returned an unexpected Issue');
  const now = Date.now();
  await db.batch([
    db
      .prepare(`
      INSERT OR IGNORE INTO github_task_links (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at)
      SELECT t.id, t.project_id, outbox.repository_id, 'issue', ?, ?, ?, ?, ?
      FROM tasks t JOIN github_issue_publications outbox ON outbox.task_id = t.id AND outbox.project_id = t.project_id
      WHERE t.id = ? AND t.project_id = ? AND outbox.repository_id = ? AND outbox.status IN ('sending', 'uncertain')
    `)
      .bind(
        issue.number,
        issue.html_url,
        issue.title.slice(0, 256),
        issue.state === 'closed' ? 'closed' : 'open',
        now,
        job.task_id,
        job.project_id,
        job.repository_id,
      ),
    db
      .prepare(
        'UPDATE tasks SET updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND project_id = ? AND changes() > 0',
      )
      .bind(now, job.task_id, job.project_id),
    db
      .prepare(
        'UPDATE projects SET updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND changes() > 0',
      )
      .bind(now, job.project_id),
    db
      .prepare(`UPDATE github_issue_publications SET status = 'done', issue_number = ?, error = NULL
      WHERE task_id = ? AND project_id = ? AND repository_id = ? AND status IN ('sending', 'uncertain')`)
      .bind(issue.number, job.task_id, job.project_id, job.repository_id),
  ]);
}

function appIssueMarker(config: GitHubAppConfig, issue: Issue) {
  const ownApp =
    String(issue.performed_via_github_app?.id ?? '') === config.appId;
  const ownBot =
    issue.user?.type === 'Bot' && issue.user.login === `${config.slug}[bot]`;
  return ownApp || ownBot
    ? markerPattern.exec(issue.body ?? '')?.[1]
    : undefined;
}

export async function reconcileOpenedGitHubIssue(
  repositoryId: string,
  fullName: string,
  projectIds: string[],
  issue: Issue,
) {
  const config = getGitHubAppConfig();
  const marker = config && appIssueMarker(config, issue);
  if (!marker) return;
  const db = database();
  const job = await db
    .prepare(`SELECT task_id, project_id, repository_id FROM github_issue_publications
    WHERE marker = ? AND repository_id = ? AND status IN ('sending','uncertain')`)
    .bind(marker, repositoryId)
    .first<Pick<Publication, 'task_id' | 'project_id' | 'repository_id'>>();
  if (job && projectIds.includes(job.project_id))
    await savePublishedIssue(db, { ...job, full_name: fullName }, issue);
}

function setNextAttempt(
  db: D1Database,
  job: Publication,
  status: 'pending' | 'uncertain',
  error: string,
) {
  return db
    .prepare(`UPDATE github_issue_publications SET status = ?, error = ?, next_attempt_at = ?
    WHERE task_id = ? AND status IN ('sending', 'uncertain')`)
    .bind(status, error, Date.now() + retryMs, job.task_id)
    .run();
}

async function sendPublication(
  db: D1Database,
  config: GitHubAppConfig,
  origin: string,
  job: Publication,
) {
  const claim = await db
    .prepare(`UPDATE github_issue_publications SET status = 'sending', next_attempt_at = ?, error = NULL
    WHERE task_id = ? AND status = 'pending' AND next_attempt_at <= ?
      AND EXISTS (SELECT 1 FROM github_issue_repositories config WHERE config.project_id = github_issue_publications.project_id AND config.repository_id = github_issue_publications.repository_id)
      AND EXISTS (SELECT 1 FROM github_project_repositories selected WHERE selected.project_id = github_issue_publications.project_id AND selected.repository_id = github_issue_publications.repository_id)
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = github_issue_publications.task_id AND t.project_id = github_issue_publications.project_id AND t.archived_at IS NULL AND t.status <> 'shipped')
      AND NOT EXISTS (SELECT 1 FROM github_task_links l WHERE l.task_id = github_issue_publications.task_id AND l.kind = 'issue')`)
    .bind(Date.now() + retryMs, job.task_id, Date.now())
    .run();
  if (Number(claim.meta.changes) !== 1) return;
  let token: string;
  try {
    token = await createInstallationToken(
      config,
      job.installation_id,
      job.repository_id,
    );
  } catch {
    await setNextAttempt(
      db,
      job,
      'pending',
      'GitHub installation token unavailable',
    );
    return;
  }
  const ref =
    job.task_number === null ? job.task_id : `KANBY-${job.task_number}`;
  const boardPath = job.slug
    ? `/${encodeURIComponent(job.slug)}/board`
    : '/app';
  const url = new URL(boardPath, origin);
  url.searchParams.set('task', ref);
  const title = `${job.task_number === null ? '' : `[${ref}] `}${job.title}`
    .replace(/\s+/g, ' ')
    .slice(0, 240);
  try {
    const response = await fetch(
      githubApiRequest(`/repos/${job.full_name}/issues`, token, {
        method: 'POST',
        signal: AbortSignal.timeout(12_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          body: `Kanby card: ${url.href}\n\n<!-- kanby-issue:${job.marker} -->`,
        }),
      }),
    );
    if ([400, 401, 403, 404, 410, 422, 429].includes(response.status)) {
      await setNextAttempt(
        db,
        job,
        'pending',
        `GitHub rejected Issue creation (${response.status})`,
      );
      return;
    }
    if (response.status !== 201)
      throw new Error('Uncertain GitHub Issue response');
    await savePublishedIssue(db, job, (await response.json()) as Issue);
  } catch {
    await setNextAttempt(
      db,
      job,
      'uncertain',
      'GitHub Issue creation requires reconciliation',
    );
  }
}

async function reconcilePublication(
  db: D1Database,
  config: GitHubAppConfig,
  job: Publication,
) {
  try {
    const token = await createInstallationToken(
      config,
      job.installation_id,
      job.repository_id,
    );
    const query = new URLSearchParams({
      state: 'all',
      creator: `${config.slug}[bot]`,
      per_page: '100',
      since: new Date(job.created_at - 1000).toISOString(),
    });
    const response = await fetch(
      githubApiRequest(`/repos/${job.full_name}/issues?${query}`, token, {
        signal: AbortSignal.timeout(12_000),
      }),
    );
    if (response.ok) {
      const issues = (await response.json()) as Issue[];
      const issue = issues.find(
        (item) => appIssueMarker(config, item) === job.marker,
      );
      if (issue) {
        await savePublishedIssue(db, job, issue);
        return;
      }
    }
  } catch {
    // A missing or unavailable lookup does not prove the POST failed.
  }
  await setNextAttempt(
    db,
    job,
    'uncertain',
    'GitHub Issue creation requires reconciliation',
  );
}

export async function runGitHubIssuePublications(
  projectId?: string,
  taskId?: string,
) {
  const config = getGitHubAppConfig();
  const auth = getAuthConfig();
  if (!config || !auth) return;
  const db = database();
  const jobs = await db
    .prepare(`
    SELECT outbox.*, gr.full_name, gr.installation_id, t.title, t.task_number, p.slug
    FROM github_issue_publications outbox JOIN tasks t ON t.id = outbox.task_id AND t.project_id = outbox.project_id
    JOIN projects p ON p.id = outbox.project_id
    JOIN github_repositories gr ON gr.id = outbox.repository_id AND gr.active = 1
    JOIN github_project_installations gpi ON gpi.project_id = outbox.project_id AND gpi.installation_id = gr.installation_id
    JOIN github_project_repositories selected ON selected.project_id = outbox.project_id AND selected.repository_id = outbox.repository_id
    WHERE (? IS NULL OR outbox.project_id = ?) AND (? IS NULL OR outbox.task_id = ?)
      AND outbox.next_attempt_at <= ? AND outbox.status IN ('pending', 'sending', 'uncertain')
      AND (outbox.status <> 'pending' OR (t.archived_at IS NULL AND t.status <> 'shipped'
        AND EXISTS (SELECT 1 FROM github_issue_repositories config WHERE config.project_id = outbox.project_id AND config.repository_id = outbox.repository_id)
        AND NOT EXISTS (SELECT 1 FROM github_task_links l WHERE l.task_id = outbox.task_id AND l.kind = 'issue')))
    ORDER BY outbox.next_attempt_at, outbox.task_id LIMIT 5
  `)
    .bind(
      projectId ?? null,
      projectId ?? null,
      taskId ?? null,
      taskId ?? null,
      Date.now(),
    )
    .all<Publication>();
  for (const job of jobs.results) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(job.full_name)) continue;
    if (job.status === 'pending')
      await sendPublication(db, config, auth.origin, job);
    else await reconcilePublication(db, config, job);
  }
}

export async function dispatchGitHubIssue(projectId: string, taskId: string) {
  const pending = runGitHubIssuePublications(projectId, taskId).catch(
    (error: unknown) =>
      console.error(
        'Kanby GitHub Issue publication failed',
        error instanceof Error ? error.name : 'error',
      ),
  );
  const runtime = (await import('cloudflare:workers')) as {
    waitUntil?: (promise: Promise<unknown>) => void;
  };
  try {
    if (runtime.waitUntil) {
      runtime.waitUntil(pending);
      return;
    }
  } catch {
    // A local or non-request caller has no execution context.
  }
  await pending;
}
