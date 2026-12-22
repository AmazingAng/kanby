import { githubDeliveryRoles } from '@/packages/cli/bin/task-protocol.js';

export type GitHubDeliveryRole = (typeof githubDeliveryRoles)[number];

export function isGitHubDeliveryRole(
  value: unknown,
): value is GitHubDeliveryRole {
  return githubDeliveryRoles.some((role) => role === value);
}

export const linkedGitHubRoleColumns = `gtl.delivery_role, EXISTS (
  SELECT 1 FROM github_issue_publications p
  WHERE gtl.kind = 'issue' AND p.task_id = gtl.task_id AND p.project_id = gtl.project_id
    AND p.repository_id = gtl.repository_id AND p.issue_number = gtl.item_number AND p.status = 'done'
) AS primary_issue`;

export function mapGitHubLinkRole(row: {
  kind: 'issue' | 'pull_request';
  delivery_role: GitHubDeliveryRole;
  primary_issue: number;
}) {
  return row.kind === 'pull_request'
    ? { deliveryRole: row.delivery_role }
    : row.primary_issue
      ? { primaryIssue: true }
      : {};
}

/** Production release state of a linked PR (`gtl` is github_task_links). */
export const linkedReleaseColumns = `(SELECT pr.commit_sha FROM github_released_items ri JOIN project_releases pr ON pr.id = ri.release_id
  WHERE gtl.kind = 'pull_request' AND ri.project_id = gtl.project_id AND ri.repository_id = gtl.repository_id
    AND ri.item_number = gtl.item_number AND ri.environment = 'production') AS release_commit,
(SELECT pr.released_at FROM github_released_items ri JOIN project_releases pr ON pr.id = ri.release_id
  WHERE gtl.kind = 'pull_request' AND ri.project_id = gtl.project_id AND ri.repository_id = gtl.repository_id
    AND ri.item_number = gtl.item_number AND ri.environment = 'production') AS released_at,
(gtl.kind = 'pull_request' AND EXISTS (SELECT 1 FROM project_releases tracked WHERE tracked.project_id = gtl.project_id
  AND tracked.repository_id = gtl.repository_id AND tracked.environment = 'production')) AS release_tracked`;

export function mapLinkRelease(row: {
  kind: 'issue' | 'pull_request';
  release_commit?: string | null;
  released_at?: number | null;
  release_tracked?: number | null;
}): {
  release?: { commit: string; releasedAt: number };
  releaseTracked?: true;
} {
  if (row.kind !== 'pull_request') return {};
  return {
    ...(row.release_tracked ? { releaseTracked: true as const } : {}),
    ...(row.release_commit && row.released_at
      ? {
          release: {
            commit: row.release_commit,
            releasedAt: Number(row.released_at),
          },
        }
      : {}),
  };
}
