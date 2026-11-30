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
