import { criterionIncompleteSql } from '@/lib/acceptance-sql';
import {
  deliveryVersion,
  describeDeliveryChanges,
} from '@/lib/delivery-changes';
import { approvalPrincipal, approvalActorGuard } from '@/lib/review-actor';
import { agentsMayDecide, getProjectAutonomy } from '@/lib/project-autonomy';
import { agentActiveSql } from '@/lib/agent-availability';
import { stageCompleteSql } from '@/lib/stage-review-snapshot';
import type { TaskApprovalDetails } from '@/lib/task-command-schema';
import { database } from '@/lib/db';
import type { ColumnId, TaskActivityActor } from '@/lib/db';
import { recoverySnapshot } from '@/lib/recovery';
import type { TaskNotification } from '@/lib/notifications';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import {
  prepareTaskEventNotification,
  runTaskEventOutbox,
} from '@/lib/task-event-outbox';
import type { CollabActor } from '@/lib/turns';
import {
  maxDeliveryEvidence,
  maxDeliveryEvidenceLength,
} from '@/packages/cli/bin/task-protocol.js';

export class TaskSubmissionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TaskSubmissionError';
  }
}

type SubmissionRow = {
  id: string;
  project_id: string;
  task_id: string;
  acceptor_user_id: string;
  acceptor_agent_id: string | null;
  submitter_user_id: string;
  submitter_token_id: string | null;
  status: 'pending' | 'accepted' | 'returned';
  snapshot: string | null;
  evidence: string;
  evidence_hash: string | null;
  submitted_at: number;
  submitter_name: string;
  version_matches: number;
  issue_matches: number;
};

type ReviewTask = {
  id: string;
  title: string;
  status: ColumnId;
  updated_at: number;
  snapshot: string;
  task_number: number | null;
  project_slug: string;
};

type DeliveryInputs = {
  pullRequests: [string, number, string | null][];
  attachments: string[];
  evidence: string[];
  checks?: [string, number, string | null, string | null][];
};

export type TaskSubmission = {
  id: string;
  acceptorId: string;
  /** The agent asked to accept, when the delivery went to an agent. */
  acceptorAgentId?: string | null;
  submitterAgentId?: string | null;
  state: 'pending' | 'stale';
  historical: boolean;
  evidence: string[];
  submittedAt: number;
  /** For a stale delivery: what changed since it was submitted. */
  changes?: string[];
  /**
   * Present when a stale delivery can be approved at its exact current version.
   */
  currentVersion?: string;
};

/** Maps the submission column, describing what made a stale delivery stale. */
export function mapSubmission(json: string): TaskSubmission {
  const {
    submittedSnapshot = null,
    currentSnapshot = null,
    issueMatches,
    ...submission
  } = JSON.parse(json) as TaskSubmission & {
    submittedSnapshot?: string | null;
    currentSnapshot?: string | null;
    issueMatches: number;
  };
  if (submission.state !== 'stale') return submission;
  return {
    ...submission,
    changes: describeDeliveryChanges(
      submittedSnapshot,
      currentSnapshot,
      !issueMatches,
    ),
    ...(issueMatches &&
    currentSnapshot !== null &&
    submittedSnapshot !== currentSnapshot
      ? { currentVersion: deliveryVersion(submission.id, currentSnapshot) }
      : {}),
  };
}

/** Reviewer if still a project member, otherwise the owner. */
export const defaultAcceptorSql = (alias: string) =>
  `COALESCE((SELECT pm.user_id FROM project_members pm WHERE pm.project_id = ${alias}.project_id AND pm.user_id = ${alias}.reviewer_id), ${alias}.owner_id)`;

export const pendingSubmissionSql = `EXISTS (
  SELECT 1 FROM task_submissions s WHERE s.task_id = tasks.id AND s.status = 'pending'
)`;

/** A submission triggered by closing a GitHub Issue still requires it closed. */
const issueMatchesSql = `NOT EXISTS (
    SELECT 1 FROM task_events e WHERE e.id = s.id AND e.source = 'github'
      AND json_extract(e.metadata, '$.github.kind') = 'issue'
      AND NOT EXISTS (SELECT 1 FROM github_task_links link
        WHERE link.task_id = s.task_id AND link.project_id = s.project_id AND link.kind = 'issue'
          AND link.repository_id = json_extract(e.metadata, '$.github.repositoryId')
          AND link.item_number = json_extract(e.metadata, '$.github.number') AND link.state = 'closed')
)`;

/** True while submission `s` still matches the card's delivery inputs. */
export const versionMatchesSql = `s.snapshot IS NULL OR (
  s.snapshot = (SELECT snapshot FROM task_delivery_inputs WHERE task_id = s.task_id)
  AND ${issueMatchesSql}
)`;

const childTasksCompleteSql = `NOT EXISTS (SELECT 1 FROM tasks child WHERE child.parent_task_id = tasks.id AND child.project_id = tasks.project_id AND child.archived_at IS NULL AND child.status <> 'shipped')`;
const childrenCompleteSql = `${stageCompleteSql} AND ${childTasksCompleteSql}`;

const checklistCompleteSql = `NOT EXISTS (
  SELECT 1 FROM task_acceptance_items c WHERE c.task_id = tasks.id AND ${criterionIncompleteSql}
)`;

const reviewablePrStates = "('open', 'merged')";

const requiredPullRequestsSql = (blockedState: string) => `NOT EXISTS (
  SELECT 1 FROM github_task_links l WHERE l.task_id = tasks.id AND l.project_id = tasks.project_id
    AND l.kind = 'pull_request' AND l.delivery_role = 'required' AND ${blockedState}
)`;
const requiredPullRequestsReviewableSql = requiredPullRequestsSql(
  `l.state NOT IN ${reviewablePrStates}`,
);
const requiredPullRequestsMergedSql = requiredPullRequestsSql(
  "l.state <> 'merged'",
);

const anySubmissionSql =
  'EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = tasks.id)';

const uncheckedTypedCriterionSql = `EXISTS (
  SELECT 1 FROM task_acceptance_items c WHERE c.task_id = tasks.id AND c.verifier IS NOT NULL AND ${criterionIncompleteSql}
)`;

function conflict(): TaskSubmissionError {
  return new TaskSubmissionError(
    409,
    'submission_conflict',
    '卡片或交付已更新，请刷新后重试',
  );
}

