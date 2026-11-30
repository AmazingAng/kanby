import { isGitHubDeliveryRole } from '@/lib/github-link-role';
import { recordAgentUpdate, type AgentIdentity } from '@/lib/agent';
import {
  getGitHubAppConfig,
  getGitHubLinkedItem,
  parseGitHubItemUrl,
} from '@/lib/github';
import { saveGitHubTaskLink, selectedGitHubRepository } from '@/lib/github-db';

export class GitHubTaskLinkError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubTaskLinkError';
  }
}

export async function linkAgentGitHubItem(
  identity: AgentIdentity,
  taskId: string,
  url: string,
  deliveryRole?: unknown,
) {
  const reference = parseGitHubItemUrl(url);
  const config = getGitHubAppConfig();
  if (!reference || !config)
    throw new GitHubTaskLinkError(
      'invalid_github_link',
      400,
      'A GitHub issue or pull request URL is required',
    );
  if (
    deliveryRole !== undefined &&
    (reference.kind !== 'pull_request' || !isGitHubDeliveryRole(deliveryRole))
  )
    throw new GitHubTaskLinkError(
      'invalid_delivery_role',
      400,
      'Choose required or reference for a pull request',
    );
  const repository = await selectedGitHubRepository(
    identity.projectId,
    reference.fullName,
  );
  if (!repository)
    throw new GitHubTaskLinkError(
      'repository_not_allowed',
      403,
      'Repository is not selected for this Kanby project',
    );
  const item = await getGitHubLinkedItem(
    config,
    repository.installation_id,
    reference.fullName,
    reference.kind,
    reference.number,
  );
  const link = await saveGitHubTaskLink(
    identity.projectId,
    taskId,
    repository.id,
    item,
    identity.tokenId,
    deliveryRole,
  );
  if (!link)
    throw new GitHubTaskLinkError(
      'claimed_by_another_agent',
      409,
      'Task is actively claimed by another Agent Token',
    );
  await recordAgentUpdate(
    identity,
    taskId,
    'linked',
    `Linked ${reference.fullName}#${reference.number}`,
    { url: item.url },
  );
  return link;
}
