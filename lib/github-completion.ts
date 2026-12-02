import { autoAcceptIfEligible } from '@/lib/task-autonomy';
import { agentActiveSql } from '@/lib/agent-availability';
import { database } from '@/lib/db';
import {
  defaultAcceptorSql,
  submitGitHubTaskForAcceptance,
} from '@/lib/task-submissions';

type CompletionEvent = {
  repositoryId: string;
  projectIds: string[];
  kind: 'issue' | 'pull_request';
  number: number;
  url: string;
  occurredAt?: number;
  issueUpdatedAt?: number;
  base?: string;
  authorId?: string;
  actorLogin: string;
  actorAvatarUrl: string | null;
};

export async function applyGitHubCompletion(event: CompletionEvent) {
  const db = database();
  const receivedAt = Date.now();
  const occurredAt = event.occurredAt ?? receivedAt;

  if (event.kind === 'pull_request' && event.base && event.occurredAt) {
    await db
      .prepare(`INSERT OR IGNORE INTO github_delivery_default_merges (repository_id, item_number, merged_at)
      SELECT r.id, ?, ? FROM github_repositories r
      WHERE r.id = ? AND r.default_branch = ? AND r.active = 1
        AND EXISTS (SELECT 1 FROM github_delivery_repositories pilot
          WHERE pilot.repository_id = r.id AND pilot.project_id IN (SELECT value FROM json_each(?)))`)
      .bind(
        event.number,
        occurredAt,
        event.repositoryId,
        event.base,
        JSON.stringify(event.projectIds),
      )
      .run();
  }

  const rows = await db
    .prepare(`SELECT t.id, t.project_id, ${defaultAcceptorSql('t')} AS acceptor_id,
      a.id AS agent_id, COALESCE(a.sponsor_user_id, author.user_id, t.owner_id) AS submitter_id,
      CASE WHEN EXISTS (SELECT 1 FROM github_task_links pl
        WHERE pl.task_id = t.id AND pl.repository_id = selected.repository_id AND pl.kind = 'pull_request' AND pl.delivery_role = 'required')
        THEN selected.repository_id END AS pilot_id,
      (SELECT MAX(m.merged_at) FROM github_delivery_default_merges m JOIN github_task_links delivery
        ON delivery.repository_id = m.repository_id AND delivery.item_number = m.item_number
        WHERE delivery.task_id = t.id AND delivery.kind = 'pull_request'
          AND delivery.repository_id = selected.repository_id AND delivery.delivery_role = 'required') AS pilot_merge_at
    FROM github_task_links link
    JOIN tasks t ON t.id = link.task_id AND t.project_id = link.project_id
    LEFT JOIN github_automation_settings settings ON settings.project_id = t.project_id
    LEFT JOIN github_delivery_repositories pilot ON pilot.project_id = t.project_id
    LEFT JOIN github_project_repositories selected ON selected.project_id = pilot.project_id AND selected.repository_id = pilot.repository_id
    LEFT JOIN project_members author ON author.project_id = t.project_id AND author.user_id = ?
    LEFT JOIN task_agent_claims claim ON claim.task_id = t.id AND claim.lease_expires_at > ?
    LEFT JOIN agents a ON a.id = COALESCE(claim.token_id, t.turn_token_id)
      AND a.project_id = t.project_id AND ${agentActiveSql('a.id', 'a.project_id')}
      AND (author.user_id IS NULL OR author.user_id = a.sponsor_user_id)
    WHERE link.repository_id = ? AND link.kind = ? AND link.item_number = ?
      AND (link.kind <> 'pull_request' OR link.delivery_role = 'required')
      AND link.project_id IN (SELECT value FROM json_each(?))
      AND (settings.project_id IS NULL OR settings.completion_status IN ('submit', 'shipped'))
      AND t.archived_at IS NULL AND t.status <> 'shipped'
      AND (? <> 'issue' OR NOT EXISTS (SELECT 1 FROM github_issue_publications p WHERE p.project_id = t.project_id
        AND p.task_id = t.id AND p.repository_id = link.repository_id AND p.issue_number = link.item_number AND p.status = 'done'))`)
    .bind(
      event.authorId ?? null,
      receivedAt,
      receivedAt,
      event.repositoryId,
      event.kind,
      event.number,
      JSON.stringify(event.projectIds),
      event.kind,
    )
    .all<{
      id: string;
      project_id: string;
      acceptor_id: string;
      agent_id: string | null;
      submitter_id: string;
      pilot_id: string | null;
      pilot_merge_at: number | null;
    }>();

  for (const task of rows.results) {
    if (
      task.pilot_id &&
      (event.kind !== 'pull_request' || task.pilot_merge_at === null)
    )
      continue;
    const item = event.kind === 'pull_request' ? 'PR' : 'Issue';
    const cycle = event.kind === 'issue' ? (event.occurredAt ?? 0) : 0;
    await submitGitHubTaskForAcceptance({
      projectId: task.project_id,
      taskId: task.id,
      acceptorId: task.acceptor_id,
      submitter: { userId: task.submitter_id, tokenId: task.agent_id },
      actor: {
        actorId: event.actorLogin,
        actorLogin: event.actorLogin,
        actorName: event.actorLogin,
        actorAvatarUrl: event.actorAvatarUrl,
      },
      note: `GitHub ${item} #${event.number} · 待验收`,
      evidence: [event.url],
      github: {
        repositoryId: event.repositoryId,
        kind: event.kind,
        number: event.number,
        occurredAt: Math.max(occurredAt, task.pilot_merge_at ?? 0),
        issueUpdatedAt: event.issueUpdatedAt,
        dedupeKey: `github:submit:${task.id}:${event.kind}:${event.repositoryId}:${event.number}:${cycle}`,
      },
    });
    await autoAcceptIfEligible(task.project_id, task.id);
  }
}