export function submissionPendingError() {
  return new TaskSubmissionError(
    409,
    'submission_pending',
    '卡片正在等待验收，请在卡片上通过或退回',
  );
}

function requiredPullRequestStatus(
  db: D1Database,
  projectId: string,
  taskId: string,
) {
  return db
    .prepare(`SELECT
      COUNT(CASE WHEN state NOT IN ${reviewablePrStates} THEN 1 END) AS inactive,
      COUNT(CASE WHEN state <> 'merged' THEN 1 END) AS unmerged
      FROM github_task_links WHERE task_id = ? AND project_id = ?
        AND kind = 'pull_request' AND delivery_role = 'required'`)
    .bind(taskId, projectId)
    .first<{ inactive: number; unmerged: number }>();
}

function inactivePullRequestsError() {
  return new TaskSubmissionError(
    409,
    'required_pull_requests_inactive',
    '交付 PR 必须为打开或已合并状态，请检查已关闭或无法读取的 PR',
  );
}

function staleError(message = '交付已变化，请核对后重新提交') {
  return new TaskSubmissionError(409, 'submission_stale', message);
}

function notFound() {
  return new TaskSubmissionError(404, 'not_found', '卡片不存在或已归档');
}

function getSubmission(db: D1Database, projectId: string, taskId: string) {
  return db
    .prepare(`SELECT s.*, COALESCE(a.name, u.name, 'Agent') AS submitter_name,
      (${versionMatchesSql}) AS version_matches, (${issueMatchesSql}) AS issue_matches
    FROM task_submissions s LEFT JOIN users u ON u.id = s.submitter_user_id
    LEFT JOIN agents a ON a.id = s.submitter_token_id
    WHERE s.project_id = ? AND s.task_id = ?`)
    .bind(projectId, taskId)
    .first<SubmissionRow>();
}

function getReviewTask(db: D1Database, projectId: string, taskId: string) {
  return db
    .prepare(`SELECT t.id, t.title, t.status, t.updated_at, t.task_number, p.slug AS project_slug, v.snapshot
      FROM tasks t JOIN projects p ON p.id = t.project_id
      JOIN task_delivery_inputs v ON v.task_id = t.id
      WHERE t.id = ? AND t.project_id = ? AND t.archived_at IS NULL`)
    .bind(taskId, projectId)
    .first<ReviewTask>();
}

export const submissionColumn = `CASE WHEN t.turn_reason = 'awaiting_acceptance' THEN (
  SELECT json_object('id', s.id, 'acceptorId', s.acceptor_user_id, 'acceptorAgentId', s.acceptor_agent_id,
    'submitterAgentId', s.submitter_token_id,
    'state', CASE WHEN (${versionMatchesSql}) THEN 'pending' ELSE 'stale' END,
    'historical', json(CASE WHEN s.snapshot IS NULL THEN 'true' ELSE 'false' END),
    'evidence', json((SELECT json_group_array(value) FROM (
      SELECT value FROM json_each(s.evidence)
      UNION SELECT value FROM json_each(json_extract(s.snapshot, '$.evidence'))
      ORDER BY value
    ))), 'submittedAt', s.submitted_at,
    'submittedSnapshot', s.snapshot,
    'currentSnapshot', (SELECT snapshot FROM task_delivery_inputs WHERE task_id = t.id),
    'issueMatches', (${issueMatchesSql}))
  FROM task_submissions s WHERE s.task_id = t.id AND s.status = 'pending'
) END AS submission_json,
  (t.status = 'shipped' AND EXISTS (
    SELECT 1 FROM task_submissions history WHERE history.task_id = t.id
  )) AS reopen_requires_submission`;

const eventExistsSql = 'EXISTS (SELECT 1 FROM task_events WHERE id = ?)';

function enqueue(db: D1Database, eventId: string, event: TaskNotification) {
  return prepareTaskEventNotification(db, eventId, event, { submission: true });
}

function reviewNotification(
  task: Pick<ReviewTask, 'id' | 'title' | 'task_number' | 'project_slug'>,
  projectId: string,
  actorName: string,
  recipient: { userId: string; name: string },
  kind: TaskNotification['kind'],
  reasonLabel: string | null,
  note: string | null,
  actorId?: string,
  receiptFor?: string,
): TaskNotification {
  return {
    projectId,
    taskId: task.id,
    projectSlug: task.project_slug,
    taskRef:
      task.task_number === null
        ? task.id.slice(0, 8)
        : `KANBY-${task.task_number}`,
    taskTitle: task.title,
    kind,
    actorName,
    actorId,
    receiptFor,
    recipients: [recipient],
    reasonLabel,
    note,
  };
}

function submissionActor(actor: CollabActor) {
  return {
    actorId: actor.tokenId ?? actor.userId,
    actorName: actor.agentName
      ? `${actor.userName} 的 ${actor.agentName}`
      : actor.userName,
    actorLogin: actor.userLogin,
    actorAvatarUrl: actor.avatarUrl,
  };
}

async function hashEvidence(values: unknown) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(values)),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export function parseDeliveryEvidence(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > maxDeliveryEvidence) return null;
  const evidence = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.length > maxDeliveryEvidenceLength)
      return null;
    const entry = item.trim();
    if (!entry) return null;
    evidence.add(entry);
  }
  return [...evidence].sort();
}

type SubmissionInput = {
  projectId: string;
  taskId: string;
  acceptorId: string;
  /** Set to submit to an agent; acceptorId must then be its sponsor. */
  acceptorAgentId?: string | null;
  note: string | null;
  evidence: string[];
  release: boolean;
};

type GitHubSubmission = {
  repositoryId: string;
  kind: 'issue' | 'pull_request';
  number: number;
  occurredAt: number;
  issueUpdatedAt?: number;
  dedupeKey: string;
};

type SubmissionSource = {
  source: 'agent' | 'github';
  actor: Pick<
    TaskActivityActor,
    'actorId' | 'actorName' | 'actorAvatarUrl' | 'actorLogin'
  >;
  submitter: { userId: string; tokenId: string | null };
  github?: GitHubSubmission;
};

