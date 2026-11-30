import { database } from '@/lib/db';
import {
  claimDueGitHubDeliveries,
  failGitHubDelivery,
  finishGitHubDelivery,
  finishGitHubSyncRun,
  githubReliabilitySummary,
  projectGitHubInstallation,
  releaseGitHubRedelivery,
  reserveGitHubRedelivery,
  selectedGitHubRepositoriesForProject,
  startGitHubSyncRun,
} from '@/lib/github-db';
import {
  getGitHubAppConfig,
  getGitHubInstallation,
  listGitHubAppDeliveries,
  listRepositoryHistory,
  redeliverGitHubAppDelivery,
} from '@/lib/github';
import { processGitHubWebhook } from '@/lib/github-webhook';
import { runGitHubIssuePublications } from '@/lib/github-issue-publications';

export async function retryLocalGitHubDeliveries(
  limit = 10,
  projectId?: string,
) {
  const deliveries = await claimDueGitHubDeliveries(limit, projectId);
  let recovered = 0;
  for (const delivery of deliveries) {
    try {
      await processGitHubWebhook(delivery.event, delivery.id, delivery.payload);
      await finishGitHubDelivery(delivery.id);
      recovered += 1;
    } catch (error) {
      await failGitHubDelivery(delivery.id, error);
    }
  }
  return { claimed: deliveries.length, recovered };
}

export async function recoverGitHubAppDeliveries() {
  const config = getGitHubAppConfig();
  if (!config) return { inspected: 0, requested: 0 };
  const deliveries = await listGitHubAppDeliveries(config);
  const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const failed = deliveries.filter(
    (delivery) =>
      delivery.status.toLowerCase() !== 'ok' &&
      Date.parse(delivery.delivered_at) >= cutoff,
  );
  let requested = 0;
  for (const delivery of failed.slice(0, 20)) {
    if (!(await reserveGitHubRedelivery(delivery.id, delivery.guid))) continue;
    try {
      await redeliverGitHubAppDelivery(config, delivery.id);
      requested += 1;
    } catch (error) {
      await releaseGitHubRedelivery(delivery.id);
      throw error;
    }
  }
  return { inspected: deliveries.length, requested };
}

export async function runGitHubRecovery() {
  const local = await retryLocalGitHubDeliveries();
  await recoverPublishedIssues();
  let remote = { inspected: 0, requested: 0 };
  let remoteError: string | null = null;
  try {
    remote = await recoverGitHubAppDeliveries();
  } catch (error) {
    remoteError =
      error instanceof Error
        ? error.message.slice(0, 200)
        : 'GitHub recovery failed';
  }
  return { local, remote, remoteError };
}

export async function runGitHubProjectRecovery(projectId: string) {
  await recoverPublishedIssues(projectId);
  return { local: await retryLocalGitHubDeliveries(10, projectId) };
}

async function recoverPublishedIssues(projectId?: string) {
  await runGitHubIssuePublications(projectId).catch((error: unknown) =>
    console.error(
      'Kanby GitHub Issue recovery failed',
      error instanceof Error ? error.name : 'error',
    ),
  );
}

export async function diagnoseGitHubProject(projectId: string) {
  const [stored, reliability] = await Promise.all([
    projectGitHubInstallation(projectId),
    githubReliabilitySummary(projectId),
  ]);
  const config = getGitHubAppConfig();
  if (!config)
    return {
      health: 'misconfigured',
      message: 'GitHub App 环境变量不完整',
      ...reliability,
    };
  if (!stored)
    return {
      health: 'disconnected',
      message: '项目尚未安装 GitHub App',
      ...reliability,
    };
  try {
    const installation = await getGitHubInstallation(
      config,
      stored.installation_id,
    );
    if (installation.suspended_at)
      return {
        health: 'suspended',
        message: 'GitHub App 安装已暂停',
        ...reliability,
      };
    return {
      health: reliability.backlog > 0 ? 'degraded' : 'healthy',
      message:
        reliability.backlog > 0 ? '有事件等待重试' : '安装与事件处理正常',
      ...reliability,
    };
  } catch {
    return {
      health: 'unreachable',
      message: '无法读取 GitHub App 安装，可能已卸载或权限变化',
      ...reliability,
    };
  }
}

