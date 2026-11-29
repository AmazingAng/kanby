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
  approved_by: string | null;
  approved_title: string | null;
  approved_card_url: string | null;
};

export type GitHubIssueDraft = { title: string; cardUrl: string };

export function githubIssueDraft(
  task: {
    task_id: string;
    task_number: number | null;
    title: string;
    slug: string | null;
  },
  origin: string,
): GitHubIssueDraft {
  const ref =
    task.task_number === null ? task.task_id : `KANBY-${task.task_number}`;
  const path = task.slug ? `/${encodeURIComponent(task.slug)}/board` : '/app';
  const url = new URL(path, origin);
  url.searchParams.set('task', ref);
  const title = `${task.task_number === null ? '' : `[${ref}] `}${task.title}`
    .replace(/\s+/g, ' ')
    .slice(0, 240);
  return { title, cardUrl: url.href };
}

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

const selectedRepositoryJoins = `
  FROM github_project_repositories selected
  JOIN github_repositories gr ON gr.id = selected.repository_id AND gr.active = 1
  JOIN github_project_installations gpi ON gpi.project_id = selected.project_id AND gpi.installation_id = gr.installation_id
`;

async function publicationForTask(
  db: D1Database,
  projectId: string,
  taskId: string,
) {
  return db
    .prepare(`SELECT gr.full_name AS repository, outbox.status, outbox.issue_number AS issueNumber, link.url
    FROM github_issue_publications outbox JOIN github_repositories gr ON gr.id = outbox.repository_id
    LEFT JOIN github_task_links link ON link.project_id = outbox.project_id AND link.task_id = outbox.task_id
      AND link.repository_id = outbox.repository_id AND link.kind = 'issue' AND link.item_number = outbox.issue_number
    WHERE outbox.project_id = ? AND outbox.task_id = ?
      AND (outbox.route_token_id IS NOT NULL OR outbox.approved_by IS NOT NULL OR outbox.status <> 'pending')`)
    .bind(projectId, taskId)
    .first<{
      repository: string;
      status: string;
      issueNumber: number | null;
      url: string | null;
    }>();
}

export async function agentGitHubIssueRouting(
  projectId: string,
  taskId: string,
) {
  const db = database();
  const [repositories, publication] = await Promise.all([
    db
      .prepare(`SELECT gr.full_name AS repository, gr.default_branch AS defaultBranch, gr.private AS private
      ${selectedRepositoryJoins} JOIN github_agent_issue_routing routing ON routing.project_id = selected.project_id
      WHERE selected.project_id = ? ORDER BY gr.full_name LIMIT 500`)
      .bind(projectId)
      .all<{ repository: string; defaultBranch: string; private: number }>(),
    publicationForTask(db, projectId, taskId),
  ]);
  return {
    enabled: repositories.results.length > 0,
    repositories: repositories.results.map((repo) => ({
      ...repo,
      private: Boolean(repo.private),
    })),
    publication,
  };
}

