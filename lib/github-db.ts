import {
  linkedGitHubRoleColumns,
  linkedReleaseColumns,
  mapGitHubLinkRole,
  mapLinkRelease,
  type GitHubDeliveryRole,
} from '@/lib/github-link-role';
import { isFailingCiStatus } from '@/lib/github-ci';
import { pendingSubmissionSql } from '@/lib/task-submissions';
import { database, ensureSchema, type ColumnId } from '@/lib/db';
import type {
  GitHubInstallation,
  GitHubLinkedItem,
  GitHubRepository,
} from '@/lib/github';
import {
  getProjectGitHubAutomation,
  type GitHubAutomationSettings,
} from '@/lib/github-automation';

async function runBatches(db: D1Database, statements: D1PreparedStatement[]) {
  for (let index = 0; index < statements.length; index += 50) {
    await db.batch(statements.slice(index, index + 50));
  }
}

export type GitHubRepositoryRecord = {
  id: string;
  name: string;
  fullName: string;
  htmlUrl: string;
  defaultBranch: string;
  private: boolean;
  selected: boolean;
};

export type GitHubActivityRecord = {
  id: string;
  repositoryId: string;
  kind: string;
  action: string;
  itemNumber: number | null;
  taskId: string | null;
  title: string;
  summary: string;
  url: string | null;
  actorLogin: string;
  actorAvatarUrl: string | null;
  createdAt: number;
};

export type GitHubTaskLinkRecord = {
  taskId: string;
  repositoryId: string;
  repository: string;
  kind: 'issue' | 'pull_request';
  number: number;
  url: string;
  title: string;
  state: string;
  ciStatus: string | null;
  deliveryRole?: GitHubDeliveryRole;
  primaryIssue?: boolean;
  release?: { commit: string; releasedAt: number };
  releaseTracked?: boolean;
  updatedAt: number;
};

type GitHubTaskActivityInput = {
  deliveryId: string;
  action: string;
  actorLogin: string;
  actorAvatarUrl: string | null;
  summary: string;
};

export async function createGitHubConnectionState(
  projectId: string,
  userId: string,
  state: string,
) {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  await runBatches(db, [
    db
      .prepare('DELETE FROM github_connection_states WHERE expires_at < ?')
      .bind(now),
    db
      .prepare(
        'INSERT INTO github_connection_states (state, project_id, user_id, expires_at) VALUES (?, ?, ?, ?)',
      )
      .bind(state, projectId, userId, now + 10 * 60 * 1000),
  ]);
}

export async function consumeGitHubConnectionState(
  state: string,
  userId: string,
) {
  await ensureSchema();
  const db = database();
  const row = await db
    .prepare(
      'SELECT project_id, expires_at FROM github_connection_states WHERE state = ? AND user_id = ?',
    )
    .bind(state, userId)
    .first<{ project_id: string; expires_at: number }>();
  await db
    .prepare('DELETE FROM github_connection_states WHERE state = ?')
    .bind(state)
    .run();
  return row && Number(row.expires_at) >= Date.now() ? row.project_id : null;
}

export async function saveGitHubInstallation(
  projectId: string,
  userId: string,
  installation: GitHubInstallation,
  repositories: GitHubRepository[],
) {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  const installationId = String(installation.id);
  const previousConnection = await db
    .prepare(
      'SELECT installation_id FROM github_project_installations WHERE project_id = ?',
    )
    .bind(projectId)
    .first<{ installation_id: string }>();
  const existing = await db
    .prepare(
      'SELECT repository_id FROM github_project_repositories WHERE project_id = ?',
    )
    .bind(projectId)
    .all<{ repository_id: string }>();
  const keepSelection = new Set(
    existing.results.map((row) => row.repository_id),
  );
  const firstConnection =
    !previousConnection ||
    previousConnection.installation_id !== installationId;
  await runBatches(db, [
    db
      .prepare(
        'UPDATE github_repositories SET active = 0 WHERE installation_id = ?',
      )
      .bind(installationId),
    db
      .prepare(
        `INSERT INTO github_installations (id, account_id, account_login, account_type, repository_selection, html_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, account_login = excluded.account_login, account_type = excluded.account_type, repository_selection = excluded.repository_selection, html_url = excluded.html_url, updated_at = excluded.updated_at`,
      )
      .bind(
        installationId,
        String(installation.account.id),
        installation.account.login,
        installation.account.type,
        installation.repository_selection,
        installation.html_url ?? null,
        now,
        now,
      ),
    db
      .prepare(
        `INSERT INTO github_project_installations (project_id, installation_id, connected_by, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET installation_id = excluded.installation_id, connected_by = excluded.connected_by, created_at = excluded.created_at`,
      )
      .bind(projectId, installationId, userId, now),
    ...repositories.map((repository) =>
      db
        .prepare(
          `INSERT INTO github_repositories (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET installation_id = excluded.installation_id, name = excluded.name, full_name = excluded.full_name, html_url = excluded.html_url, default_branch = excluded.default_branch, private = excluded.private, active = 1, updated_at = excluded.updated_at`,
        )
        .bind(
          String(repository.id),
          installationId,
          repository.name,
          repository.full_name,
          repository.html_url,
          repository.default_branch,
          repository.private ? 1 : 0,
          now,
        ),
    ),
  ]);
  const accessible = new Set(
    repositories.map((repository) => String(repository.id)),
  );
  // Drop selections that the (possibly new) installation cannot see, including
  // every repository of a previous installation when the project switched.
  const cleanup = [
    db
      .prepare(
        `DELETE FROM github_project_repositories WHERE project_id = ? AND repository_id NOT IN (
      SELECT id FROM github_repositories WHERE installation_id = ? AND active = 1
    )`,
      )
      .bind(projectId, installationId),
  ];
  if (
    previousConnection &&
    previousConnection.installation_id !== installationId
  )
    // The old installation's repositories stay listed only while another
    // project still uses that installation.
    cleanup.push(
      db
        .prepare(
          `UPDATE github_repositories SET active = 0, updated_at = ?
           WHERE installation_id = ? AND NOT EXISTS (
             SELECT 1 FROM github_project_installations WHERE installation_id = ?
           )`,
        )
        .bind(
          now,
          previousConnection.installation_id,
          previousConnection.installation_id,
        ),
    );
  await db.batch(cleanup);
  const selected = firstConnection
    ? accessible
    : new Set([...keepSelection].filter((id) => accessible.has(id)));
  if (selected.size > 0) {
    await runBatches(
      db,
      [...selected].map((repositoryId) =>
        db
          .prepare(
            'INSERT OR IGNORE INTO github_project_repositories (project_id, repository_id, created_at) VALUES (?, ?, ?)',
          )
          .bind(projectId, repositoryId, now),
      ),
    );
  }
}