async function fillMissingHistoricalHead(
  projectId: string,
  repositoryId: string,
  number: number,
  headSha: string,
  updatedAt: number,
) {
  await database()
    .prepare(`UPDATE github_task_links SET head_sha = ?, head_updated_at = ?
    WHERE project_id = ? AND repository_id = ? AND kind = 'pull_request' AND item_number = ?
      AND head_sha IS NULL AND (head_updated_at IS NULL OR head_updated_at < ?)
      AND EXISTS (SELECT 1 FROM github_project_repositories selected
        JOIN github_repositories r ON r.id = selected.repository_id AND r.active = 1
        JOIN github_project_installations p ON p.project_id = selected.project_id AND p.installation_id = r.installation_id
        WHERE selected.project_id = github_task_links.project_id AND selected.repository_id = github_task_links.repository_id)`)
    .bind(headSha, updatedAt, projectId, repositoryId, number, updatedAt)
    .run();
}

export async function backfillGitHubProject(projectId: string) {
  const config = getGitHubAppConfig();
  if (!config) throw new Error('GitHub App unavailable');
  const repositories = await selectedGitHubRepositoriesForProject(projectId);
  const runId = await startGitHubSyncRun(projectId, 'history');
  let count = 0;
  try {
    for (const repository of repositories) {
      const history = await listRepositoryHistory(
        config,
        repository.installation_id,
        repository.full_name,
      );
      for (const item of history.slice(0, 60)) {
        const deliveryId = `backfill:${repository.id}:${item.id}`;
        const exists = await database()
          .prepare('SELECT 1 AS found FROM github_events WHERE id = ? LIMIT 1')
          .bind(`${deliveryId}:${projectId}`)
          .first<{ found: number }>();
        if (exists) {
          if (
            item.kind === 'pull_request' &&
            item.number &&
            item.headSha &&
            Number.isFinite(item.createdAt)
          )
            await fillMissingHistoricalHead(
              projectId,
              repository.id,
              item.number,
              item.headSha,
              item.createdAt,
            );
          continue;
        }
        const raw = JSON.stringify({
          action: item.action,
          installation: { id: Number(repository.installation_id) },
          repository: {
            id: Number(repository.id),
            full_name: repository.full_name,
          },
          sender: { login: item.actorLogin, avatar_url: item.actorAvatarUrl },
          ref: `refs/heads/${item.branch || repository.default_branch}`,
          commits: item.kind === 'push' ? [{ message: item.body }] : undefined,
          head_commit:
            item.kind === 'push'
              ? { message: item.body, url: item.url }
              : undefined,
          issue:
            item.kind === 'issues'
              ? {
                  number: item.number,
                  title: item.title,
                  body: item.body,
                  html_url: item.url,
                  state: item.state,
                }
              : undefined,
          pull_request:
            item.kind === 'pull_request'
              ? {
                  number: item.number,
                  title: item.title,
                  body: item.body,
                  html_url: item.url,
                  state: item.state,
                  merged: item.merged,
                  updated_at: Number.isFinite(item.createdAt)
                    ? new Date(item.createdAt).toISOString()
                    : undefined,
                  head: {
                    ref: item.branch,
                    sha: item.headSha,
                    repo: item.headRepositoryId
                      ? { id: item.headRepositoryId }
                      : null,
                  },
                }
              : undefined,
        });
        await processGitHubWebhook(item.kind, deliveryId, raw, projectId);
        count += 1;
      }
    }
    await finishGitHubSyncRun(runId, count);
    return { count };
  } catch (error) {
    await finishGitHubSyncRun(runId, count, error);
    throw error;
  }
}
