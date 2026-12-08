import {
  projectsForGitHubRepository,
  recordGitHubEvent,
  updateLinkedTaskCi,
  updateLinkedTasksFromGitHub,
} from '@/lib/github-db';
import {
  autoLinkPullRequest,
  extractKanbyTaskLink,
  recordReferencedPush,
} from '@/lib/github-automation';
import {
  getGitHubAppConfig,
  listPullRequestCommitMessages,
} from '@/lib/github';
import { applyGitHubCompletion } from '@/lib/github-completion';
import { applyGitHubDeliverySignal } from '@/lib/github-delivery';
import {
  reconcileOpenedGitHubIssue,
  type PublishedGitHubIssue,
} from '@/lib/github-issue-publications';

import { verifyGitHubAcceptanceRun } from '@/lib/github-acceptance';

type WebhookPayload = Record<string, unknown> & {
  action?: string;
  installation?: { id?: number };
  repository?: { id?: number; full_name?: string };
  sender?: { login?: string; avatar_url?: string };
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}
function number(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

export async function processGitHubWebhook(
  event: string,
  deliveryId: string,
  raw: string,
  onlyProjectId?: string,
) {
  const payload = JSON.parse(raw) as WebhookPayload;
  const installationId = String(payload.installation?.id ?? '');
  const repositoryId = String(payload.repository?.id ?? '');
  if (!installationId || !repositoryId) return { ignored: true };
  const connectedProjects = await projectsForGitHubRepository(
    installationId,
    repositoryId,
  );
  const projects = onlyProjectId
    ? connectedProjects.filter((projectId) => projectId === onlyProjectId)
    : connectedProjects;
  if (projects.length === 0) return { ignored: true };
  const action = text(payload.action, event === 'push' ? 'pushed' : 'updated');
  const actorLogin = payload.sender?.login ?? 'github';
  const actorAvatarUrl = payload.sender?.avatar_url ?? null;
  const repoName = payload.repository?.full_name ?? 'repository';
  let title = repoName;
  let summary = `${actorLogin} updated ${repoName}`;
  let targetUrl: string | null = null;
  let itemNumber: number | null = null;

  if (event === 'issues' || event === 'pull_request') {
    const item = object(payload[event === 'issues' ? 'issue' : 'pull_request']);
    const kind =
      event === 'issues' ? ('issue' as const) : ('pull_request' as const);
    itemNumber = number(item.number);
    title = text(item.title, repoName);
    targetUrl = text(item.html_url) || null;
    summary = `${repoName} #${itemNumber} · ${action}`;
    if (itemNumber > 0 && targetUrl) {
      if (kind === 'issue' && action === 'opened' && !onlyProjectId)
        await reconcileOpenedGitHubIssue(
          repositoryId,
          repoName,
          projects,
          item as PublishedGitHubIssue,
        );
      const head = kind === 'pull_request' ? object(item.head) : {};
      const branch = text(head.ref);
      const headRepositoryId = String(number(object(head.repo).id));
      if (
        kind === 'pull_request' &&
        (['opened', 'reopened', 'ready_for_review'].includes(action) ||
          (action === 'closed' && item.merged === true)) &&
        headRepositoryId === repositoryId
      ) {
        const config = getGitHubAppConfig();
        const body = text(item.body);
        const commits =
          config &&
          repoName !== 'repository' &&
          !extractKanbyTaskLink({ body, branch, title })?.delivers
            ? await listPullRequestCommitMessages(
                config,
                installationId,
                repoName,
                itemNumber,
              ).catch(() => [])
            : [];
        // Bots (release back-syncs, dependency updates) copy trailers from
        // the commits they carry; their PRs are context, not the delivery.
        const author = object(item.user);
        const authorIsBot =
          text(author.type) === 'Bot' || text(author.login).endsWith('[bot]');
        await autoLinkPullRequest({
          authorIsBot,
          projectIds: projects,
          repositoryId,
          number: itemNumber,
          title,
          state: item.merged === true ? 'merged' : text(item.state, action),
          url: targetUrl,
          branch,
          body,
          commits,
          deliveryId,
          actorLogin,
          actorAvatarUrl,
          updatedAt: Date.parse(text(item.updated_at)) || undefined,
        });
      }
      const automationTrigger =
        kind === 'pull_request' &&
        ['opened', 'reopened', 'ready_for_review'].includes(action)
          ? ('pull_request_opened' as const)
          : (kind === 'issue' &&
                action === 'closed' &&
                !['not_planned', 'duplicate'].includes(
                  text(item.state_reason),
                )) ||
              (kind === 'pull_request' &&
                action === 'closed' &&
                item.merged === true)
            ? ('completed' as const)
            : undefined;
      const issueUpdatedAt =
        kind === 'issue'
          ? Date.parse(text(item.updated_at) || text(item.closed_at)) ||
            undefined
          : undefined;
      await updateLinkedTasksFromGitHub({
        projectIds: projects,
        repositoryId,
        kind,
        number: itemNumber,
        title,
        state: item.merged === true ? 'merged' : text(item.state, action),
        url: targetUrl,
        branch: branch || null,
        automationTrigger: onlyProjectId ? undefined : automationTrigger,
        headSha:
          kind === 'pull_request'
            ? text(object(item.head).sha) || undefined
            : undefined,
        headUpdatedAt: Date.parse(text(item.updated_at)) || undefined,
        issueUpdatedAt,
        activity: { deliveryId, action, actorLogin, actorAvatarUrl, summary },
      });
      if (automationTrigger === 'completed' && !onlyProjectId) {
        const author =
          kind === 'pull_request' ? number(object(item.user).id) : 0;
        const occurredAt = Date.parse(
          text(kind === 'pull_request' ? item.merged_at : item.closed_at),
        );
        await applyGitHubCompletion({
          repositoryId,
          projectIds: projects,
          kind,
          number: itemNumber,
          url: targetUrl,
          occurredAt: occurredAt > 0 ? occurredAt : undefined,
          issueUpdatedAt,
          base: text(object(item.base).ref) || undefined,
          authorId: author ? String(author) : undefined,
          actorLogin,
          actorAvatarUrl,
        });
      }

      if (
        kind === 'pull_request' &&
        action === 'review_requested' &&
        !onlyProjectId
      ) {
        const reviewer = number(object(payload.requested_reviewer).id);
        const eventAt = Date.parse(text(item.updated_at));
        if (eventAt > 0 && reviewer) {
          await applyGitHubDeliverySignal({
            repositoryId,
            projectIds: projects,
            deliveryId,
            number: itemNumber,
            url: targetUrl,
            eventAt,
            actorLogin,
            actorAvatarUrl,
            signal: { kind: 'review', userId: String(reviewer) },
          });
        }
      }
    }
  } else if (
    event === 'pull_request_review' &&
    action === 'submitted' &&
    !onlyProjectId
  ) {
    const review = object(payload.review);
    const pr = object(payload.pull_request);
    const prNumber = number(pr.number);
    const author = number(object(pr.user).id);
    const reviewer = number(object(review.user).id);
    const url = text(pr.html_url);
    const eventAt = Date.parse(text(review.submitted_at));
    if (
      review.state === 'changes_requested' &&
      prNumber &&
      author &&
      reviewer &&
      url &&
      Number.isFinite(eventAt) &&
      eventAt > 0
    ) {
      await applyGitHubDeliverySignal({
        repositoryId,
        projectIds: projects,
        deliveryId,
        number: prNumber,
        url,
        eventAt,
        actorLogin,
        actorAvatarUrl,
        signal: {
          kind: 'changes',
          userId: String(author),
          reviewerId: String(reviewer),
        },
      });
    }
  } else if (event === 'workflow_run') {
    const run = object(payload.workflow_run);
    title = text(run.name, 'GitHub Actions');
    const branch = text(run.head_branch);
    const status = text(run.conclusion) || text(run.status, 'updated');
    targetUrl = text(run.html_url) || null;
    summary = `${repoName} · ${branch || 'workflow'} · ${status}`;
    const headSha = text(run.head_sha);
    const workflow = number(run.workflow_id);
    const runId = number(run.id);
    const occurredAt = Date.parse(text(run.updated_at));
    const knownHead =
      /^[0-9a-f]{40}$/.test(headSha) &&
      String(number(object(run.head_repository).id)) === repositoryId;
    if (
      action === 'completed' &&
      text(run.conclusion) &&
      knownHead &&
      workflow > 0 &&
      runId > 0 &&
      occurredAt > 0
    ) {
      await verifyGitHubAcceptanceRun({
        repositoryId,
        projectIds: projects,
        workflow: String(workflow),
        headSha,
        runId,
        occurredAt,
        passed: status === 'success',
      });
    }
    if (branch && knownHead && runId > 0 && occurredAt > 0) {
      const pullRequests = Array.isArray(run.pull_requests)
        ? run.pull_requests
        : [];
      const pullRequestNumbers = pullRequests.length
        ? pullRequests
            .map(object)
            .filter(
              (pr) =>
                String(number(object(object(pr.base).repo).id)) ===
                repositoryId,
            )
            .map((pr) => number(pr.number))
            .filter((value) => value > 0)
        : null;
      await updateLinkedTaskCi({
        repositoryId,
        projectIds: projects,
        branch,
        headSha,
        pullRequestNumbers,
        status,
        completed: action === 'completed',
        runId,
        attempt: Math.max(1, number(run.run_attempt)),
        occurredAt,
        url: targetUrl,
        actorLogin,
        actorAvatarUrl,
        summary,
      });
    }
  } else if (event === 'push') {
    const commits = Array.isArray(payload.commits)
      ? payload.commits
          .map((value) => text(object(value).message))
          .filter(Boolean)
      : [];
    const commit = object(payload.head_commit);
    const headMessage = text(commit.message);
    if (headMessage && !commits.includes(headMessage))
      commits.unshift(headMessage);
    title = (headMessage || 'New push').split('\n')[0].slice(0, 160);
    targetUrl = text(commit.url) || text(payload.compare) || null;
    const ref = text(payload.ref);
    const branch = ref.startsWith('refs/heads/')
      ? ref.slice('refs/heads/'.length)
      : '';
    summary = `${repoName} · ${branch || ref || 'push'}`;
    if (branch && payload.deleted !== true) {
      await recordReferencedPush({
        projectIds: projects,
        repositoryId,
        branch,
        commits,
        deliveryId,
        actorLogin,
        actorAvatarUrl,
        url: targetUrl,
      });
    }
  }

  if (['issues', 'pull_request', 'workflow_run', 'push'].includes(event)) {
    await Promise.all(
      projects.map((projectId) =>
        recordGitHubEvent({
          id: `${deliveryId}:${projectId}`,
          projectId,
          repositoryId,
          kind: event,
          action,
          itemNumber,
          title,
          summary,
          url: targetUrl,
          actorLogin,
          actorAvatarUrl,
          createdAt: Date.now(),
        }),
      ),
    );
  }
  return { ignored: false };
}