export async function projectGitHubInstallation(projectId: string) {
  await ensureSchema();
  return database()
    .prepare(
      `SELECT gpi.installation_id, gi.account_login, gi.account_type, gi.repository_selection, gi.html_url
     FROM github_project_installations gpi JOIN github_installations gi ON gi.id = gpi.installation_id
     WHERE gpi.project_id = ?`,
    )
    .bind(projectId)
    .first<{
      installation_id: string;
      account_login: string;
      account_type: string;
      repository_selection: string;
      html_url: string | null;
    }>();
}

export async function projectGitHubSettings(projectId: string) {
  await ensureSchema();
  const db = database();
  const installation = await projectGitHubInstallation(projectId);
  if (!installation) return null;
  const [
    repositories,
    events,
    automation,
    deliveryRepository,
    issueRouting,
    issuePublications,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT gr.id, gr.name, gr.full_name, gr.html_url, gr.default_branch, gr.private,
        CASE WHEN gpr.repository_id IS NULL THEN 0 ELSE 1 END AS selected
       FROM github_repositories gr
       LEFT JOIN github_project_repositories gpr ON gpr.repository_id = gr.id AND gpr.project_id = ?
       WHERE gr.installation_id = ? AND gr.active = 1 ORDER BY gr.full_name`,
      )
      .bind(projectId, installation.installation_id)
      .all<{
        id: string;
        name: string;
        full_name: string;
        html_url: string;
        default_branch: string;
        private: number;
        selected: number;
      }>(),
    listGitHubActivity(projectId, 10),
    getProjectGitHubAutomation(projectId),
    db
      .prepare(
        'SELECT repository_id FROM github_delivery_repositories WHERE project_id = ?',
      )
      .bind(projectId)
      .first<{ repository_id: string }>(),
    db
      .prepare(
        'SELECT project_id FROM github_agent_issue_routing WHERE project_id = ?',
      )
      .bind(projectId)
      .first<{ project_id: string }>(),
    db
      .prepare(`SELECT COUNT(*) FILTER (WHERE status IN ('pending', 'sending')) AS pending,
      COUNT(*) FILTER (WHERE status = 'uncertain') AS uncertain,
      COUNT(*) FILTER (WHERE status = 'blocked') AS blocked
      FROM github_issue_publications WHERE project_id = ? AND status <> 'done' AND (route_token_id IS NOT NULL OR approved_by IS NOT NULL OR status <> 'pending')`)
      .bind(projectId)
      .first<{ pending: number; uncertain: number; blocked: number }>(),
  ]);
  return {
    installationId: installation.installation_id,
    accountLogin: installation.account_login,
    accountType: installation.account_type,
    repositorySelection: installation.repository_selection,
    installationUrl: installation.html_url,
    repositories: repositories.results.map(
      (row): GitHubRepositoryRecord => ({
        id: row.id,
        name: row.name,
        fullName: row.full_name,
        htmlUrl: row.html_url,
        defaultBranch: row.default_branch,
        private: Boolean(row.private),
        selected: Boolean(row.selected),
      }),
    ),
    events,
    automation,
    deliveryRepositoryId:
      repositories.results.find(
        (row) => row.selected && row.id === deliveryRepository?.repository_id,
      )?.id ?? null,
    issueRoutingEnabled: Boolean(issueRouting),
    issuePublications,
  };
}

export async function setGitHubRuleRepository(
  projectId: string,
  repositoryId: string | null,
) {
  const db = database();
  const table = 'github_delivery_repositories';
  if (repositoryId === null) {
    await db
      .prepare(`DELETE FROM ${table} WHERE project_id = ?`)
      .bind(projectId)
      .run();
    return true;
  }
  const result = await db
    .prepare(`
    INSERT INTO ${table} (project_id, repository_id)
    SELECT gpr.project_id, gpr.repository_id FROM github_project_repositories gpr
    JOIN github_repositories gr ON gr.id = gpr.repository_id AND gr.active = 1
    JOIN github_project_installations gpi ON gpi.project_id = gpr.project_id AND gpi.installation_id = gr.installation_id
    WHERE gpr.project_id = ? AND gpr.repository_id = ?
    ON CONFLICT(project_id) DO UPDATE SET repository_id = excluded.repository_id
  `)
    .bind(projectId, repositoryId)
    .run();
  return Number(result.meta.changes) === 1;
}

export async function setAgentIssueRoutingEnabled(
  projectId: string,
  enabled: boolean,
) {
  const sql = enabled
    ? 'INSERT OR IGNORE INTO github_agent_issue_routing (project_id) VALUES (?)'
    : 'DELETE FROM github_agent_issue_routing WHERE project_id = ?';
  await database().prepare(sql).bind(projectId).run();
}

export async function setProjectGitHubRepositories(
  projectId: string,
  repositoryIds: string[],
) {
  await ensureSchema();
  const db = database();
  const installation = await projectGitHubInstallation(projectId);
  if (!installation) return false;
  const unique = [...new Set(repositoryIds)].slice(0, 500);
  const selection = JSON.stringify(unique);
  const guard = `EXISTS (
    SELECT 1 FROM github_project_installations WHERE project_id = ? AND installation_id = ?
  ) AND ? = (SELECT COUNT(*) FROM github_repositories WHERE installation_id = ?
    AND active = 1 AND id IN (SELECT value FROM json_each(?)))`;
  const scope = [
    projectId,
    installation.installation_id,
    unique.length,
    installation.installation_id,
    selection,
  ];
  const [validation] = await db.batch<{ allowed: number }>([
    db.prepare(`SELECT (${guard}) AS allowed`).bind(...scope),
    db
      .prepare(
        `DELETE FROM github_project_repositories WHERE project_id = ? AND ${guard}`,
      )
      .bind(projectId, ...scope),
    db
      .prepare(`INSERT INTO github_project_repositories (project_id, repository_id, created_at)
      SELECT ?, value, ? FROM json_each(?) WHERE ${guard}`)
      .bind(projectId, Date.now(), selection, ...scope),
    ...['github_delivery_repositories', 'github_issue_repositories'].map(
      (table) =>
        db
          .prepare(`DELETE FROM ${table} AS rule WHERE project_id = ?
        AND NOT EXISTS (SELECT 1 FROM github_project_repositories gpr
          WHERE gpr.project_id = rule.project_id AND gpr.repository_id = rule.repository_id)
        AND ${guard}`)
          .bind(projectId, ...scope),
    ),
  ]);
  return validation?.results[0]?.allowed === 1;
}

export async function selectedGitHubRepository(
  projectId: string,
  fullName: string,
) {
  await ensureSchema();
  return database()
    .prepare(
      `SELECT gr.id, gr.installation_id FROM github_repositories gr
     JOIN github_project_repositories gpr ON gpr.repository_id = gr.id AND gpr.project_id = ?
     JOIN github_project_installations gpi ON gpi.project_id = gpr.project_id AND gpi.installation_id = gr.installation_id
     WHERE gr.active = 1 AND lower(gr.full_name) = lower(?) LIMIT 1`,
    )
    .bind(projectId, fullName)
    .first<{ id: string; installation_id: string }>();
}

export async function saveGitHubTaskLink(
  projectId: string,
  taskId: string,
  repositoryId: string,
  item: GitHubLinkedItem,
  agentTokenId?: string,
  deliveryRole?: GitHubDeliveryRole,
) {
  await ensureSchema();
  const now = Date.now();
  const tokenId = agentTokenId ?? null;
  const db = database();
  const [result] = await db.batch([
    db
      .prepare(
        `INSERT INTO github_task_links (task_id, project_id, repository_id, kind, item_number, branch, url, title, state, ci_status, updated_at, head_sha, head_updated_at, issue_updated_at, delivery_role)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL)
       AND EXISTS (SELECT 1 FROM github_project_repositories WHERE project_id = ? AND repository_id = ?)
       AND (? IS NULL OR NOT EXISTS (
       SELECT 1 FROM task_agent_claims
       WHERE task_id = ? AND project_id = ? AND lease_expires_at > ? AND token_id != ?
     ))
     ON CONFLICT(task_id, repository_id, kind, item_number) DO UPDATE SET branch = excluded.branch, url = excluded.url,
       title = excluded.title, state = CASE
       WHEN github_task_links.state = 'merged' THEN 'merged'
       WHEN github_task_links.kind = 'issue' AND github_task_links.issue_updated_at IS NOT NULL
         AND (excluded.issue_updated_at IS NULL OR excluded.issue_updated_at < github_task_links.issue_updated_at)
         THEN github_task_links.state
       ELSE excluded.state END,
       issue_updated_at = COALESCE(MAX(github_task_links.issue_updated_at, excluded.issue_updated_at),
         excluded.issue_updated_at, github_task_links.issue_updated_at),
       updated_at = excluded.updated_at,
       ci_status = CASE WHEN excluded.head_sha IS NOT NULL AND github_task_links.head_sha IS NOT excluded.head_sha
         AND (github_task_links.head_updated_at IS NULL OR excluded.head_updated_at >= github_task_links.head_updated_at)
         THEN NULL ELSE github_task_links.ci_status END,
       head_sha = CASE WHEN excluded.head_sha IS NOT NULL AND (github_task_links.head_updated_at IS NULL OR
         excluded.head_updated_at >= github_task_links.head_updated_at) THEN excluded.head_sha ELSE github_task_links.head_sha END,
       head_updated_at = CASE WHEN excluded.head_sha IS NOT NULL AND (github_task_links.head_updated_at IS NULL OR
         excluded.head_updated_at >= github_task_links.head_updated_at) THEN excluded.head_updated_at ELSE github_task_links.head_updated_at END`,
      )
      .bind(
        taskId,
        projectId,
        repositoryId,
        item.kind,
        item.number,
        item.branch,
        item.url,
        item.title,
        item.state,
        now,
        item.headSha ?? null,
        item.headUpdatedAt ?? null,
        item.issueUpdatedAt ?? null,
        deliveryRole ?? 'required',
        taskId,
        projectId,
        projectId,
        repositoryId,
        tokenId,
        taskId,
        projectId,
        Date.now(),
        tokenId,
      ),
    ...touchGitHubLinkTask(db, projectId, taskId, now),
  ]);
  if (Number(result.meta.changes ?? 0) === 0) return null;
  const links = await listGitHubTaskLinks(projectId, taskId);
  return (
    links.find(
      (link) =>
        link.repositoryId === repositoryId &&
        link.kind === item.kind &&
        link.number === item.number,
    ) ?? null
  );
}

function touchGitHubLinkTask(
  db: D1Database,
  projectId: string,
  taskId: string,
  now: number,
) {
  return [
    db
      .prepare(
        'UPDATE tasks SET updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND project_id = ? AND changes() > 0',
      )
      .bind(now, taskId, projectId),
    db
      .prepare(
        'UPDATE projects SET updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND changes() > 0',
      )
      .bind(now, projectId),
  ];
}

export async function setGitHubPullRequestRole(
  projectId: string,
  taskId: string,
  url: string,
  deliveryRole: GitHubDeliveryRole,
  userId: string,
) {
  await ensureSchema();
  const now = Date.now();
  const db = database();
  const [result] = await db.batch([
    db
      .prepare(`UPDATE github_task_links SET delivery_role = ?
      WHERE task_id = ? AND project_id = ? AND kind = 'pull_request' AND url = ?
        AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL AND status <> 'shipped')
        AND EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)`)
      .bind(
        deliveryRole,
        taskId,
        projectId,
        url,
        taskId,
        projectId,
        projectId,
        userId,
      ),
    ...touchGitHubLinkTask(db, projectId, taskId, now),
  ]);
  return Number(result.meta.changes ?? 0) > 0;
}

export async function listGitHubTaskLinks(projectId: string, taskId: string) {
  await ensureSchema();
  const row = await database()
    .prepare(
      `SELECT gtl.task_id, gtl.repository_id, gr.full_name, gtl.kind, gtl.item_number, gtl.url, gtl.title, gtl.state, gtl.ci_status, gtl.updated_at, ${linkedGitHubRoleColumns}, ${linkedReleaseColumns}
     FROM github_task_links gtl JOIN github_repositories gr ON gr.id = gtl.repository_id
     WHERE gtl.project_id = ? AND gtl.task_id = ?
     ORDER BY (gtl.kind = 'pull_request') DESC, gtl.updated_at DESC, gtl.repository_id, gtl.item_number`,
    )
    .bind(projectId, taskId)
    .all<{
      task_id: string;
      repository_id: string;
      full_name: string;
      kind: 'issue' | 'pull_request';
      item_number: number;
      url: string;
      title: string;
      state: string;
      ci_status: string | null;
      delivery_role: GitHubDeliveryRole;
      primary_issue: number;
      updated_at: number;
      release_commit: string | null;
      released_at: number | null;
      release_tracked: number | null;
    }>();
  return row.results.map(
    (row): GitHubTaskLinkRecord => ({
      taskId: row.task_id,
      repositoryId: row.repository_id,
      repository: row.full_name,
      kind: row.kind,
      number: Number(row.item_number),
      url: row.url,
      title: row.title,
      state: row.state,
      ciStatus: row.ci_status,
      ...mapGitHubLinkRole(row),
      ...mapLinkRelease(row),
      updatedAt: Number(row.updated_at),
    }),
  );
}

export async function getGitHubTaskLink(projectId: string, taskId: string) {
  return (await listGitHubTaskLinks(projectId, taskId))[0] ?? null;
}

export async function deleteGitHubTaskLink(
  projectId: string,
  taskId: string,
  url?: string,
) {
  await ensureSchema();
  const target = url ?? (await getGitHubTaskLink(projectId, taskId))?.url;
  if (!target) return;
  const db = database();
  await db.batch([
    db
      .prepare(
        'DELETE FROM github_task_links WHERE project_id = ? AND task_id = ? AND url = ?',
      )
      .bind(projectId, taskId, target),
    ...touchGitHubLinkTask(db, projectId, taskId, Date.now()),
  ]);
}

export async function listGitHubActivity(projectId: string, limit = 8) {
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT ge.id, ge.repository_id, ge.kind, ge.action, ge.item_number,
              ge.title, ge.summary, ge.url, ge.actor_login, ge.actor_avatar_url,
              ge.created_at, COALESCE(gii.task_id, published.task_id) AS task_id
       FROM github_events ge
       LEFT JOIN github_issue_imports gii
         ON ge.kind = 'issues' AND gii.project_id = ge.project_id
        AND gii.repository_id = ge.repository_id
        AND gii.item_number = ge.item_number
       LEFT JOIN github_issue_publications published
         ON ge.kind = 'issues' AND published.project_id = ge.project_id
        AND published.repository_id = ge.repository_id AND published.issue_number = ge.item_number
       WHERE ge.project_id = ? ORDER BY ge.created_at DESC LIMIT ?`,
    )
    .bind(projectId, Math.min(Math.max(limit, 1), 30))
    .all<{
      id: string;
      repository_id: string;
      kind: string;
      action: string;
      item_number: number | null;
      task_id: string | null;
      title: string;
      summary: string;
      url: string | null;
      actor_login: string;
      actor_avatar_url: string | null;
      created_at: number;
    }>();
  return result.results.map(
    (row): GitHubActivityRecord => ({
      id: row.id,
      repositoryId: row.repository_id,
      kind: row.kind,
      action: row.action,
      itemNumber: row.item_number == null ? null : Number(row.item_number),
      taskId: row.task_id,
      title: row.title,
      summary: row.summary,
      url: row.url,
      actorLogin: row.actor_login,
      actorAvatarUrl: row.actor_avatar_url,
      createdAt: Number(row.created_at),
    }),
  );
}