export async function routeGitHubIssue(input: {
  projectId: string;
  taskId: string;
  tokenId: string;
  repository: string;
}) {
  const { projectId, taskId, tokenId, repository } = input;
  const db = database();
  const now = Date.now();
  const allowed = await db
    .prepare(`SELECT gr.id,gr.private ${selectedRepositoryJoins}
    JOIN github_agent_issue_routing routing ON routing.project_id = selected.project_id
    WHERE selected.project_id = ? AND lower(gr.full_name) = lower(?)`)
    .bind(projectId, repository)
    .first<{ id: string; private: number }>();
  if (!allowed) return { kind: 'repository_not_allowed' } as const;
  if (allowed.private !== 1)
    return { kind: 'public_repository_requires_human' } as const;
  const eligible = await db
    .prepare(`SELECT 1 AS allowed FROM tasks t
    JOIN task_agent_claims claim ON claim.task_id = t.id AND claim.project_id = t.project_id
    WHERE t.id = ? AND t.project_id = ? AND t.archived_at IS NULL AND t.status <> 'shipped'
      AND (t.turn_reason IS NULL OR t.turn_reason = 'developing') AND claim.token_id = ? AND claim.lease_expires_at > ?`)
    .bind(taskId, projectId, tokenId, now)
    .first();
  if (!eligible) return { kind: 'not_claimed_for_development' } as const;
  const write = await db
    .prepare(`
    INSERT INTO github_issue_publications (task_id, project_id, repository_id, marker, created_at, next_attempt_at, route_token_id)
    SELECT t.id, t.project_id, gr.id, ?, ?, ?, claim.token_id
    FROM tasks t
    JOIN github_agent_issue_routing routing ON routing.project_id = t.project_id
    JOIN github_project_repositories selected ON selected.project_id = t.project_id AND selected.repository_id = ?
    JOIN github_repositories gr ON gr.id = selected.repository_id AND gr.active = 1 AND gr.private = 1
    JOIN github_project_installations gpi ON gpi.project_id = t.project_id AND gpi.installation_id = gr.installation_id
    JOIN task_agent_claims claim ON claim.task_id = t.id AND claim.project_id = t.project_id
    JOIN agent_tokens agent ON agent.id = claim.token_id AND agent.revoked_at IS NULL
    WHERE t.id = ? AND t.project_id = ? AND t.archived_at IS NULL AND t.status <> 'shipped'
      AND (t.turn_reason IS NULL OR t.turn_reason = 'developing') AND claim.token_id = ? AND claim.lease_expires_at > ?
      AND NOT EXISTS (SELECT 1 FROM github_task_links link WHERE link.task_id = t.id AND link.project_id = t.project_id AND link.kind = 'issue')
    ON CONFLICT(task_id) DO UPDATE SET repository_id = excluded.repository_id, route_token_id = excluded.route_token_id,
      status = 'pending', next_attempt_at = excluded.next_attempt_at, error = NULL
    WHERE github_issue_publications.approved_by IS NULL AND (
      (github_issue_publications.status = 'pending' AND github_issue_publications.route_token_id IS NULL)
      OR (github_issue_publications.status = 'blocked' AND github_issue_publications.repository_id = excluded.repository_id))
  `)
    .bind(
      crypto.randomUUID(),
      now,
      now,
      allowed.id,
      taskId,
      projectId,
      tokenId,
      Date.now(),
    )
    .run();
  const linked = await db
    .prepare(`SELECT gr.full_name AS repository, l.item_number AS issueNumber, l.url FROM github_task_links l
    JOIN github_repositories gr ON gr.id = l.repository_id WHERE l.task_id = ? AND l.project_id = ? AND l.kind = 'issue'
    ORDER BY l.updated_at DESC LIMIT 1`)
    .bind(taskId, projectId)
    .first<{ repository: string; issueNumber: number; url: string }>();
  if (linked)
    return { kind: 'ok', data: { ...linked, status: 'linked' } } as const;
  if (Number(write.meta.changes) === 1)
    await dispatchGitHubIssue(projectId, taskId);
  const publication = await publicationForTask(db, projectId, taskId);
  if (!publication) return { kind: 'not_claimed_for_development' } as const;
  if (publication.repository.toLowerCase() !== repository.toLowerCase())
    return { kind: 'repository_locked' } as const;
  return { kind: 'ok', data: publication } as const;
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
  status: 'pending' | 'uncertain' | 'blocked',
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
  const draft = githubIssueDraft(job, origin);
  const matchingApproval =
    job.approved_title === draft.title &&
    job.approved_card_url === draft.cardUrl;
  const claim = await db
    .prepare(`UPDATE github_issue_publications SET status = CASE WHEN EXISTS (
      SELECT 1 FROM github_repositories gr WHERE gr.id=github_issue_publications.repository_id AND gr.active=1
      AND ((gr.private=1 AND github_issue_publications.approved_by IS NULL)
        OR (? = 1 AND github_issue_publications.approved_by IS NOT NULL)))
      THEN 'sending' ELSE 'blocked' END, next_attempt_at = ?, error = NULL
    WHERE task_id = ? AND status = 'pending' AND next_attempt_at <= ? AND repository_id = ?
      AND (route_token_id IS NOT NULL OR approved_by IS NOT NULL)
      AND EXISTS (SELECT 1 FROM github_agent_issue_routing config WHERE config.project_id = github_issue_publications.project_id)
      AND EXISTS (SELECT 1 FROM github_project_repositories selected WHERE selected.project_id = github_issue_publications.project_id AND selected.repository_id = github_issue_publications.repository_id)
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = github_issue_publications.task_id AND t.project_id = github_issue_publications.project_id AND t.archived_at IS NULL AND t.status <> 'shipped')
      AND NOT EXISTS (SELECT 1 FROM github_task_links l WHERE l.task_id = github_issue_publications.task_id AND l.kind = 'issue')
    RETURNING status`)
    .bind(
      Number(matchingApproval),
      Date.now() + retryMs,
      job.task_id,
      Date.now(),
      job.repository_id,
    )
    .first<{ status: string }>();
  if (claim?.status !== 'sending') return;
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
  let repositoryIsPrivate = false;
  try {
    const metadata = await fetch(
      githubApiRequest(`/repos/${job.full_name}`, token, {
        signal: AbortSignal.timeout(12_000),
      }),
    );
    if (!metadata.ok) throw new Error('GitHub repository metadata unavailable');
    const repo = (await metadata.json()) as {
      id?: number;
      full_name?: string;
      private?: boolean;
      visibility?: string;
    };
    if (
      String(repo.id) !== job.repository_id ||
      repo.full_name?.toLowerCase() !== job.full_name.toLowerCase() ||
      typeof repo.private !== 'boolean' ||
      !['private', 'internal', 'public'].includes(repo.visibility ?? '')
    ) {
      throw new Error('GitHub repository metadata did not match');
    }
    repositoryIsPrivate = repo.private && repo.visibility === 'private';
  } catch {
    await setNextAttempt(
      db,
      job,
      'pending',
      'GitHub repository visibility could not be verified',
    );
    return;
  }
  const permitted = await db
    .prepare(`SELECT 1 AS allowed FROM github_issue_publications o
    JOIN github_repositories gr ON gr.id=o.repository_id AND gr.active=1
    JOIN github_project_repositories selected ON selected.project_id=o.project_id AND selected.repository_id=o.repository_id
    JOIN github_agent_issue_routing routing ON routing.project_id=o.project_id
    JOIN tasks t ON t.id=o.task_id AND t.project_id=o.project_id
    JOIN projects p ON p.id=o.project_id
    WHERE o.task_id=? AND o.repository_id=? AND o.status='sending'
      AND t.archived_at IS NULL AND t.status <> 'shipped'
      AND t.title=? AND t.task_number IS ? AND p.slug IS ?
      AND ((?=1 AND gr.private=1 AND o.approved_by IS NULL AND o.route_token_id IS NOT NULL) OR (
        o.approved_title=? AND o.approved_card_url=? AND EXISTS (
          SELECT 1 FROM project_members m WHERE m.project_id=o.project_id AND m.user_id=o.approved_by AND m.role='owner'
        )))`)
    .bind(
      job.task_id,
      job.repository_id,
      job.title,
      job.task_number,
      job.slug,
      Number(repositoryIsPrivate),
      draft.title,
      draft.cardUrl,
    )
    .first();
  if (!permitted) {
    await setNextAttempt(
      db,
      job,
      'blocked',
      'Public Issue publication requires current human approval',
    );
    return;
  }
  try {
    const response = await fetch(
      githubApiRequest(`/repos/${job.full_name}/issues`, token, {
        method: 'POST',
        signal: AbortSignal.timeout(12_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: draft.title,
          body: `Kanby card: ${draft.cardUrl}\n\n<!-- kanby-issue:${job.marker} -->`,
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
        AND (outbox.route_token_id IS NOT NULL OR outbox.approved_by IS NOT NULL)
        AND EXISTS (SELECT 1 FROM github_agent_issue_routing config WHERE config.project_id = outbox.project_id)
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