export function submitTaskForAcceptance(
  input: SubmissionInput & { actor: CollabActor },
) {
  return submitTask(input, {
    source: 'agent',
    actor: submissionActor(input.actor),
    submitter: { userId: input.actor.userId, tokenId: input.actor.tokenId },
  });
}

export async function submitGitHubTaskForAcceptance(
  input: Omit<SubmissionInput, 'release'> &
    Omit<SubmissionSource, 'source' | 'github'> & { github: GitHubSubmission },
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await submitTask(
        { ...input, release: false },
        {
          source: 'github',
          actor: input.actor,
          submitter: input.submitter,
          github: input.github,
        },
      );
      return;
    } catch (error) {
      if (!(error instanceof TaskSubmissionError)) throw error;
      if (error.code !== 'submission_conflict') return;
      if (attempt === 1) throw error;
    }
  }
}

async function submitTask(input: SubmissionInput, source: SubmissionSource) {
  const { actor, submitter, github } = source;
  const db = database();
  const { projectId, taskId } = input;
  const acceptorAgentId = input.acceptorAgentId ?? null;
  const [task, previous, reviewer, autonomy] = await Promise.all([
    getReviewTask(db, projectId, taskId),
    getSubmission(db, projectId, taskId),
    acceptorAgentId
      ? db
          .prepare(`SELECT u.name || ' 的 ' || a.name AS name FROM agents a JOIN users u ON u.id = a.sponsor_user_id
          WHERE a.id = ? AND a.sponsor_user_id = ? AND ${agentActiveSql('a.id', '?')}`)
          .bind(acceptorAgentId, input.acceptorId, projectId, Date.now())
          .first<{ name: string }>()
      : db
          .prepare(`SELECT u.name FROM project_members pm JOIN users u ON u.id = pm.user_id
      WHERE pm.project_id = ? AND pm.user_id = ?`)
          .bind(projectId, input.acceptorId)
          .first<{ name: string }>(),
    getProjectAutonomy(projectId, db),
  ]);
  // A pending submission normally belongs to its submitter token and
  // acceptor. When either is gone (token revoked or expired, acceptor removed
  // from the project) nobody could ever resubmit, so let the submitter's
  // member take it over with another token or route it to a new acceptor.
  const pendingOwnership =
    previous?.status === 'pending'
      ? await db
          .prepare(
            `SELECT
              ${agentActiveSql('?', '?')} AS token_active,
              CASE WHEN ? IS NULL
                THEN EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)
                ELSE ${agentActiveSql('?', '?')} END AS acceptor_member`,
          )
          .bind(
            previous.submitter_token_id,
            projectId,
            Date.now(),
            previous.acceptor_agent_id,
            projectId,
            previous.acceptor_user_id,
            previous.acceptor_agent_id,
            projectId,
            Date.now(),
          )
          .first<{ token_active: number; acceptor_member: number }>()
      : null;
  if (!task) throw notFound();
  if (github && previous?.status === 'pending') return { released: false };
  if (task.status === 'shipped')
    throw new TaskSubmissionError(
      409,
      'task_already_accepted',
      '卡片已验收完成',
    );
  if (!reviewer)
    throw new TaskSubmissionError(
      400,
      'invalid_acceptor',
      '请指定项目里的验收人',
    );
  if (acceptorAgentId) {
    if (!agentsMayDecide(autonomy))
      throw new TaskSubmissionError(
        403,
        'requires_human_acceptor',
        '项目要求由人验收，请提交给成员',
      );
    if (acceptorAgentId === submitter.tokenId)
      throw new TaskSubmissionError(
        400,
        'invalid_acceptor',
        '不能验收自己的交付，请提交给另一个 Agent 或成员',
      );
  }
  const sameAcceptor = (row: SubmissionRow) =>
    row.acceptor_user_id === input.acceptorId &&
    (row.acceptor_agent_id ?? null) === acceptorAgentId;
  if (
    previous?.status === 'pending' &&
    !sameAcceptor(previous) &&
    pendingOwnership?.acceptor_member
  )
    throw submissionPendingError();
  const snapshot = JSON.parse(task.snapshot) as DeliveryInputs;
  if (
    snapshot.checks?.some(([, completed, evidence]) => !completed || !evidence)
  )
    throw new TaskSubmissionError(
      409,
      'delivery_checks_incomplete',
      '请先通过全部 Agent 和 CI 验收项并记录证据',
    );
  const evidence =
    input.evidence.length === 0 && previous?.status === 'pending'
      ? (JSON.parse(previous.evidence) as string[])
      : input.evidence;
  const pullRequests = await requiredPullRequestStatus(db, projectId, taskId);
  if (github && pullRequests?.unmerged) return { released: false };
  if (pullRequests?.inactive) throw inactivePullRequestsError();
  if (
    !snapshot.pullRequests.length &&
    !snapshot.attachments.length &&
    !snapshot.evidence.length &&
    !snapshot.checks?.length &&
    !evidence.length
  )
    throw new TaskSubmissionError(
      409,
      'delivery_evidence_required',
      '请提供交付证据、上传产物或关联交付 PR',
    );
  if (snapshot.pullRequests.some(([, , head]) => !head))
    throw new TaskSubmissionError(
      409,
      'delivery_head_unknown',
      '请重新关联 PR，获取当前提交版本后再提交验收',
    );
  const evidenceHash = await hashEvidence([
    evidence,
    snapshot.attachments,
    snapshot.evidence,
    ...(snapshot.checks ? [snapshot.checks] : []),
  ]);
  if (previous?.status === 'pending' && previous.snapshot === task.snapshot) {
    if (
      previous.evidence_hash === evidenceHash &&
      previous.submitter_token_id === submitter.tokenId &&
      sameAcceptor(previous)
    )
      return { released: false };
  }
  if (
    previous?.status === 'pending' &&
    (previous.submitter_user_id !== submitter.userId ||
      (previous.submitter_token_id &&
        previous.submitter_token_id !== submitter.tokenId &&
        pendingOwnership?.token_active))
  )
    throw submissionPendingError();

  const submissionId = crypto.randomUUID();
  const now = Math.max(Date.now(), Number(task.updated_at) + 1);
  const githubGuard = github
    ? `AND ${defaultAcceptorSql('tasks')} = ?
    AND (turn_reason IS NULL OR turn_reason <> 'awaiting_acceptance')
    AND COALESCE(turn_since, 0) <= ?
    AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.project_id = tasks.project_id AND e.dedupe_key = ?)
    AND NOT EXISTS (SELECT 1 FROM task_events e
      WHERE e.project_id = tasks.project_id AND e.task_id = tasks.id
        AND e.kind IN ('turn.changed', 'turn.rejected', 'submission.changes_requested')
        AND e.source IN ('user', 'agent') AND e.created_at >= ?)
    AND NOT EXISTS (SELECT 1 FROM github_automation_settings a WHERE a.project_id = tasks.project_id
      AND (a.completion_status IS NULL OR a.completion_status NOT IN ('submit', 'shipped')))
    AND EXISTS (SELECT 1 FROM github_task_links l JOIN github_project_repositories selected
      ON selected.project_id = l.project_id AND selected.repository_id = l.repository_id
      WHERE l.task_id = tasks.id AND l.project_id = tasks.project_id AND l.repository_id = ?
        AND l.kind = ? AND l.item_number = ? AND l.state = ?
        AND (l.kind <> 'pull_request' OR l.delivery_role = 'required')
        AND (l.kind <> 'issue' OR l.issue_updated_at IS ?))
    AND (? <> 'issue' OR NOT EXISTS (SELECT 1 FROM github_issue_publications p
      WHERE p.task_id = tasks.id AND p.project_id = tasks.project_id
        AND p.repository_id = ? AND p.issue_number = ? AND p.status = 'done'))
    AND NOT EXISTS (SELECT 1 FROM github_delivery_repositories pilot
      JOIN github_project_repositories selected ON selected.project_id = pilot.project_id AND selected.repository_id = pilot.repository_id
      WHERE pilot.project_id = tasks.project_id AND EXISTS (SELECT 1 FROM github_task_links pl
        WHERE pl.task_id = tasks.id AND pl.repository_id = pilot.repository_id AND pl.kind = 'pull_request' AND pl.delivery_role = 'required')
      AND (? = 'issue' OR NOT EXISTS (SELECT 1 FROM github_task_links pl
        JOIN github_delivery_default_merges m ON m.repository_id = pl.repository_id AND m.item_number = pl.item_number
        WHERE pl.task_id = tasks.id AND pl.repository_id = pilot.repository_id AND pl.kind = 'pull_request' AND pl.delivery_role = 'required')))`
    : '';
  const write = db
    .prepare(`UPDATE tasks SET status = 'building',
      position = CASE WHEN status = 'building' THEN position ELSE (
        SELECT COALESCE(MAX(b.position), -1) + 1 FROM tasks b WHERE b.project_id = tasks.project_id
          AND b.status = 'building' AND b.archived_at IS NULL) END,
      turn_kind = CASE WHEN ? IS NULL THEN 'member' ELSE 'agent' END, turn_user_id = ?, turn_token_id = ?,
      turn_reason = 'awaiting_acceptance',
      turn_note = ?, turn_since = CASE WHEN ${pendingSubmissionSql} THEN COALESCE(turn_since, ?) ELSE ? END,
      updated_at = ?
    WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ? AND status <> 'shipped'
      AND ? IS (SELECT s.id FROM task_submissions s WHERE s.task_id = tasks.id)
      AND ? = (SELECT snapshot FROM task_delivery_inputs WHERE task_id = tasks.id)
      AND ${github ? requiredPullRequestsMergedSql : requiredPullRequestsReviewableSql}
      AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM task_agent_claims
        WHERE task_id = tasks.id AND token_id <> ? AND lease_expires_at > ?))
      AND EXISTS (SELECT 1 FROM project_members WHERE project_id = tasks.project_id AND user_id = ?)
      AND EXISTS (SELECT 1 FROM project_members WHERE project_id = tasks.project_id AND user_id = ?)
      ${githubGuard}`)
    .bind(
      acceptorAgentId,
      input.acceptorId,
      acceptorAgentId,
      input.note,
      now,
      now,
      now,
      taskId,
      projectId,
      task.updated_at,
      previous?.id ?? null,
      task.snapshot,
      github ? null : submitter.tokenId,
      submitter.tokenId,
      Date.now(),
      input.acceptorId,
      submitter.userId,
      ...(github
        ? [
            input.acceptorId,
            github.occurredAt,
            github.dedupeKey,
            github.occurredAt,
            github.repositoryId,
            github.kind,
            github.number,
            github.kind === 'issue' ? 'closed' : 'merged',
            github.issueUpdatedAt ?? null,
            github.kind,
            github.repositoryId,
            github.number,
            github.kind,
          ]
        : []),
    );
  const releaseStatement = db
    .prepare(`DELETE FROM task_agent_claims
    WHERE task_id = ? AND project_id = ? AND token_id = ? AND ? = 1 AND ${eventExistsSql}`)
    .bind(
      taskId,
      projectId,
      submitter.tokenId,
      input.release ? 1 : 0,
      submissionId,
    );
  const [result, , , released] = await db.batch([
    write,
    prepareTaskActivityStatement(
      db,
      {
        id: submissionId,
        projectId,
        taskId,
        source: source.source,
        ...actor,
        kind: 'submission.submitted',
        summary: `${actor.actorName} 提交给 ${reviewer.name} 验收`,
        body: input.note,
        metadata: {
          submissionId,
          acceptorId: input.acceptorId,
          ...(acceptorAgentId ? { acceptorAgentId } : {}),
          pullRequests: snapshot.pullRequests,
          evidence,
          evidenceHash,
          previousSubmissionId: previous?.id ?? null,
          ...(github
            ? {
                github: {
                  repositoryId: github.repositoryId,
                  kind: github.kind,
                  number: github.number,
                },
              }
            : {}),
        },
        dedupeKey: github?.dedupeKey,
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
    db
      .prepare(`INSERT INTO task_submissions
      (task_id, project_id, id, submitter_user_id, submitter_token_id, acceptor_user_id, acceptor_agent_id, status, snapshot, evidence, evidence_hash, submitted_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ? WHERE ${eventExistsSql}
      ON CONFLICT(task_id) DO UPDATE SET id = excluded.id, submitter_user_id = excluded.submitter_user_id,
        submitter_token_id = excluded.submitter_token_id, acceptor_user_id = excluded.acceptor_user_id,
        acceptor_agent_id = excluded.acceptor_agent_id,
        status = excluded.status, snapshot = excluded.snapshot, evidence = excluded.evidence,
        evidence_hash = excluded.evidence_hash, submitted_at = excluded.submitted_at`)
      .bind(
        taskId,
        projectId,
        submissionId,
        submitter.userId,
        submitter.tokenId,
        input.acceptorId,
        acceptorAgentId,
        task.snapshot,
        JSON.stringify(evidence),
        evidenceHash,
        now,
        submissionId,
      ),
    releaseStatement,
    db
      .prepare(
        `UPDATE projects SET updated_at = ? WHERE id = ? AND ${eventExistsSql}`,
      )
      .bind(now, projectId, submissionId),
    ...(github
      ? []
      : [
          db
            .prepare(`UPDATE task_mentions SET resolved_at = ? WHERE project_id = ? AND task_id = ? AND target_user_id = ?
      AND target_kind = 'agent' AND (target_token_id IS NULL OR target_token_id = ?) AND resolved_at IS NULL AND ${eventExistsSql}`)
            .bind(
              now,
              projectId,
              taskId,
              submitter.userId,
              submitter.tokenId,
              submissionId,
            ),
        ]),
    // An agent acceptor finds the delivery in its /next queue.
    ...(acceptorAgentId
      ? []
      : [
          enqueue(
            db,
            submissionId,
            reviewNotification(
              task,
              projectId,
              actor.actorName,
              { userId: input.acceptorId, name: reviewer.name },
              'turn.changed',
              '待验收',
              input.note,
              submitter.userId,
              github ? undefined : submitter.userId,
            ),
          ),
        ]),
  ]);
  if (!result?.meta.changes) {
    if (github) {
      const currentTask = await getReviewTask(db, projectId, taskId);
      if (
        !currentTask ||
        (currentTask.updated_at === task.updated_at &&
          currentTask.snapshot === task.snapshot)
      )
        return { released: false };
    }
    const current = await getSubmission(db, projectId, taskId);
    if (
      current?.status === 'pending' &&
      current.snapshot === task.snapshot &&
      current.evidence_hash === evidenceHash &&
      sameAcceptor(current) &&
      current.submitter_token_id === submitter.tokenId
    )
      return { released: false };
    throw conflict();
  }
  await dispatchTaskEventNotifications();
  return { released: Boolean(released?.meta.changes) };
}

export async function addTaskDeliveryEvidence(input: {
  projectId: string;
  taskId: string;
  actor: CollabActor;
  evidence: string;
}) {
  const db = database();
  const now = Date.now();
  const { projectId, taskId, evidence } = input;
  const eventId = crypto.randomUUID();
  const [result] = await db.batch([
    db
      .prepare(`INSERT INTO task_delivery_evidence (task_id, value) SELECT ?, ? WHERE EXISTS (
      SELECT 1 FROM tasks WHERE id = ? AND project_id = ? AND archived_at IS NULL)
      AND EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)
      ON CONFLICT(task_id, value) DO NOTHING`)
      .bind(taskId, evidence, taskId, projectId, projectId, input.actor.userId),
    prepareTaskActivityStatement(
      db,
      {
        id: eventId,
        projectId,
        taskId,
        source: 'agent',
        ...submissionActor(input.actor),
        kind: 'submission.evidence_added',
        summary: '补充了交付证据',
        body: evidence,
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  ]);
  return { added: Boolean(result?.meta.changes) };
}

type Review = {
  submission: SubmissionRow;
  task: ReviewTask;
  actor: TaskActivityActor;
  takeover: boolean;
  reviewerUserId: string;
  /**
   * The reviewer accepts a stale delivery as it is now: the submission's
   * snapshot moves to `to` in the same write, only if it is still `from`.
   */
  refresh?: { from: string | null; to: string; changes: string[] };
};

export async function prepareTaskReview(
  db: D1Database,
  projectId: string,
  taskId: string,
  actor: TaskActivityActor | undefined,
  decision: 'approve' | 'request_changes',
  required = false,
  expectedSubmissionId?: string,
  acceptCurrentVersion?: string,
): Promise<Review | null> {
  // Read independent blockers together. The write still rechecks them against
  // the current delivery, reviewer, and revision inside the transaction.
  const [submission, readiness] = await Promise.all([
    getSubmission(db, projectId, taskId),
    decision === 'approve'
      ? db
          .prepare(`SELECT
          NOT (${childTasksCompleteSql}) AS open_children,
          NOT (${stageCompleteSql}) AS open_stages,
          NOT (${requiredPullRequestsReviewableSql}) AS inactive_prs,
          ${uncheckedTypedCriterionSql} AS incomplete_typed,
          NOT (${checklistCompleteSql}) AS incomplete
          FROM tasks WHERE id = ? AND project_id = ?`)
          .bind(taskId, projectId)
          .first<{
            open_children: number;
            open_stages: number;
            inactive_prs: number;
            incomplete_typed: number;
            incomplete: number;
          }>()
      : null,
  ]);
  if (readiness?.open_children)
    throw new TaskSubmissionError(
      409,
      'subtasks_incomplete',
      '请先完成全部子任务，再验收整张功能卡',
    );
  if (readiness?.open_stages)
    throw new TaskSubmissionError(
      409,
      'stage_reviews_incomplete',
      '请先通过全部必需阶段的当前版本，再完成整卡',
    );
  if (expectedSubmissionId && submission?.id !== expectedSubmissionId)
    throw conflict();
  if (submission?.status !== 'pending') {
    if (acceptCurrentVersion !== undefined) throw staleError();
    if (decision === 'approve' && submission)
      throw new TaskSubmissionError(
        409,
        'requires_new_submission',
        '请重新提交交付后再验收',
      );
    if (required)
      throw new TaskSubmissionError(
        409,
        'no_pending_submission',
        '卡片没有待验收的提交',
      );
    if (readiness?.inactive_prs) throw inactivePullRequestsError();
    if (readiness?.incomplete_typed)
      throw new TaskSubmissionError(
        409,
        'acceptance_incomplete',
        '请先完成全部指定验证人的验收项',
      );
    return null;
  }
  const reviewerUserId = actor
    ? await approvalPrincipal(
        db,
        projectId,
        actor.actorId,
        actor.source === 'agent',
        actor.credentialId,
      )
    : null;
  if (
    !actor ||
    !reviewerUserId ||
    !(await mayDecideSubmission(db, projectId, actor, reviewerUserId))
  )
    throw new TaskSubmissionError(
      403,
      'requires_designated_acceptor',
      '请由当前项目成员或其有写权限的 Agent 处理',
    );
  const task = await getReviewTask(db, projectId, taskId);
  if (!task) throw notFound();
  let refresh: Review['refresh'];
  if (decision === 'approve') {
    const snapshotChanged =
      submission.snapshot !== null && task.snapshot !== submission.snapshot;
    if (
      !submission.version_matches ||
      snapshotChanged ||
      acceptCurrentVersion !== undefined
    ) {
      // An explicit version applies only to the changed snapshot it names.
      if (!submission.issue_matches || acceptCurrentVersion === undefined)
        throw staleError();
      if (
        !snapshotChanged ||
        deliveryVersion(submission.id, task.snapshot) !== acceptCurrentVersion
      )
        throw staleError('交付版本已变化，请查看最新内容后再验收');
      refresh = {
        from: submission.snapshot,
        to: task.snapshot,
        changes: describeDeliveryChanges(submission.snapshot, task.snapshot),
      };
    }
    if (readiness?.inactive_prs) throw inactivePullRequestsError();
    if (readiness?.incomplete)
      throw new TaskSubmissionError(
        409,
        'acceptance_incomplete',
        '请先完成全部验收项',
      );
  }
  return {
    submission,
    actor,
    task,
    reviewerUserId,
    takeover:
      actor.source !== 'system' &&
      reviewerUserId !== submission.acceptor_user_id &&
      actor.actorId !== submission.acceptor_agent_id,
    ...(refresh ? { refresh } : {}),
  };
}

/**
 * Brackets an approval of a stale delivery accepted as it is now. The first
 * statement moves the submission to the version the reviewer saw (only if it
 * is unchanged on both sides); the last restores it if the approval did not
 * go through, so a failed attempt never quietly refreshes a delivery.
 */
export function refreshStatements(db: D1Database, review: Review) {
  const { refresh, submission, task } = review;
  if (!refresh) return null;
  return {
    before: db
      .prepare(
        `UPDATE task_submissions SET snapshot = ?
         WHERE task_id = ? AND id = ? AND status = 'pending' AND snapshot IS ?
           AND (SELECT snapshot FROM task_delivery_inputs WHERE task_id = ?) = ?`,
      )
      .bind(
        refresh.to,
        task.id,
        submission.id,
        refresh.from,
        task.id,
        refresh.to,
      ),
    after: db
      .prepare(
        `UPDATE task_submissions SET snapshot = ?
         WHERE task_id = ? AND id = ? AND status = 'pending' AND snapshot IS ?`,
      )
      .bind(refresh.from, task.id, submission.id, refresh.to),
  };
}

/**
 * Any current project member may decide a pending delivery. Explicit Agent decisions use their sponsor's
 * member authority in every project mode, while retaining Agent audit identity.
 * Automatic system acceptance remains limited to autonomous projects.
 */
async function mayDecideSubmission(
  db: D1Database,
  projectId: string,
  actor: TaskActivityActor,
  reviewerUserId: string,
) {
  if (actor.source === 'system')
    return (await getProjectAutonomy(projectId, db)) === 'autonomous';
  const member = await db
    .prepare(
      'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
    )
    .bind(projectId, reviewerUserId)
    .first<{ role: string }>();
  return Boolean(member);
}

/** Binds reviewerValues(actor, submissionId). */
function reviewerSql(fresh: boolean, pinnedSnapshot?: string) {
  return `EXISTS (SELECT 1 FROM task_submissions s
    LEFT JOIN project_members pm ON pm.project_id = s.project_id AND pm.user_id = ?
    WHERE s.task_id = tasks.id AND s.id = ? AND s.status = 'pending'
      AND ((? = 'system' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = s.project_id AND p.autonomy = 'autonomous'))
        OR (? IN ('user','agent') AND pm.user_id IS NOT NULL))
      ${fresh ? `AND (${versionMatchesSql}) AND (${checklistCompleteSql})` : ''}
      ${pinnedSnapshot === undefined ? '' : 'AND s.snapshot = ?'})`;
}

function reviewerValues(
  actor: TaskActivityActor,
  submissionId: string,
  reviewerUserId: string,
) {
  const source = actor.source ?? 'user';
  return [reviewerUserId, submissionId, source, source];
}

export function statusReviewGuard(status: ColumnId, review: Review | null) {
  if (status === 'building') return { sql: '1', values: [] };
  if (status === 'shipped' && review) {
    const pinnedSnapshot = review.refresh?.to;
    const guard = approvalActorGuard(
      review.submission.project_id,
      review.actor.actorId,
      review.reviewerUserId,
      review.actor.source === 'agent',
      review.actor.credentialId,
    );
    return {
      sql: `${reviewerSql(true, pinnedSnapshot)} AND ${requiredPullRequestsReviewableSql} AND ${childrenCompleteSql} AND (${guard.sql})`,
      values: [
        ...reviewerValues(
          review.actor,
          review.submission.id,
          review.reviewerUserId,
        ),
        ...(pinnedSnapshot === undefined ? [] : [pinnedSnapshot]),
        ...guard.values,
      ],
    };
  }
  return {
    sql: `(status = ? OR (NOT ${status === 'shipped' ? `${anySubmissionSql} AND NOT ${uncheckedTypedCriterionSql} AND ${requiredPullRequestsReviewableSql} AND ${childrenCompleteSql}` : pendingSubmissionSql}))`,
    values: [status],
  };
}

type ReturnRecipient = { userId: string; name: string; tokenId: string | null };

async function getReturnRecipient(db: D1Database, review: Review) {
  const { task, submission, actor } = review;
  return db
    .prepare(`SELECT u.id AS userId, COALESCE(a.name, u.name) AS name, a.id AS tokenId
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
    JOIN project_members pm ON pm.project_id = t.project_id
    JOIN users u ON u.id = pm.user_id
    LEFT JOIN agents a ON a.id = ? AND u.id = ? AND a.sponsor_user_id = u.id
      AND ${agentActiveSql('a.id', 't.project_id')}
    WHERE t.id = ? AND t.project_id = ? AND u.id IN (?, t.owner_id, p.owner_id, ?)
    ORDER BY u.id = ? DESC, u.id = t.owner_id DESC, u.id = p.owner_id DESC LIMIT 1`)
    .bind(
      submission.submitter_token_id,
      submission.submitter_user_id,
      Date.now(),
      task.id,
      submission.project_id,
      submission.submitter_user_id,
      actor.actorId,
      submission.submitter_user_id,
    )
    .first<ReturnRecipient>();
}

export function finalizeTaskReview(
  db: D1Database,
  review: Review,
  now: number,
  options?: {
    returned?: { reason: string; recipient: ReturnRecipient };
    approval?: TaskApprovalDetails;
  },
) {
  const { task, submission, actor, takeover } = review;
  const projectId = submission.project_id;
  const eventId = crypto.randomUUID();
  const { returned, approval } = options ?? {};
  const reason = returned?.reason;
  return [
    prepareTaskActivityStatement(
      db,
      {
        id: eventId,
        projectId,
        taskId: task.id,
        source: 'user',
        ...actor,
        kind: returned ? 'submission.changes_requested' : 'submission.accepted',
        summary: `${actor.actorName} ${takeover ? '接管验收并' : ''}${returned ? '退回了交付' : review.refresh ? '按当前内容通过了验收' : '通过了验收'}`,
        body: returned
          ? reason
          : approval?.note ||
            (review.refresh
              ? `交付在提交后有变化：${review.refresh.changes.join('；')}`
              : null),
        metadata: {
          submissionId: submission.id,
          takeover,
          reviewerUserId: review.reviewerUserId,
          ...(actor.source === 'agent'
            ? { credentialId: actor.credentialId }
            : {}),
          ...(returned ? { returnedToUserId: returned.recipient.userId } : {}),
          ...(!returned && approval?.evidence?.length
            ? { approvalEvidence: approval.evidence }
            : {}),
          ...(!returned && review.refresh
            ? {
                acceptedCurrentVersion: true,
                deliveryChanges: review.refresh.changes,
              }
            : {}),
        },
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
    db
      .prepare(`UPDATE task_submissions SET status = ?
      WHERE task_id = ? AND id = ? AND ${eventExistsSql}`)
      .bind(
        returned ? 'returned' : 'accepted',
        task.id,
        submission.id,
        eventId,
      ),
    db
      .prepare(`UPDATE tasks SET turn_kind = CASE WHEN ? = 1 AND ${agentActiveSql('?', 'tasks.project_id')} THEN 'agent'
        WHEN ? = 1 THEN 'member' END,
      turn_user_id = ?, turn_token_id = CASE WHEN ? = 1 AND ${agentActiveSql('?', 'tasks.project_id')} THEN ? END,
      turn_reason = ?, turn_note = ?, turn_since = ?
      WHERE id = ? AND ${eventExistsSql}`)
      .bind(
        returned ? 1 : 0,
        returned?.recipient.tokenId ?? null,
        now,
        returned ? 1 : 0,
        returned?.recipient.userId ?? null,
        returned ? 1 : 0,
        returned?.recipient.tokenId ?? null,
        now,
        returned?.recipient.tokenId ?? null,
        returned ? 'developing' : null,
        reason ?? null,
        returned ? now : null,
        task.id,
        eventId,
      ),
    ...(returned
      ? [
          enqueue(
            db,
            eventId,
            reviewNotification(
              task,
              projectId,
              actor.actorName,
              returned.recipient,
              'turn.rejected',
              null,
              returned.reason,
              actor.actorId,
              review.reviewerUserId,
            ),
          ),
        ]
      : []),
  ];
}

export async function requestTaskChanges(
  projectId: string,
  taskId: string,
  actor: TaskActivityActor,
  expectedUpdatedAt: number,
  reason: string,
  expectedSubmissionId?: string,
) {
  const db = database();
  const review = await prepareTaskReview(
    db,
    projectId,
    taskId,
    actor,
    'request_changes',
    true,
    expectedSubmissionId,
  );
  if (!review) throw conflict();
  const recipient = await getReturnRecipient(db, review);
  if (!recipient) throw conflict();
  const now = Math.max(Date.now(), review.task.updated_at + 1);
  const guard = approvalActorGuard(
    projectId,
    actor.actorId,
    review.reviewerUserId,
    actor.source === 'agent',
    actor.credentialId,
  );
  const [result] = await db.batch([
    db
      .prepare(`UPDATE tasks SET updated_at = ? WHERE id = ? AND project_id = ? AND archived_at IS NULL
      AND updated_at = ? AND status = 'building' AND ${reviewerSql(false)} AND (${guard.sql})
      AND EXISTS (SELECT 1 FROM project_members WHERE project_id = tasks.project_id AND user_id = ?)`)
      .bind(
        now,
        taskId,
        projectId,
        expectedUpdatedAt,
        ...reviewerValues(actor, review.submission.id, review.reviewerUserId),
        ...guard.values,
        recipient.userId,
      ),
    ...finalizeTaskReview(db, review, now, { returned: { reason, recipient } }),
  ]);
  if (!result?.meta.changes) throw conflict();
  await dispatchTaskEventNotifications();
}

async function queueStaleSubmissions(now: number) {
  const db = database();
  const rows = await db
    .prepare(`SELECT s.*, t.title, t.task_number, p.slug AS project_slug,
      COALESCE(a.name, u.name) AS recipient_name
    FROM task_submissions s
    JOIN tasks t ON t.id = s.task_id
    JOIN projects p ON p.id = s.project_id
    JOIN users u ON u.id = s.submitter_user_id
    LEFT JOIN agents a ON a.id = s.submitter_token_id
    WHERE s.status = 'pending' AND t.archived_at IS NULL AND NOT (${versionMatchesSql})
      AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.id = 'stale:' || s.id)
    ORDER BY s.submitted_at LIMIT 30`)
    .all<
      SubmissionRow & {
        title: string;
        task_number: number | null;
        project_slug: string;
        recipient_name: string;
      }
    >();
  for (const row of rows.results) {
    const eventId = `stale:${row.id}`;
    const note = '交付内容已变化，请核对证据和 PR 版本后重新提交验收';
    await db.batch([
      db
        .prepare(`INSERT OR IGNORE INTO task_events
        (id, project_id, task_id, source, kind, actor_name, summary, body, metadata, created_at, correlation_id)
        SELECT ?, s.project_id, s.task_id, 'system', 'submission.stale', 'Kanby', '交付已变化', ?, ?, ?, s.id
        FROM task_submissions s JOIN tasks t ON t.id = s.task_id
        WHERE s.task_id = ? AND s.id = ? AND s.status = 'pending' AND t.archived_at IS NULL
          AND NOT (${versionMatchesSql})`)
        .bind(
          eventId,
          note,
          JSON.stringify({ submissionId: row.id }),
          now,
          row.task_id,
          row.id,
        ),
      db
        .prepare(`INSERT INTO task_mentions
        (id, project_id, task_id, event_id, target_user_id, target_token_id, target_kind, created_by, created_at)
        SELECT ?, s.project_id, s.task_id, ?, s.submitter_user_id, s.submitter_token_id,
          CASE WHEN s.submitter_token_id IS NULL THEN 'member' ELSE 'agent' END,
          'system', ? FROM task_submissions s
        WHERE s.task_id = ? AND s.id = ? AND changes() > 0`)
        .bind(eventId, eventId, now, row.task_id, row.id),
      prepareTaskEventNotification(
        db,
        eventId,
        reviewNotification(
          { ...row, id: row.task_id },
          row.project_id,
          'Kanby',
          { userId: row.submitter_user_id, name: row.recipient_name },
          'submission.stale',
          null,
          note,
        ),
        {
          submission: true,
          availableAt: now,
          onlyIfPreviousStatementChanged: true,
        },
      ),
    ]);
  }
}

async function eligibleSubmissionRecipients(
  db: D1Database,
  eventId: string,
  payload: TaskNotification,
) {
  const permitted = await db
    .prepare(`SELECT 1 FROM project_members pm
      JOIN tasks t ON t.project_id = pm.project_id
      JOIN task_submissions s ON s.task_id = t.id
      JOIN task_events e ON e.id = ? AND e.task_id = t.id
      WHERE pm.project_id = ? AND pm.user_id = ? AND t.id = ? AND t.archived_at IS NULL
        AND s.id = json_extract(e.metadata, '$.submissionId')
        AND s.status = CASE WHEN e.kind = 'submission.changes_requested' THEN 'returned' ELSE 'pending' END
        AND (e.kind <> 'submission.submitted' OR
          (t.turn_user_id = pm.user_id AND t.turn_reason = 'awaiting_acceptance'))
        AND (e.kind <> 'submission.changes_requested' OR
          (t.turn_user_id = pm.user_id AND t.turn_reason = 'developing' AND t.turn_since = e.created_at))
        AND (e.kind <> 'submission.stale' OR NOT (${versionMatchesSql}))`)
    .bind(
      eventId,
      payload.projectId,
      payload.recipients[0]?.userId,
      payload.taskId,
    )
    .first();
  return permitted ? payload.recipients : [];
}

export async function runTaskSubmissionNotifications(
  options: { scan?: boolean } = {},
) {
  if (recoverySnapshot()) return;
  if (options.scan) await queueStaleSubmissions(Date.now());
  await runTaskEventOutbox(eligibleSubmissionRecipients);
}

export async function dispatchTaskEventNotifications() {
  const work = runTaskSubmissionNotifications().catch(() =>
    console.error('Kanby task event notification dispatch failed'),
  );
  const runtime = await import('cloudflare:workers');
  if (typeof runtime.waitUntil === 'function') {
    try {
      runtime.waitUntil(work);
      return;
    } catch {
      // Local invocation without a Worker execution context.
    }
  }
  await work;
}

/**
 * Takes back a pending delivery so its agent can keep working: the card
 * stays in building and the turn returns to the submitting agent.
 */
export async function withdrawSubmission(input: {
  projectId: string;
  taskId: string;
  actor: CollabActor;
  reason: string | null;
}) {
  const { projectId, taskId, actor } = input;
  const db = database();
  const [submission, task] = await Promise.all([
    getSubmission(db, projectId, taskId),
    getReviewTask(db, projectId, taskId),
  ]);
  if (!task) throw notFound();
  if (submission?.status !== 'pending')
    throw new TaskSubmissionError(
      409,
      'no_pending_submission',
      '卡片没有待验收的提交',
    );
  if (
    actor.source !== 'agent' ||
    submission.submitter_token_id !== actor.tokenId
  )
    throw new TaskSubmissionError(
      403,
      'requires_submitter',
      '只有提交这份交付的 Agent 可以撤回',
    );
  const now = Math.max(Date.now(), Number(task.updated_at) + 1);
  const eventId = crypto.randomUUID();
  const [result] = await db.batch([
    db
      .prepare(`UPDATE tasks SET turn_kind = 'agent', turn_user_id = ?, turn_token_id = ?,
        turn_reason = 'developing', turn_note = ?, turn_since = ?, updated_at = ?
      WHERE id = ? AND project_id = ? AND archived_at IS NULL AND updated_at = ?
        AND EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = tasks.id
          AND s.id = ? AND s.status = 'pending')`)
      .bind(
        actor.userId,
        actor.tokenId,
        input.reason,
        now,
        now,
        taskId,
        projectId,
        task.updated_at,
        submission.id,
      ),
    prepareTaskActivityStatement(
      db,
      {
        id: eventId,
        projectId,
        taskId,
        source: 'agent',
        ...submissionActor(actor),
        kind: 'submission.withdrawn',
        summary: `${submissionActor(actor).actorName} 撤回了交付`,
        body: input.reason,
        metadata: { submissionId: submission.id },
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
    db
      .prepare(
        `UPDATE task_submissions SET status = 'returned' WHERE task_id = ? AND id = ? AND ${eventExistsSql}`,
      )
      .bind(taskId, submission.id, eventId),
    db
      .prepare(
        `UPDATE projects SET updated_at = ? WHERE id = ? AND ${eventExistsSql}`,
      )
      .bind(now, projectId, eventId),
  ]);
  if (!result?.meta.changes) throw conflict();
}