export async function startGitHubDelivery(
  deliveryId: string,
  event: string,
  payload = '{}',
  source?: { installationId?: string; repositoryId?: string },
) {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO github_deliveries
       (id, event, received_at, processed_at, payload, status, attempt_count,
        last_error, next_retry_at, lease_expires_at, updated_at, installation_id,
        repository_id)
       VALUES (?, ?, ?, NULL, ?, 'processing', 1, NULL, NULL, ?, ?, ?, ?)`,
    )
    .bind(
      deliveryId,
      event,
      now,
      payload,
      now + 2 * 60 * 1000,
      now,
      source?.installationId ?? null,
      source?.repositoryId ?? null,
    )
    .run();
  return Number(result.meta.changes ?? 0) === 1;
}

export async function finishGitHubDelivery(deliveryId: string) {
  await database()
    .prepare(
      `UPDATE github_deliveries
       SET processed_at = ?, payload = NULL, status = 'complete', last_error = NULL,
           next_retry_at = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE id = ?`,
    )
    .bind(Date.now(), Date.now(), deliveryId)
    .run();
}

function boundedError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n\t]+/g, ' ').slice(0, 500);
}

export function githubRetryDelay(attempt: number) {
  return Math.min(6 * 60 * 60 * 1000, 30_000 * 2 ** Math.min(attempt - 1, 10));
}

/** After this many processing attempts a delivery is abandoned, not retried. */
export const MAX_GITHUB_DELIVERY_ATTEMPTS = 8;
/** GitHub-side redeliveries requested per delivery GUID before giving up. */
export const MAX_GITHUB_REDELIVERY_ATTEMPTS = 5;

export async function failGitHubDelivery(
  deliveryId: string,
  error: unknown = 'Webhook processing failed',
) {
  const db = database();
  const row = await db
    .prepare('SELECT attempt_count FROM github_deliveries WHERE id = ?')
    .bind(deliveryId)
    .first<{ attempt_count: number }>();
  const attempt = Math.max(1, Number(row?.attempt_count ?? 1));
  const now = Date.now();
  const abandoned = attempt >= MAX_GITHUB_DELIVERY_ATTEMPTS;
  await database()
    .prepare(
      `UPDATE github_deliveries
       SET status = ?, last_error = ?, next_retry_at = ?,
           lease_expires_at = NULL, updated_at = ?
       WHERE id = ? AND processed_at IS NULL`,
    )
    .bind(
      abandoned ? 'abandoned' : 'failed',
      boundedError(error),
      abandoned ? null : now + githubRetryDelay(attempt),
      now,
      deliveryId,
    )
    .run();
}

export type RetryableGitHubDelivery = {
  id: string;
  event: string;
  payload: string;
};

export async function claimDueGitHubDeliveries(limit = 10, projectId?: string) {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  const projectScope = projectId
    ? `AND EXISTS (
         SELECT 1 FROM github_project_installations gpi
         JOIN github_project_repositories gpr ON gpr.project_id = gpi.project_id
         WHERE gpi.project_id = ?
           AND gpi.installation_id = gd.installation_id
           AND gpr.repository_id = gd.repository_id
       )`
    : '';
  // A delivery whose last lease expired after the final attempt (the worker
  // died mid-processing) is abandoned instead of being claimed again.
  await db
    .prepare(
      `UPDATE github_deliveries AS gd
       SET status = 'abandoned', next_retry_at = NULL, lease_expires_at = NULL,
           last_error = COALESCE(last_error, 'Processing did not finish'), updated_at = ?
       WHERE processed_at IS NULL AND attempt_count >= ?
         AND (status = 'failed' OR (status = 'processing' AND lease_expires_at < ?))
         ${projectScope}`,
    )
    .bind(
      now,
      MAX_GITHUB_DELIVERY_ATTEMPTS,
      now,
      ...(projectId ? [projectId] : []),
    )
    .run();
  const candidates = await db
    .prepare(
      `SELECT id FROM github_deliveries gd
       WHERE processed_at IS NULL AND payload IS NOT NULL AND attempt_count < ?
         AND (status = 'failed' AND next_retry_at <= ?
              OR status = 'processing' AND lease_expires_at < ?)
         ${projectScope}
       ORDER BY COALESCE(next_retry_at, received_at), received_at LIMIT ?`,
    )
    .bind(
      MAX_GITHUB_DELIVERY_ATTEMPTS,
      now,
      now,
      ...(projectId ? [projectId] : []),
      Math.min(Math.max(limit, 1), 25),
    )
    .all<{ id: string }>();
  const claimed: RetryableGitHubDelivery[] = [];
  for (const candidate of candidates.results) {
    const result = await db
      .prepare(
        `UPDATE github_deliveries
         SET status = 'processing', attempt_count = attempt_count + 1,
             lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND processed_at IS NULL AND payload IS NOT NULL AND attempt_count < ?
           AND (status = 'failed' AND next_retry_at <= ?
                OR status = 'processing' AND lease_expires_at < ?)`,
      )
      .bind(
        now + 2 * 60 * 1000,
        now,
        candidate.id,
        MAX_GITHUB_DELIVERY_ATTEMPTS,
        now,
        now,
      )
      .run();
    if (Number(result.meta.changes ?? 0) !== 1) continue;
    const row = await db
      .prepare('SELECT id, event, payload FROM github_deliveries WHERE id = ?')
      .bind(candidate.id)
      .first<RetryableGitHubDelivery>();
    if (row) claimed.push(row);
  }
  return claimed;
}

export async function githubReliabilitySummary(projectId: string) {
  await ensureSchema();
  const db = database();
  const [backlog, failures, sync] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM github_deliveries gd
         WHERE gd.processed_at IS NULL AND gd.status != 'abandoned' AND EXISTS (
           SELECT 1 FROM github_project_installations gpi
           JOIN github_project_repositories gpr ON gpr.project_id = gpi.project_id
           JOIN github_repositories gr ON gr.id = gpr.repository_id
           WHERE gpi.project_id = ? AND gr.installation_id = gd.installation_id
             AND gr.id = gd.repository_id
         )`,
      )
      .bind(projectId)
      .first<{ count: number }>(),
    db
      .prepare(
        `SELECT id, event, status, attempt_count, last_error, next_retry_at, updated_at
         FROM github_deliveries gd WHERE status IN ('failed', 'abandoned') AND EXISTS (
           SELECT 1 FROM github_project_installations gpi
           JOIN github_project_repositories gpr ON gpr.project_id = gpi.project_id
           WHERE gpi.project_id = ? AND gpi.installation_id = gd.installation_id
             AND gpr.repository_id = gd.repository_id
         )
         ORDER BY updated_at DESC LIMIT 8`,
      )
      .bind(projectId)
      .all<{
        id: string;
        event: string;
        status: string;
        attempt_count: number;
        last_error: string | null;
        next_retry_at: number | null;
        updated_at: number | null;
      }>(),
    db
      .prepare(
        `SELECT status, item_count, error, started_at, finished_at
         FROM github_sync_runs WHERE project_id = ?
         ORDER BY started_at DESC LIMIT 1`,
      )
      .bind(projectId)
      .first<{
        status: string;
        item_count: number;
        error: string | null;
        started_at: number;
        finished_at: number | null;
      }>(),
  ]);
  return {
    backlog: Number(backlog?.count ?? 0),
    failures: failures.results.map((row) => ({
      id: row.id,
      event: row.event,
      abandoned: row.status === 'abandoned',
      attempts: Number(row.attempt_count),
      error: row.last_error,
      nextRetryAt: row.next_retry_at == null ? null : Number(row.next_retry_at),
      updatedAt: Number(row.updated_at ?? 0),
    })),
    lastSync: sync
      ? {
          status: sync.status,
          itemCount: Number(sync.item_count),
          error: sync.error,
          startedAt: Number(sync.started_at),
          finishedAt:
            sync.finished_at == null ? null : Number(sync.finished_at),
        }
      : null,
  };
}

