import { approvalPrincipal, approvalActorGuard } from '@/lib/review-actor';
import { database } from '@/lib/db';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import { prepareTaskEventNotification } from '@/lib/task-event-outbox';
import { TaskSubmissionError } from '@/lib/task-submissions';
import {
  stageCommandSchema,
  type StageReview,
  type StagePlan,
} from '@/lib/stage-review-schema';
import {
  stageSnapshotSql,
  stageInputsExistSql,
  stageChecksCompleteSql,
} from '@/lib/stage-review-snapshot';

export type StageActor = {
  kind: 'human' | 'agent';
  userId: string;
  actorId: string;
  name: string;
};
type Row = {
  id: string;
  task_id: string;
  project_id: string;
  plan: string;
  initial_plan: string;
  snapshot: string;
  current_snapshot: string;
  status: 'pending' | 'accepted' | 'returned';
  revision: number;
  submitted_at: number;
  note: string | null;
  submitter_id: string;
  submitter_kind: 'human' | 'agent';
  submitter_user_id: string;
  reviewer_id: string;
  inputs_valid: number;
  checks_complete: number;
};
const select = `SELECT r.*, (${stageSnapshotSql}) AS current_snapshot, (${stageInputsExistSql}) AS inputs_valid, (${stageChecksCompleteSql}) AS checks_complete FROM task_stage_reviews r`;
function present(row: Row): StageReview {
  return {
    ...(JSON.parse(row.plan) as StagePlan),
    id: row.id,
    taskId: row.task_id,
    revision: row.revision,
    status: row.status,
    state:
      row.status !== 'returned' &&
      (row.snapshot !== row.current_snapshot ||
        !row.inputs_valid ||
        (row.status === 'accepted' && !row.checks_complete))
        ? 'stale'
        : row.status,
    submittedAt: row.submitted_at,
    note: row.note,
    submitterId: row.submitter_id,
    submitterUserId: row.submitter_user_id,
    submitterKind: row.submitter_kind,
  };
}
export async function listStageReviews(projectId: string, taskId: string) {
  const rows = await database()
    .prepare(
      `${select} WHERE r.project_id = ? AND r.task_id = ? ORDER BY r.submitted_at DESC, r.id LIMIT 100`,
    )
    .bind(projectId, taskId)
    .all<Row>();
  return rows.results.map(present);
}
function fail(status: number, code: string, message: string): never {
  throw new TaskSubmissionError(status, code, message);
}
const liveTask = `EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id AND t.project_id = r.project_id AND t.archived_at IS NULL AND t.status <> 'shipped')`;
const member = `EXISTS (SELECT 1 FROM project_members WHERE project_id = r.project_id AND user_id = ?)`;
const reviewer = `EXISTS (SELECT 1 FROM project_members WHERE project_id = r.project_id AND user_id = r.reviewer_id)`;
const decisionPermission = `EXISTS (SELECT 1 FROM project_members WHERE project_id = r.project_id AND user_id = ? AND (? = r.reviewer_id OR role = 'owner'))`;