export async function startGitHubSyncRun(projectId: string, kind: string) {
  await ensureSchema();
  const id = crypto.randomUUID();
  await database()
    .prepare(
      `INSERT INTO github_sync_runs
       (id, project_id, kind, status, item_count, error, started_at, finished_at)
       VALUES (?, ?, ?, 'running', 0, NULL, ?, NULL)`,
    )
    .bind(id, projectId, kind, Date.now())
    .run();
  return id;
}

export async function finishGitHubSyncRun(
  id: string,
  itemCount: number,
  error?: unknown,
) {
  await database()
    .prepare(
      `UPDATE github_sync_runs SET status = ?, item_count = ?, error = ?, finished_at = ?
       WHERE id = ?`,
    )
    .bind(
      error ? 'failed' : 'complete',
      itemCount,
      error ? boundedError(error) : null,
      Date.now(),
      id,
    )
    .run();
}

/**
 * Reserves one GitHub-side redelivery of a failed delivery. Redeliveries of
 * the same GUID share one row (GitHub gives each attempt a new delivery id),
 * are spaced 15 minutes apart and stop after MAX_GITHUB_REDELIVERY_ATTEMPTS.
 */
export async function reserveGitHubRedelivery(
  deliveryId: number,
  guid: string,
) {
  await ensureSchema();
  const now = Date.now();
  const result = await database()
    .prepare(`INSERT INTO github_redelivery_attempts (delivery_id, guid, attempted_at, attempt_count)
      SELECT ?, ?, ?, 1 WHERE NOT EXISTS (
        SELECT 1 FROM github_deliveries WHERE id = ?
      )
      ON CONFLICT(guid) DO UPDATE SET attempted_at = excluded.attempted_at,
        attempt_count = github_redelivery_attempts.attempt_count + 1
      WHERE github_redelivery_attempts.attempt_count < ?
        AND github_redelivery_attempts.attempted_at < ?`)
    .bind(
      String(deliveryId),
      guid,
      now,
      guid,
      MAX_GITHUB_REDELIVERY_ATTEMPTS,
      now - 15 * 60 * 1000,
    )
    .run();
  return Number(result.meta.changes ?? 0) === 1;
}

export async function selectedGitHubRepositoriesForProject(projectId: string) {
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT gr.id, gr.full_name, gr.default_branch, gpi.installation_id
       FROM github_project_repositories gpr
       JOIN github_project_installations gpi ON gpi.project_id = gpr.project_id
       JOIN github_repositories gr ON gr.id = gpr.repository_id AND gr.active = 1
         AND gr.installation_id = gpi.installation_id
       WHERE gpr.project_id = ? ORDER BY gr.full_name LIMIT 20`,
    )
    .bind(projectId)
    .all<{
      id: string;
      full_name: string;
      default_branch: string;
      installation_id: string;
    }>();
  return result.results;
}

export async function projectsForGitHubRepository(
  installationId: string,
  repositoryId: string,
) {
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT gpr.project_id FROM github_project_repositories gpr
     JOIN github_project_installations gpi ON gpi.project_id = gpr.project_id
     JOIN github_repositories gr ON gr.id = gpr.repository_id AND gr.installation_id = gpi.installation_id AND gr.active = 1
     WHERE gpi.installation_id = ? AND gpr.repository_id = ?`,
    )
    .bind(installationId, repositoryId)
    .all<{ project_id: string }>();
  return result.results.map((row) => row.project_id);
}

export async function recordGitHubEvent(input: {
  id: string;
  projectId: string;
  repositoryId: string;
  kind: string;
  action: string;
  itemNumber?: number | null;
  title: string;
  summary: string;
  url: string | null;
  actorLogin: string;
  actorAvatarUrl: string | null;
  createdAt: number;
}) {
  await ensureSchema();
  await database()
    .prepare(
      `INSERT OR IGNORE INTO github_events (id, project_id, repository_id, kind, action, item_number, title, summary, url, actor_login, actor_avatar_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.id,
      input.projectId,
      input.repositoryId,
      input.kind,
      input.action,
      input.itemNumber ?? null,
      input.title,
      input.summary,
      input.url,
      input.actorLogin,
      input.actorAvatarUrl,
      input.createdAt,
    )
    .run();
}

export async function updateLinkedTasksFromGitHub(input: {
  projectIds?: string[];
  repositoryId: string;
  kind: 'issue' | 'pull_request';
  number: number;
  title: string;
  state: string;
  url: string;
  branch?: string | null;
  targetStatus?: ColumnId;
  automationTrigger?: 'pull_request_opened' | 'completed';
  headSha?: string;
  headUpdatedAt?: number;
  issueUpdatedAt?: number;
  activity?: GitHubTaskActivityInput;
}) {
  await ensureSchema();
  const db = database();
  const now = Date.now();
  const links = await db
    .prepare(
      `WITH linked_tasks AS (
         SELECT task_id, project_id FROM github_task_links
         WHERE repository_id = ? AND kind = ? AND item_number = ?
         UNION
         SELECT task_id, project_id FROM github_issue_imports
         WHERE ? = 'issue' AND repository_id = ? AND item_number = ?
       )
       SELECT linked_tasks.task_id, linked_tasks.project_id, t.updated_at,
         EXISTS (SELECT 1 FROM github_issue_publications publication WHERE publication.project_id = linked_tasks.project_id
           AND publication.task_id = linked_tasks.task_id AND publication.repository_id = ?
           AND publication.issue_number = ? AND publication.status = 'done') AS published_issue
       FROM linked_tasks JOIN tasks t
         ON t.id = linked_tasks.task_id AND t.project_id = linked_tasks.project_id`,
    )
    .bind(
      input.repositoryId,
      input.kind,
      input.number,
      input.kind,
      input.repositoryId,
      input.number,
      input.repositoryId,
      input.number,
    )
    .all<{
      task_id: string;
      project_id: string;
      updated_at: number;
      published_issue: number;
    }>();
  const scopedLinks = links.results.filter(
    (link) => !input.projectIds || input.projectIds.includes(link.project_id),
  );
  const automation = new Map<string, GitHubAutomationSettings>();
  if (input.automationTrigger) {
    await Promise.all(
      [...new Set(scopedLinks.map((link) => link.project_id))].map(
        async (projectId) =>
          automation.set(
            projectId,
            await getProjectGitHubAutomation(projectId),
          ),
      ),
    );
  }
  const { prepareTaskActivityStatement } = await import('@/lib/task-activity');
  const statements = scopedLinks.flatMap((link) => {
    const taskUpdatedAt = Math.max(now, Number(link.updated_at) + 1);
    const settings = automation.get(link.project_id);
    const configuredStatus =
      input.automationTrigger === 'pull_request_opened'
        ? settings?.pullRequestOpenStatus
        : input.automationTrigger === 'completed'
          ? settings?.completionStatus
          : undefined;
    const preferredStatus = input.targetStatus ?? configuredStatus ?? null;
    const targetStatus =
      (input.kind === 'issue' &&
        link.published_issue &&
        input.automationTrigger === 'completed') ||
      (preferredStatus !== 'ideas' && preferredStatus !== 'building')
        ? null
        : preferredStatus;
    const updates: D1PreparedStatement[] = [
      db
        .prepare(
          `UPDATE github_task_links
           SET title = ?, state = ?, url = ?, branch = COALESCE(?, branch), updated_at = ?,
             ci_status = CASE WHEN ? IS NOT NULL AND head_sha IS NOT ?
               AND (head_updated_at IS NULL OR ? >= head_updated_at) THEN NULL ELSE ci_status END,
             head_sha = CASE
               WHEN ? IS NULL THEN head_sha
               WHEN head_updated_at IS NULL OR ? > head_updated_at THEN ?
               WHEN ? = head_updated_at AND head_sha IS NOT ? THEN NULL
               ELSE head_sha END,
             head_updated_at = CASE WHEN ? IS NOT NULL AND (head_updated_at IS NULL OR ? > head_updated_at) THEN ? ELSE head_updated_at END,
             issue_updated_at = COALESCE(?, issue_updated_at)
           WHERE task_id = ? AND repository_id = ? AND kind = ? AND item_number = ?
             AND (state <> 'merged' OR ? = 'merged')
             -- head_updated_at holds the newest GitHub updated_at seen for the
             -- PR, so a delayed or replayed older event cannot roll back state.
             AND (kind <> 'pull_request' OR ? IS NULL OR head_updated_at IS NULL OR ? >= head_updated_at)
             AND (kind <> 'issue' OR issue_updated_at IS NULL OR ? > issue_updated_at
               OR (? = issue_updated_at AND (? <> 'closed' OR state = 'closed')))`,
        )
        .bind(
          input.title,
          input.state,
          input.url,
          input.branch ?? null,
          now,
          input.headSha ?? null,
          input.headSha ?? null,
          input.headUpdatedAt ?? null,
          input.headSha ?? null,
          input.headUpdatedAt ?? null,
          input.headSha ?? null,
          input.headUpdatedAt ?? null,
          input.headSha ?? null,
          input.headSha ?? null,
          input.headUpdatedAt ?? null,
          input.headUpdatedAt ?? null,
          input.issueUpdatedAt ?? null,
          link.task_id,
          input.repositoryId,
          input.kind,
          input.number,
          input.state,
          input.headUpdatedAt ?? null,
          input.headUpdatedAt ?? null,
          input.issueUpdatedAt ?? null,
          input.issueUpdatedAt ?? null,
          input.state,
        ),
      db
        .prepare(
          `UPDATE tasks SET status = CASE WHEN status = 'shipped' OR ${pendingSubmissionSql} OR (
              ? = 'pull_request' AND NOT EXISTS (
                SELECT 1 FROM github_task_links l WHERE l.task_id = tasks.id AND l.project_id = tasks.project_id
                  AND l.kind = 'pull_request' AND l.repository_id = ? AND l.item_number = ? AND l.delivery_role = 'required'
              )) THEN status ELSE COALESCE(?, status) END,
            updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND project_id = ? AND archived_at IS NULL
            -- Only an event that actually updated the link may move the card.
            AND changes() > 0`,
        )
        .bind(
          input.kind,
          input.repositoryId,
          input.number,
          targetStatus,
          taskUpdatedAt,
          link.task_id,
          link.project_id,
        ),
      db
        .prepare('UPDATE projects SET updated_at = ? WHERE id = ?')
        .bind(taskUpdatedAt, link.project_id),
    ];
    if (input.activity) {
      updates.push(
        prepareTaskActivityStatement(
          db,
          {
            projectId: link.project_id,
            taskId: link.task_id,
            source: 'github',
            kind: `github.${input.kind}.${input.activity.action}`,
            actorId: input.activity.actorLogin,
            actorName: input.activity.actorLogin,
            actorLogin: input.activity.actorLogin,
            actorAvatarUrl: input.activity.actorAvatarUrl,
            summary: `${input.activity.actorLogin} 更新了 GitHub 工作项`,
            body: input.activity.summary,
            metadata: {
              title: input.title,
              state: input.state,
              url: input.url,
              branch: input.branch ?? null,
            },
            dedupeKey: `github:${input.activity.deliveryId}:${link.task_id}:${input.kind}`,
            createdAt: taskUpdatedAt,
          },
          { onlyIfTaskUpdatedAt: taskUpdatedAt },
        ),
      );
    }
    return updates;
  });
  if (statements.length > 0) await runBatches(db, statements);
}

type LinkedWorkflowRun = {
  repositoryId: string;
  projectIds: string[];
  branch: string;
  headSha: string;
  pullRequestNumbers: number[] | null;
  status: string;
  completed: boolean;
  runId: number;
  attempt: number;
  occurredAt: number;
  url: string | null;
  actorLogin: string;
  actorAvatarUrl: string | null;
  summary: string;
};

export async function updateLinkedTaskCi(run: LinkedWorkflowRun) {
  await ensureSchema();
  const db = database();
  // Keep this predicate on both the read and the write. A PR can close or
  // change head between the lookup and the status update.
  const match = `gtl.repository_id = ? AND gtl.branch = ? AND gtl.head_sha = ?
    AND gtl.kind = 'pull_request' AND gtl.state = 'open'
    AND gtl.project_id IN (SELECT value FROM json_each(?))
    AND (? = 0 OR gtl.item_number IN (SELECT value FROM json_each(?)))
    AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = gtl.task_id
      AND t.project_id = gtl.project_id AND t.archived_at IS NULL)
    AND EXISTS (SELECT 1 FROM github_project_repositories gpr WHERE gpr.project_id = gtl.project_id
      AND gpr.repository_id = gtl.repository_id)
    AND COALESCE((SELECT show_ci_failures FROM github_automation_settings gas
      WHERE gas.project_id = gtl.project_id), 1) = 1`;
  const bindings = [
    run.repositoryId,
    run.branch,
    run.headSha,
    JSON.stringify(run.projectIds),
    Number(run.pullRequestNumbers !== null),
    JSON.stringify(run.pullRequestNumbers),
  ];
  const { status } = run;
  const activity = run.completed && isFailingCiStatus(status);
  if (!activity) {
    await db
      .prepare(
        `UPDATE github_task_links AS gtl SET ci_status = ? WHERE ${match}`,
      )
      .bind(status, ...bindings)
      .run();
    return;
  }

  const links = await db
    .prepare(
      `SELECT DISTINCT gtl.task_id, gtl.project_id FROM github_task_links gtl WHERE ${match}`,
    )
    .bind(...bindings)
    .all<{ task_id: string; project_id: string }>();
  const { prepareTaskActivityStatement } = await import('@/lib/task-activity');
  const statements = links.results.flatMap((link) => [
    db
      .prepare(`UPDATE github_task_links AS gtl SET ci_status = ?
        WHERE gtl.task_id = ? AND gtl.project_id = ? AND ${match}`)
      .bind(status, link.task_id, link.project_id, ...bindings),
    prepareTaskActivityStatement(
      db,
      {
        projectId: link.project_id,
        taskId: link.task_id,
        source: 'github',
        kind: `github.ci.${status}`,
        actorId: run.actorLogin,
        actorName: run.actorLogin,
        actorLogin: run.actorLogin,
        actorAvatarUrl: run.actorAvatarUrl,
        summary: `${run.actorLogin} 更新了 CI`,
        body: run.summary,
        metadata: {
          status,
          branch: run.branch,
          url: run.url,
          headSha: run.headSha,
          runId: run.runId,
          attempt: run.attempt,
        },
        dedupeKey: `github-ci:${run.repositoryId}:${run.runId}:${run.attempt}:${link.task_id}`,
        createdAt: run.occurredAt,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  ]);
  if (statements.length > 0) await runBatches(db, statements);
}