export async function runStageReview(
  projectId: string,
  actor: StageActor,
  raw: unknown,
): Promise<StageReview> {
  const input = stageCommandSchema.parse(raw);
  const db = database();
  const membership = await db
    .prepare(
      'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
    )
    .bind(projectId, actor.userId)
    .first<{ role: string }>();
  if (!membership) fail(403, 'forbidden', '没有项目权限');
  const previous = await db
    .prepare(`${select} WHERE r.id = ? AND r.project_id = ? AND r.task_id = ?`)
    .bind(input.id, projectId, input.taskId)
    .first<Row>();
  const now = Date.now();
  const eventId = crypto.randomUUID();
  const writes: D1PreparedStatement[] = [];
  let plan: StagePlan;
  let snapshot: string;
  let version: number;
  let recipient: string;
  const original =
    previous?.submitter_kind === actor.kind &&
    previous.submitter_id === actor.actorId;
  const canReview =
    actor.kind === 'human' &&
    (membership.role === 'owner' || previous?.reviewer_id === actor.userId);
  const principal =
    input.action === 'approve'
      ? await approvalPrincipal(
          db,
          projectId,
          actor.actorId,
          actor.kind === 'agent',
        )
      : null;
  const canApprove =
    principal === actor.userId &&
    (membership.role === 'owner' || previous?.reviewer_id === principal);
  const approvalGuard =
    input.action === 'approve' && principal
      ? approvalActorGuard(
          projectId,
          actor.actorId,
          principal,
          actor.kind === 'agent',
        )
      : { sql: '1', values: [] as string[] };
  let conversion: {
    submitter_user_id: string;
    submitter_token_id: string | null;
    acceptor_user_id: string;
    id: string;
  } | null = null;
  if (input.action === 'create') {
    const {
      title,
      scope,
      reviewerId,
      acceptanceIds,
      pullRequests,
      evidence,
      required,
    } = input;
    plan = {
      title,
      scope,
      reviewerId,
      acceptanceIds,
      pullRequests,
      evidence,
      required,
    };
    const initialPlan = JSON.stringify({
      ...plan,
      convertSubmissionId: input.convertSubmissionId ?? null,
    });
    if (previous) {
      if (original && previous.initial_plan === initialPlan)
        return present(previous);
      fail(
        409,
        'review_id_conflict',
        '请求编号已使用，请读取原请求或使用新的编号',
      );
    }
    if (input.convertSubmissionId) {
      conversion = await db
        .prepare(
          "SELECT * FROM task_submissions WHERE task_id = ? AND project_id = ? AND id = ? AND status = 'pending'",
        )
        .bind(input.taskId, projectId, input.convertSubmissionId)
        .first();
      if (!conversion)
        fail(409, 'submission_changed', '整卡提交已变化，请刷新');
      if (
        !(actor.kind === 'agent'
          ? conversion.submitter_token_id === actor.actorId
          : membership.role === 'owner' ||
            conversion.acceptor_user_id === actor.userId)
      )
        fail(
          403,
          'requires_submitter_or_reviewer',
          '请由原提交 Agent、指定验收人或项目负责人转换',
        );
    }
    const candidate = await db
      .prepare(
        `SELECT (${stageSnapshotSql}) AS snapshot, (${stageInputsExistSql}) AS valid FROM (SELECT ? AS plan, ? AS task_id, ? AS project_id) r`,
      )
      .bind(JSON.stringify(plan), input.taskId, projectId)
      .first<{ snapshot: string; valid: number }>();
    if (!candidate?.valid)
      fail(
        409,
        'invalid_stage_scope',
        '请选择卡上已有的清单和具有明确版本的有效 PR',
      );
    snapshot = candidate.snapshot;
    version = 1;
    recipient = reviewerId;
    writes.push(
      db
        .prepare(`INSERT INTO task_stage_reviews (id, project_id, task_id, submitter_kind, submitter_id, submitter_user_id, reviewer_id, plan, initial_plan, snapshot, status, revision, submitted_at, updated_at)
      SELECT ?, r.project_id, r.task_id, ?, ?, ?, r.reviewer_id, r.plan, ?, ?, 'pending', 1, ?, ? FROM (SELECT ? AS project_id, ? AS task_id, ? AS reviewer_id, ? AS plan) r
      WHERE ${liveTask} AND ${member} AND ${reviewer} AND (${stageSnapshotSql}) = ?
      AND (SELECT COUNT(*) FROM task_stage_reviews WHERE task_id = r.task_id) < 100
      AND (? = 'human' OR NOT EXISTS (SELECT 1 FROM task_agent_claims WHERE task_id = r.task_id AND token_id <> ? AND lease_expires_at > ?))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = r.task_id AND s.id = ? AND s.status = 'pending'
        AND ((? = 'agent' AND s.submitter_token_id = ?) OR (? = 'human' AND (s.acceptor_user_id = ? OR EXISTS (SELECT 1 FROM project_members WHERE project_id = r.project_id AND user_id = ? AND role = 'owner')))))) ON CONFLICT(id) DO NOTHING`)
        .bind(
          input.id,
          actor.kind,
          actor.actorId,
          actor.userId,
          initialPlan,
          snapshot,
          now,
          now,
          projectId,
          input.taskId,
          reviewerId,
          JSON.stringify(plan),
          actor.userId,
          snapshot,
          actor.kind,
          actor.actorId,
          now,
          input.convertSubmissionId ?? null,
          input.convertSubmissionId ?? null,
          actor.kind,
          actor.actorId,
          actor.kind,
          actor.userId,
          actor.userId,
        ),
    );
  } else {
    if (!previous) fail(404, 'not_found', '阶段验收不存在');
    if (previous.revision !== input.revision)
      fail(409, 'review_conflict', '验收请求已变化，请刷新');
    plan = JSON.parse(previous.plan) as StagePlan;
    snapshot = previous.current_snapshot;
    version = previous.revision + 1;
    if (input.action === 'resubmit') {
      if (!original && !canReview)
        fail(
          403,
          'requires_submitter_or_reviewer',
          '请由原提交者、验收人或负责人重新提交',
        );
      if (previous.status === 'accepted' && present(previous).state !== 'stale')
        fail(409, 'already_accepted', '当前版本已经验收通过');
      if (!previous.inputs_valid)
        fail(
          409,
          'invalid_stage_scope',
          '所选交付内容缺失或 PR 不可验收，请恢复关联后重试',
        );
      plan.evidence = input.evidence;
      recipient = previous.reviewer_id;
    } else if (input.action === 'waive') {
      // A required stage whose inputs were deleted, split away or closed can
      // never be approved again; the reviewer or owner may stop requiring it.
      if (!canReview)
        fail(
          403,
          'requires_designated_acceptor',
          '请由指定验收人或项目负责人豁免，Agent 不能豁免',
        );
      if (!plan.required) fail(409, 'not_required', '本阶段已不是必需验收');
      if (present(previous).state === 'accepted')
        fail(409, 'already_accepted', '当前版本已经验收通过');
      plan.required = false;
      recipient = previous.submitter_user_id;
    } else {
      if (input.action === 'approve' ? !canApprove : !canReview)
        fail(
          403,
          'requires_designated_acceptor',
          '请由指定验收人、项目负责人或其 Agent 批准验收',
        );
      if (previous.status !== 'pending')
        fail(409, 'not_pending', '请重新提交后再验收');
      if (input.action === 'approve' && present(previous).state === 'stale')
        fail(409, 'stage_stale', '本阶段交付已变化，请重新提交');
      if (input.action === 'approve' && !previous.checks_complete)
        fail(409, 'stage_checks_incomplete', '请先完成本阶段所选清单');
      recipient = previous.submitter_user_id;
    }
    const permission =
      input.action === 'resubmit' && original
        ? `r.submitter_kind = ? AND r.submitter_id = ?`
        : decisionPermission;
    writes.push(
      db
        .prepare(`UPDATE task_stage_reviews AS r SET plan = ?, snapshot = ?, status = ?, revision = ?, note = ?, updated_at = ?, submitted_at = CASE WHEN ? = 'resubmit' AND status = 'returned' THEN ? ELSE submitted_at END
      WHERE r.id = ? AND r.project_id = ? AND r.task_id = ? AND r.revision = ? AND ${liveTask} AND ${member} AND (${reviewer} OR EXISTS (SELECT 1 FROM project_members WHERE project_id = r.project_id AND user_id = ? AND role = 'owner')) AND (${permission})
      AND (${stageSnapshotSql}) = ?
      ${input.action === 'approve' ? `AND (${stageInputsExistSql}) AND (${stageChecksCompleteSql}) AND r.snapshot = (${stageSnapshotSql}) AND r.status = 'pending'` : ''} AND (${approvalGuard.sql})`)
        .bind(
          JSON.stringify(plan),
          input.action === 'request_changes' || input.action === 'waive'
            ? previous.snapshot
            : snapshot,
          input.action === 'resubmit'
            ? 'pending'
            : input.action === 'approve'
              ? 'accepted'
              : input.action === 'waive'
                ? previous.status
                : 'returned',
          version,
          input.action === 'resubmit' ? null : input.note,
          now,
          input.action,
          now,
          input.id,
          projectId,
          input.taskId,
          input.revision,
          actor.userId,
          actor.kind === 'human' || input.action === 'approve'
            ? actor.userId
            : '',
          ...(input.action === 'resubmit' && original
            ? [actor.kind, actor.actorId]
            : [actor.userId, actor.userId]),
          snapshot,
          ...approvalGuard.values,
        ),
    );
  }
  const actionLabel = {
    create: '发起阶段验收',
    resubmit: '重新提交阶段验收',
    approve: '通过阶段验收',
    request_changes: '要求修改阶段交付',
    waive: '豁免阶段验收',
  }[input.action];
  writes.push(
    prepareTaskActivityStatement(
      db,
      {
        id: eventId,
        projectId,
        taskId: input.taskId,
        source: actor.kind === 'agent' ? 'agent' : 'user',
        actorId: actor.actorId,
        actorName: actor.name,
        kind: `stage.${input.action}`,
        summary: `${actor.name} ${actionLabel}：${plan.title}`,
        body: 'note' in input ? input.note : plan.scope,
        metadata: {
          reviewId: input.id,
          ...(input.action === 'approve' ? { reviewerUserId: principal } : {}),
          revision: version,
          plan,
          snapshot,
          previous: previous
            ? {
                snapshot: previous.snapshot,
                plan: JSON.parse(previous.plan),
                status: previous.status,
                revision: previous.revision,
              }
            : null,
          convertedSubmissionId: conversion?.id ?? null,
          convertedSubmission: conversion,
        },
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  );
  const eventExists = `EXISTS (SELECT 1 FROM task_events WHERE id = ?)`;
  if (conversion) {
    writes.push(
      db
        .prepare(`UPDATE tasks SET turn_kind = CASE WHEN EXISTS (SELECT 1 FROM agent_tokens a JOIN project_members pm ON pm.user_id = a.user_id AND pm.project_id = a.project_id WHERE a.id = ? AND a.project_id = tasks.project_id AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?)) THEN 'agent' ELSE 'member' END,
      turn_user_id = CASE WHEN EXISTS (SELECT 1 FROM project_members WHERE project_id = tasks.project_id AND user_id = ?) THEN ? ELSE owner_id END,
      turn_token_id = CASE WHEN EXISTS (SELECT 1 FROM agent_tokens a JOIN project_members pm ON pm.user_id = a.user_id AND pm.project_id = a.project_id WHERE a.id = ? AND a.project_id = tasks.project_id AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?)) THEN ? ELSE NULL END,
      turn_reason = 'developing', turn_note = '整卡提交已转为阶段验收，开发继续', turn_since = ?, updated_at = MAX(updated_at + 1, ?)
      WHERE id = ? AND project_id = ? AND ${eventExists}`)
        .bind(
          conversion.submitter_token_id,
          now,
          conversion.submitter_user_id,
          conversion.submitter_user_id,
          conversion.submitter_token_id,
          now,
          conversion.submitter_token_id,
          now,
          now,
          input.taskId,
          projectId,
          eventId,
        ),
    );
    writes.push(
      db
        .prepare(
          `UPDATE task_submissions SET status = 'returned' WHERE task_id = ? AND id = ? AND ${eventExists}`,
        )
        .bind(input.taskId, conversion.id, eventId),
    );
  }
  const labels = await db
    .prepare(
      `SELECT t.task_number, (SELECT name FROM users WHERE id = ?) AS recipient_name
       FROM tasks t WHERE t.id = ? AND t.project_id = ?`,
    )
    .bind(recipient, input.taskId, projectId)
    .first<{ task_number: number | null; recipient_name: string | null }>();
  writes.push(
    prepareTaskEventNotification(
      db,
      eventId,
      {
        projectId,
        projectSlug: null,
        taskId: input.taskId,
        taskRef: labels?.task_number
          ? `KANBY-${labels.task_number}`
          : input.taskId.slice(0, 8),
        taskTitle: plan.title,
        kind: 'stage.review',
        actorName: actor.name,
        actorId: actor.actorId,
        recipients: [
          { userId: recipient, name: labels?.recipient_name ?? recipient },
        ],
        reasonLabel: actionLabel,
        note: plan.scope,
      },
      { resolveTaskLink: true },
    ),
  );
  const [changed] = await db.batch(writes);
  if (!changed.meta.changes && input.action === 'create') {
    const replay = await db
      .prepare(
        `${select} WHERE r.id = ? AND r.project_id = ? AND r.task_id = ?`,
      )
      .bind(input.id, projectId, input.taskId)
      .first<Row>();
    if (
      replay &&
      replay.submitter_kind === actor.kind &&
      replay.submitter_id === actor.actorId &&
      replay.initial_plan ===
        JSON.stringify({
          ...plan,
          convertSubmissionId: input.convertSubmissionId ?? null,
        })
    )
      return present(replay);
  }
  if (!changed.meta.changes)
    fail(409, 'review_conflict', '卡片、权限或交付已变化，请刷新后重试');
  return (await listStageReviews(projectId, input.taskId)).find(
    (r) => r.id === input.id,
  )!;
}
