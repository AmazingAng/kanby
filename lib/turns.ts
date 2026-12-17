import { waitingOnBlockerSql } from '@/lib/task-blockers';
import { agentActiveSql } from '@/lib/agent-availability';
import {
  stageSnapshotSql,
  stageInputsExistSql,
  stageChecksCompleteSql,
} from '@/lib/stage-review-snapshot';
import type { AuthUser } from '@/lib/auth';
import { database, ensureSchema } from '@/lib/db';
import {
  agentLabel,
  mapTurn,
  MAX_TURN_NOTE_LENGTH,
  TURN_REASON_LABELS,
  TURN_ROW_COLUMNS,
  TURN_ROW_JOINS,
  type TaskTurn,
  type TurnReason,
  type TurnRow,
  type TurnTarget,
} from '@/lib/task-turn';

export * from '@/lib/task-turn';
import { prepareTaskEventNotification } from '@/lib/task-event-outbox';
import { recoverySnapshot } from '@/lib/recovery';
import {
  mapTaskActivity,
  prepareTaskActivityStatement,
  TASK_EVENT_COLUMNS,
  type TaskActivityRow,
} from '@/lib/task-activity';

import {
  dispatchTaskEventNotifications,
  pendingSubmissionSql,
  submissionPendingError,
  TaskSubmissionError,
  versionMatchesSql,
} from '@/lib/task-submissions';

/** Actor of a collaboration write: a member, or one of a member's agents. */
export type CollabActor = {
  source: 'user' | 'agent';
  userId: string;
  userLogin: string;
  userName: string;
  avatarUrl: string | null;
  tokenId: string | null;
  agentName: string | null;
};

export function actorDisplayName(actor: CollabActor) {
  return actor.source === 'agent' && actor.agentName
    ? agentLabel(actor.userName, actor.agentName)
    : actor.userName;
}

export function userCollabActor(user: AuthUser): CollabActor {
  return {
    source: 'user',
    userId: user.id,
    userLogin: user.login,
    userName: user.name,
    avatarUrl: user.avatarUrl,
    tokenId: null,
    agentName: null,
  };
}

export function agentCollabActor(identity: {
  tokenId: string;
  userId: string;
  userLogin: string;
  userName: string;
  userAvatarUrl: string | null;
  agentName: string;
}): CollabActor {
  return {
    source: 'agent',
    userId: identity.userId,
    userLogin: identity.userLogin,
    userName: identity.userName,
    avatarUrl: identity.userAvatarUrl,
    tokenId: identity.tokenId,
    agentName: identity.agentName,
  };
}

function activityActor(actor: CollabActor) {
  return {
    source: actor.source,
    actorId: actor.tokenId ?? actor.userId,
    actorName: actor.agentName ?? actor.userName,
    actorLogin: actor.userLogin,
    actorAvatarUrl: actor.avatarUrl,
  };
}

// --- Thread visibility -------------------------------------------------------

const CONVERSATION_KINDS = [
  'stage.create',
  'stage.resubmit',
  'stage.approve',
  'stage.request_changes',
  'stage.waive',
  'submission.submitted',
  'submission.changes_requested',
  'submission.accepted',
  'submission.stale',
  'submission.withdrawn',
  'comment.created',
  'decision.asked',
  'decision.answered',
  'turn.changed',
  'turn.rejected',
  'agent.progress',
  'agent.completed',
  'brief.updated',
  'task.created',
  'task.moved',
  'task.split',
  'acceptance.completed',
  'acceptance.reopened',
  'github.pull_request.closed',
  'github.turn.awaiting_review',
  'github.turn.developing',
  'github.turn.awaiting_acceptance',
  'github.issues.closed',
] as const;
const conversationKinds = new Set<string>(CONVERSATION_KINDS);

/** Human-facing thread entries vs. bookkeeping records (heartbeats, CI…). */
export function activityVisibility(kind: string): 'conversation' | 'record' {
  return conversationKinds.has(kind) ? 'conversation' : 'record';
}

// --- Target and mention parsing ---------------------------------------------

const LOGIN = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})';
const AGENT = '[^\\s@,，。;；:：!?！？()（）]{1,48}';
const TARGET_PATTERN = new RegExp(`^@?(${LOGIN})(?:/(${AGENT}))?$`);
const MENTION_PATTERN = new RegExp(
  `(^|[^A-Za-z0-9_@/])@(${LOGIN})(?:/(${AGENT}))?`,
  'g',
);

export type ParsedTarget = { login: string; agent: string | null };

export function parseTargetSpec(value: string): ParsedTarget | null {
  const match = TARGET_PATTERN.exec(value.trim());
  return match ? { login: match[1]!, agent: match[2] ?? null } : null;
}

export function parseMentions(body: string): ParsedTarget[] {
  const seen = new Set<string>();
  const mentions: ParsedTarget[] = [];
  for (const match of body.matchAll(MENTION_PATTERN)) {
    const login = match[2]!;
    const agent = match[3] ?? null;
    const key = `${login.toLowerCase()}/${agent?.toLowerCase() ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mentions.push({ login, agent });
    if (mentions.length >= 10) break;
  }
  return mentions;
}

export type ResolvedTarget = TurnTarget & {
  login: string;
  name: string;
  agentName: string | null;
};

/** Resolve `login` or `login/agent|<token name>` against project members. */
export async function resolveTarget(
  projectId: string,
  parsed: ParsedTarget,
): Promise<ResolvedTarget | null> {
  await ensureSchema();
  const db = database();
  const member = await db
    .prepare(
      `SELECT u.id, u.login, u.name FROM project_members pm JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = ? AND lower(u.login) = lower(?) LIMIT 1`,
    )
    .bind(projectId, parsed.login)
    .first<{ id: string; login: string; name: string }>();
  if (!member) return null;
  if (!parsed.agent)
    return {
      kind: 'member',
      userId: member.id,
      tokenId: null,
      login: member.login,
      name: member.name,
      agentName: null,
    };
  const generic = ['agent', 'agents', 'ai'].includes(
    parsed.agent.toLowerCase(),
  );
  const token = generic
    ? null
    : await db
        .prepare(
          `SELECT a.id, a.name FROM agents a
           WHERE a.project_id = ? AND a.sponsor_user_id = ? AND lower(a.name) = lower(?)
             AND ${agentActiveSql('a.id', 'a.project_id')}
           ORDER BY a.created_at DESC LIMIT 2`,
        )
        .bind(projectId, member.id, parsed.agent, Date.now())
        .all<{ id: string; name: string }>();
  const unique = token?.results.length === 1 ? token.results[0]! : null;
  // A misspelled agent name must not silently widen to all of the member's
  // agents; two tokens sharing a name still address that member's agents.
  if (!generic && token?.results.length === 0) return null;
  return {
    kind: 'agent',
    userId: member.id,
    tokenId: unique?.id ?? null,
    login: member.login,
    name: member.name,
    agentName: unique?.name ?? null,
  };
}

export async function resolveMentions(projectId: string, body: string) {
  const resolved: ResolvedTarget[] = [];
  for (const parsed of parseMentions(body)) {
    const target = await resolveTarget(projectId, parsed);
    if (target) resolved.push(target);
  }
  return resolved;
}

function targetLabel(target: ResolvedTarget) {
  return target.kind === 'agent'
    ? agentLabel(target.name, target.agentName ?? 'agent')
    : target.name;
}

// --- Reads -------------------------------------------------------------------

async function taskContext(projectId: string, taskId: string) {
  return database()
    .prepare(
      `SELECT t.id, t.task_number, t.title, t.status, t.archived_at, p.slug AS project_slug, ${TURN_ROW_COLUMNS}
       FROM tasks t JOIN projects p ON p.id = t.project_id ${TURN_ROW_JOINS}
       WHERE t.id = ? AND t.project_id = ?`,
    )
    .bind(taskId, projectId)
    .first<
      TurnRow & {
        id: string;
        task_number: number | null;
        title: string;
        status: string;
        archived_at: number | null;
        project_slug: string | null;
      }
    >();
}

export async function getTaskTurn(projectId: string, taskId: string) {
  await ensureSchema();
  const row = await taskContext(projectId, taskId);
  return row ? (mapTurn(row) ?? null) : null;
}

export function taskRef(row: { id: string; task_number: number | null }) {
  return row.task_number ? `KANBY-${row.task_number}` : row.id.slice(0, 8);
}

// --- Writes ------------------------------------------------------------------

export class TurnTaskNotFoundError extends Error {
  constructor() {
    super('Task was not found or is archived');
  }
}

// Mentions addressed to the acting party only: a member answers mentions of
// themself, an agent answers mentions of itself or of its member's agents in
// general. Neither answers on the other's behalf.
const actorMentionTargetSql = `(
  (? = 'user' AND target_kind = 'member')
  OR (? = 'agent' AND target_kind = 'agent' AND (target_token_id IS NULL OR target_token_id = ?))
)`;
function actorMentionTargetBinds(actor: {
  source: 'user' | 'agent';
  tokenId: string | null;
}) {
  return [actor.source, actor.source, actor.tokenId];
}

function resolveOpenMentionsStatement(
  projectId: string,
  taskId: string,
  actor: CollabActor,
  at: number,
  afterTurnChange = false,
) {
  return database()
    .prepare(
      `UPDATE task_mentions SET resolved_at = ?
       WHERE project_id = ? AND task_id = ? AND target_user_id = ? AND resolved_at IS NULL
         AND ${actorMentionTargetSql}
         AND (? = 0 OR changes() > 0)`,
    )
    .bind(
      at,
      projectId,
      taskId,
      actor.userId,
      ...actorMentionTargetBinds(actor),
      afterTurnChange ? 1 : 0,
    );
}

// A member mentioning themself is a no-op; mentioning their own agent, or an
// agent mentioning its member, is a real request.
function isSelfMention(actor: CollabActor, mention: ResolvedTarget) {
  if (mention.userId !== actor.userId) return false;
  return actor.source === 'user'
    ? mention.kind === 'member'
    : mention.kind === 'agent' && mention.tokenId === actor.tokenId;
}

export async function setTaskTurn(input: {
  delegate?: { agentId: string | null; since: number | null };
  projectId: string;
  taskId: string;
  target: TurnTarget | null;
  reason: TurnReason | null;
  note: string | null;
  actor: CollabActor;
}) {
  await ensureSchema();
  const db = database();
  const context = await taskContext(input.projectId, input.taskId);
  if (!context || context.archived_at !== null)
    throw new TurnTaskNotFoundError();
  const previous = mapTurn(context) ?? null;
  const now = Math.max(Date.now(), (context.turn_since ?? 0) + 1);
  const { target, delegate } = input;
  if (
    delegate &&
    (input.actor.source !== 'user' ||
      target?.kind !== 'agent' ||
      !target.tokenId ||
      input.reason !== 'developing')
  )
    throw new TaskSubmissionError(
      403,
      'invalid_delegation',
      '请由成员选择具体的开发 Agent',
    );
  // An open card always has someone for its next step: hand it to a person
  // or agent instead of clearing it. Finishing a card clears its turn.
  if (!target && context.status !== 'shipped')
    throw new TaskSubmissionError(
      400,
      'turn_required',
      '未完成的卡必须轮到某个人或 Agent，请选择交给谁。',
    );
  const reason = target ? (input.reason ?? 'developing') : null;
  const note = target
    ? input.note?.trim().slice(0, MAX_TURN_NOTE_LENGTH) || null
    : null;
  let targetLabelText: string | null = null;
  if (target) {
    const member = await db
      .prepare(
        `SELECT u.name FROM project_members pm JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ? AND pm.user_id = ?`,
      )
      .bind(input.projectId, target.userId)
      .first<{ name: string }>();
    if (!member) return null;
    let agentName: string | null = null;
    if (target.kind === 'agent' && target.tokenId) {
      const token = await db
        .prepare(
          "SELECT name FROM agents WHERE id = ? AND project_id = ? AND sponsor_user_id = ? AND status = 'active'",
        )
        .bind(target.tokenId, input.projectId, target.userId)
        .first<{ name: string }>();
      if (!token) return null;
      agentName = token.name;
    }
    targetLabelText =
      target.kind === 'agent'
        ? agentLabel(member.name, agentName ?? 'agent')
        : member.name;
  }
  const rejected = Boolean(
    previous?.reason === 'awaiting_acceptance' &&
    target &&
    (reason === 'developing' || reason === 'blocked'),
  );
  const actorName = actorDisplayName(input.actor);
  const summary = !target
    ? `${actorName} 清除了轮次`
    : rejected
      ? `${actorName} 打回了验收，交给 ${targetLabelText}`
      : `${actorName} 交给 ${targetLabelText} · ${TURN_REASON_LABELS[reason!]}`;
  const eventId = crypto.randomUUID();
  const kind = rejected ? 'turn.rejected' : 'turn.changed';
  const metadata = {
    from: previous
      ? {
          kind: previous.kind,
          userId: previous.user.id,
          tokenId: previous.tokenId,
          reason: previous.reason,
        }
      : null,
    to: target ? { ...target, reason, label: targetLabelText } : null,
  };
  const notification =
    target &&
    targetLabelText &&
    reason &&
    !(input.actor.source === 'user' && input.actor.userId === target.userId)
      ? prepareTaskEventNotification(
          db,
          eventId,
          {
            projectId: input.projectId,
            projectSlug: context.project_slug,
            taskId: input.taskId,
            taskRef: taskRef(context),
            taskTitle: context.title,
            kind,
            actorName,
            actorId: input.actor.userId,
            receiptFor: input.actor.userId,
            recipients: [{ userId: target.userId, name: targetLabelText }],
            reasonLabel: TURN_REASON_LABELS[reason],
            note,
          },
          { availableAt: now },
        )
      : null;
  // Check both the displayed state and live eligibility in the same write.
  const guard = delegate
    ? ` AND agent_id IS ? AND turn_since IS ?
    AND status <> 'shipped' AND (turn_kind IS NULL OR turn_reason='developing')
    AND NOT ${waitingOnBlockerSql('tasks')}
    AND NOT EXISTS (SELECT 1 FROM task_agent_claims c WHERE c.task_id=tasks.id AND c.lease_expires_at>?)
    AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=tasks.project_id AND pm.user_id=?)
    AND EXISTS (SELECT 1 FROM agents a WHERE a.id=? AND a.sponsor_user_id=? AND a.project_id=tasks.project_id
       AND ${agentActiveSql('a.id', 'tasks.project_id', true)})`
    : '';
  const [change] = await db.batch([
    db
      .prepare(
        `UPDATE tasks SET ${delegate ? 'agent_id=?,' : ''} turn_kind = ?, turn_user_id = ?, turn_token_id = ?, turn_reason = ?, turn_note = ?, turn_since = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND NOT ${pendingSubmissionSql}${target ? '' : " AND status = 'shipped'"}${guard}`,
      )
      .bind(
        ...(delegate ? [target!.tokenId] : []),
        target?.kind ?? null,
        target?.userId ?? null,
        target?.kind === 'agent' ? target.tokenId : null,
        reason,
        note,
        target ? now : null,
        input.taskId,
        input.projectId,
        ...(delegate
          ? [
              delegate.agentId,
              delegate.since,
              now,
              input.actor.userId,
              target!.tokenId,
              target!.userId,
              now,
            ]
          : []),
      ),
    ...(delegate
      ? [
          prepareTaskActivityStatement(
            db,
            {
              projectId: input.projectId,
              taskId: input.taskId,
              kind: 'task.agent_assigned',
              ...activityActor(input.actor),
              summary: `${actorName} 委派给 ${targetLabelText}`,
              metadata: {
                agentId: target!.tokenId,
                previousAgentId: delegate.agentId,
                via: 'delegate',
              },
              createdAt: now,
              correlationId: eventId,
            },
            { onlyIfPreviousStatementChanged: true },
          ),
        ]
      : []),
    prepareTaskActivityStatement(
      db,
      {
        id: eventId,
        projectId: input.projectId,
        taskId: input.taskId,
        kind,
        ...activityActor(input.actor),
        summary,
        body: note,
        metadata,
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
    resolveOpenMentionsStatement(
      input.projectId,
      input.taskId,
      input.actor,
      now,
      true,
    ),
    ...(notification ? [notification] : []),
  ]);
  if (!change?.meta.changes && delegate)
    throw new TaskSubmissionError(
      409,
      'delegation_conflict',
      '卡片已变化、正在处理或 Agent 无写权限，请刷新后重试。',
    );
  if (!change?.meta.changes && !target)
    throw new TaskSubmissionError(
      409,
      'turn_required',
      '卡片已重新打开，请刷新后选择交给谁。',
    );
  if (!change?.meta.changes) throw submissionPendingError();
  const turn = await getTaskTurn(input.projectId, input.taskId);
  if (notification) await dispatchTaskEventNotifications();
  return { turn, eventId, rejected, previous };
}

/**
 * Open a mention for each member or agent named in `mentions` and queue one
 * notification, all tied to event `eventId`. Returns who is notified.
 */
function mentionStatements(
  db: D1Database,
  statements: D1PreparedStatement[],
  input: {
    projectId: string;
    taskId: string;
    actor: CollabActor;
    context: {
      project_slug: string | null;
      title: string;
      id: string;
      task_number: number | null;
    };
    eventId: string;
    actorName: string;
    mentions: ResolvedTarget[];
    note: string;
    now: number;
  },
) {
  const { context, eventId, actorName, mentions, now } = input;
  for (const mention of mentions) {
    if (isSelfMention(input.actor, mention)) continue;
    statements.push(
      db
        .prepare(
          `INSERT INTO task_mentions (id, project_id, task_id, event_id, target_user_id, target_token_id, target_kind, created_by, created_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .bind(
          crypto.randomUUID(),
          input.projectId,
          input.taskId,
          eventId,
          mention.userId,
          mention.tokenId,
          mention.kind,
          input.actor.tokenId ?? input.actor.userId,
          now,
        ),
    );
  }
  const recipients = mentions
    .filter(
      (mention) =>
        !isSelfMention(input.actor, mention) &&
        // The member is the one who would be notified about their own agent.
        !(
          input.actor.source === 'user' && mention.userId === input.actor.userId
        ),
    )
    .map((mention) => ({ userId: mention.userId, name: targetLabel(mention) }));
  if (recipients.length)
    statements.push(
      prepareTaskEventNotification(
        db,
        eventId,
        {
          projectId: input.projectId,
          projectSlug: context.project_slug,
          taskId: input.taskId,
          taskRef: taskRef(context),
          taskTitle: context.title,
          kind: 'mention',
          actorName,
          actorLogin: input.actor.userLogin,
          actorId: input.actor.userId,
          recipients,
          reasonLabel: null,
          note: input.note,
        },
        { availableAt: now },
      ),
    );
  return recipients;
}

/**
 * Notify whoever a progress update says it needs: `@login` and
 * `@login/agent` in `needs` open mentions tied to the progress event.
 */
export async function mentionProgressNeeds(input: {
  projectId: string;
  taskId: string;
  eventId: string;
  actor: CollabActor;
  needs: string;
}) {
  const mentions = await resolveMentions(input.projectId, input.needs);
  if (!mentions.length) return [];
  const context = await taskContext(input.projectId, input.taskId);
  if (!context) return [];
  const db = database();
  const statements: D1PreparedStatement[] = [];
  const recipients = mentionStatements(db, statements, {
    ...input,
    context,
    actorName: actorDisplayName(input.actor),
    mentions,
    note: input.needs,
    now: Date.now(),
  });
  if (statements.length) await db.batch(statements);
  if (recipients.length) await dispatchTaskEventNotifications();
  return mentions;
}

export async function postTaskComment(input: {
  projectId: string;
  taskId: string;
  body: string;
  actor: CollabActor;
}) {
  await ensureSchema();
  const db = database();
  const context = await taskContext(input.projectId, input.taskId);
  if (!context) throw new TurnTaskNotFoundError();
  const mentions = await resolveMentions(input.projectId, input.body);
  const now = Date.now();
  const eventId = crypto.randomUUID();
  const actorName = actorDisplayName(input.actor);
  const statements: D1PreparedStatement[] = [
    // Replying on the card answers any request addressed to this member.
    resolveOpenMentionsStatement(
      input.projectId,
      input.taskId,
      input.actor,
      now,
    ),
    prepareTaskActivityStatement(db, {
      id: eventId,
      projectId: input.projectId,
      taskId: input.taskId,
      kind: 'comment.created',
      ...activityActor(input.actor),
      summary: mentions.length
        ? `${actorName} 评论并提到了 ${mentions.map(targetLabel).join('、')}`
        : `${actorName} 发表了评论`,
      body: input.body,
      metadata: mentions.length
        ? {
            mentions: mentions.map((mention) => ({
              kind: mention.kind,
              userId: mention.userId,
              tokenId: mention.tokenId,
              login: mention.login,
              label: targetLabel(mention),
            })),
          }
        : null,
      createdAt: now,
    }),
  ];
  const recipients = mentionStatements(db, statements, {
    ...input,
    context,
    eventId,
    actorName,
    mentions,
    note: input.body,
    now,
  });
  await db.batch(statements);
  const event = await db
    .prepare(
      `SELECT ${TASK_EVENT_COLUMNS}
       FROM task_events WHERE id = ? AND project_id = ?`,
    )
    .bind(eventId, input.projectId)
    .first<TaskActivityRow>();
  if (recipients.length) await dispatchTaskEventNotifications();
  return { event: event ? mapTaskActivity(event) : null, mentions };
}

// --- Agent reading: thread, unread and cursors ------------------------------

/** Stable position in a task's event stream: `<createdAt>:<eventId>`. */
export type EventPosition = { createdAt: number; id: string };

export function parseEventPosition(value: string | null | undefined) {
  if (!value) return null;
  const separator = value.indexOf(':');
  const createdAt = Number(value.slice(0, separator));
  const id = value.slice(separator + 1);
  if (
    separator < 1 ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0 ||
    !id ||
    id.length > 120
  )
    return null;
  return { createdAt, id };
}

export function formatEventPosition(position: EventPosition) {
  return `${position.createdAt}:${position.id}`;
}

export async function getReadCursor(
  taskId: string,
  readerId: string,
): Promise<EventPosition | null> {
  await ensureSchema();
  const row = await database()
    .prepare(
      'SELECT read_at, read_event_id FROM task_read_cursors WHERE task_id = ? AND reader_id = ?',
    )
    .bind(taskId, readerId)
    .first<{ read_at: number; read_event_id: string | null }>();
  return row
    ? { createdAt: Number(row.read_at), id: row.read_event_id ?? '' }
    : null;
}

/**
 * Advance the reader's cursor to an event that was actually delivered. The
 * cursor only moves forward in (created_at, id) order, so concurrent readers
 * and equal timestamps never skip entries.
 */
export async function markTaskRead(
  projectId: string,
  taskId: string,
  readerId: string,
  position: EventPosition,
) {
  if (recoverySnapshot()) return;
  await ensureSchema();
  await database()
    .prepare(
      `INSERT INTO task_read_cursors (task_id, reader_id, project_id, read_at, read_event_id) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(task_id, reader_id) DO UPDATE SET
         read_at = excluded.read_at, read_event_id = excluded.read_event_id
       WHERE excluded.read_at > task_read_cursors.read_at
          OR (excluded.read_at = task_read_cursors.read_at
              AND excluded.read_event_id > COALESCE(task_read_cursors.read_event_id, ''))`,
    )
    .bind(taskId, readerId, projectId, position.createdAt, position.id)
    .run();
}

function clampLimit(value: number | undefined, fallback: number) {
  return Math.min(Math.max(Math.trunc(value ?? fallback) || fallback, 1), 50);
}

/**
 * Conversation-level view of a task for an agent.
 * - `unread`: entries by others after the read cursor (or after `after`),
 *   oldest first, one page of `unreadLimit`; `unreadNextCursor` continues it.
 * - `thread`: the newest conversation entries (or those before
 *   `threadCursor`), returned oldest first; `threadNextCursor` pages back.
 */
export async function agentTaskThread(input: {
  projectId: string;
  taskId: string;
  readerId: string;
  after?: EventPosition | null;
  unreadLimit?: number;
  threadCursor?: EventPosition | null;
  threadLimit?: number;
}) {
  await ensureSchema();
  const db = database();
  const unreadLimit = clampLimit(input.unreadLimit, 20);
  const threadLimit = clampLimit(input.threadLimit, 30);
  const cursor = await getReadCursor(input.taskId, input.readerId);
  const from = input.after ?? cursor;
  const kinds = JSON.stringify(CONVERSATION_KINDS);
  const [recent, unread] = await Promise.all([
    db
      .prepare(
        `SELECT ${TASK_EVENT_COLUMNS} FROM task_events
         WHERE project_id = ? AND task_id = ? AND kind IN (SELECT value FROM json_each(?))
           AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .bind(
        input.projectId,
        input.taskId,
        kinds,
        input.threadCursor ? 1 : null,
        input.threadCursor?.createdAt ?? 0,
        input.threadCursor?.createdAt ?? 0,
        input.threadCursor?.id ?? '',
        threadLimit + 1,
      )
      .all<TaskActivityRow>(),
    db
      .prepare(
        `SELECT ${TASK_EVENT_COLUMNS} FROM task_events
         WHERE project_id = ? AND task_id = ? AND kind IN (SELECT value FROM json_each(?))
           AND (? IS NULL OR created_at > ? OR (created_at = ? AND id > ?))
           AND NOT (source = 'agent' AND actor_id = ?)
         ORDER BY created_at ASC, id ASC LIMIT ?`,
      )
      .bind(
        input.projectId,
        input.taskId,
        kinds,
        from ? 1 : null,
        from?.createdAt ?? 0,
        from?.createdAt ?? 0,
        from?.id ?? '',
        input.readerId,
        unreadLimit + 1,
      )
      .all<TaskActivityRow>(),
  ]);
  const threadRows = recent.results.slice(0, threadLimit);
  const unreadRows = unread.results.slice(0, unreadLimit);
  const oldestThread = threadRows.at(-1);
  const newestUnread = unreadRows.at(-1);
  const unreadEnd = newestUnread
    ? {
        createdAt: Number(newestUnread.created_at),
        id: String(newestUnread.id),
      }
    : null;
  return {
    lastRead: cursor ? formatEventPosition(cursor) : null,
    lastReadAt: cursor?.createdAt ?? null,
    thread: threadRows.map(mapTaskActivity).reverse(),
    threadNextCursor:
      recent.results.length > threadLimit && oldestThread
        ? formatEventPosition({
            createdAt: Number(oldestThread.created_at),
            id: String(oldestThread.id),
          })
        : null,
    unread: unreadRows.map(mapTaskActivity),
    unreadHasMore: unread.results.length > unreadLimit,
    unreadNextCursor:
      unread.results.length > unreadLimit && unreadEnd
        ? formatEventPosition(unreadEnd)
        : null,
    /** Last delivered unread entry: the only safe place to move the cursor. */
    unreadEnd,
  };
}

// --- Queues ------------------------------------------------------------------

export type TurnQueueItem = {
  type: 'turn' | 'mention' | 'review' | 'resubmit';
  review?: { id: string; title: string; state: string };
  /** The reader's own delivery that changed while waiting for acceptance. */
  submission?: StaleSubmission;
  taskId: string;
  ref: string;
  title: string;
  status: string;
  since: number;
  turn: TaskTurn | null;
  /** "<member> 的 <agent>" holding a live claim on a turn card, else null. */
  claimedBy?: string | null;
  mention: {
    id: string;
    targetKind: 'member' | 'agent';
    targetTokenId: string | null;
    by: string;
    body: string | null;
    eventId: string;
  } | null;
  /** The open question an agent asked this member on the card. */
  decision?: QueueDecision | null;
  unreadCount?: number;
};

export type StaleSubmission = {
  id: string;
  submittedAt: number;
  /** Null when the member submitted it personally. */
  agentId: string | null;
  agentName: string | null;
};

export type QueueDecision = {
  id: string;
  question: string;
  options: string[];
  askedBy: string;
};

/**
 * Cards waiting on a member (and on that member's agents), oldest first.
 * With `tokenId`, the queue is the agent's view: its own turns, generic
 * turns for the owner's agents, and the owner's personal turns.
 *
 * A delivery that changed after submission stays in its acceptor's turn, so
 * the queue also lists the reader's own stale deliveries: the member's view
 * includes those of their agents, an agent's view only its own. Without
 * `resubmits`, they are left out and Kanby's stale notice stays a mention.
 */
export async function listTurnQueue(input: {
  projectId: string;
  userId: string;
  tokenId?: string | null;
  humanOnly?: boolean;
  resubmits?: boolean;
}): Promise<TurnQueueItem[]> {
  await ensureSchema();
  const db = database();
  const tokenId = input.tokenId ?? null;
  const resubmits = input.resubmits ?? true;
  const [turns, mentions, reviews, decisions, stale] = await Promise.all([
    db
      .prepare(
        `SELECT t.id, t.task_number, t.title, t.status, ${TURN_ROW_COLUMNS},
                (SELECT CASE WHEN cu.name IS NOT NULL THEN cu.name || ' 的 ' || c.agent_name ELSE c.agent_name END
                 FROM task_agent_claims c
                 LEFT JOIN agents ca ON ca.id = c.token_id
                 LEFT JOIN users cu ON cu.id = ca.sponsor_user_id
                 WHERE c.task_id = t.id AND c.project_id = t.project_id AND c.lease_expires_at > ?
                 ORDER BY c.updated_at DESC LIMIT 1) AS claimed_by
         FROM tasks t ${TURN_ROW_JOINS}
         WHERE t.project_id = ? AND t.turn_user_id = ? AND t.archived_at IS NULL AND t.status != 'shipped'
           AND (? IS NULL OR t.turn_kind = 'member' OR t.turn_token_id IS NULL OR t.turn_token_id = ?)
           ${input.humanOnly ? "AND t.turn_kind='member' AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=t.project_id AND pm.user_id=t.turn_user_id)" : ''}
         ORDER BY t.turn_since ASC, t.id ASC LIMIT 100`,
      )
      .bind(Date.now(), input.projectId, input.userId, tokenId, tokenId)
      .all<
        TurnRow & {
          id: string;
          task_number: number | null;
          title: string;
          status: string;
          claimed_by: string | null;
        }
      >(),
    db
      .prepare(
        `SELECT m.id, m.task_id, m.target_kind, m.target_token_id, m.event_id, m.created_at,
                t.task_number, t.title, t.status, e.actor_name, e.actor_login, e.source, e.body,
                u.name AS actor_user_name
         FROM task_mentions m
         JOIN tasks t ON t.id = m.task_id AND t.project_id = m.project_id
         LEFT JOIN task_events e ON e.id = m.event_id
         LEFT JOIN users u ON u.login = e.actor_login
         WHERE m.project_id = ? AND m.target_user_id = ? AND m.resolved_at IS NULL
           AND t.archived_at IS NULL AND t.status != 'shipped'
           AND (? IS NULL OR m.target_token_id IS NULL OR m.target_token_id = ?)
           ${input.humanOnly ? "AND m.target_kind='member' AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=t.project_id AND pm.user_id=m.target_user_id)" : ''}
         ORDER BY m.created_at ASC, m.id ASC LIMIT 100`,
      )
      .bind(input.projectId, input.userId, tokenId, tokenId)
      .all<{
        id: string;
        task_id: string;
        target_kind: 'member' | 'agent';
        target_token_id: string | null;
        event_id: string;
        created_at: number;
        task_number: number | null;
        title: string;
        status: string;
        actor_name: string | null;
        actor_login: string | null;
        source: string | null;
        body: string | null;
        actor_user_name: string | null;
      }>(),
    db
      .prepare(
        `SELECT r.id, r.task_id, r.plan, r.submitted_at, CASE WHEN r.snapshot <> (${stageSnapshotSql}) OR NOT (${stageInputsExistSql}) OR (r.status = 'accepted' AND NOT (${stageChecksCompleteSql})) THEN 'stale' ELSE 'pending' END AS review_state, t.task_number, t.title, t.status FROM task_stage_reviews r JOIN tasks t ON t.id = r.task_id AND t.project_id = r.project_id WHERE r.project_id = ? AND r.reviewer_id = ? AND (r.status = 'pending' OR (r.status = 'accepted' AND (r.snapshot <> (${stageSnapshotSql}) OR NOT (${stageInputsExistSql}) OR NOT (${stageChecksCompleteSql})))) AND t.archived_at IS NULL AND t.status <> 'shipped'
         ${input.humanOnly ? 'AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=t.project_id AND pm.user_id=r.reviewer_id)' : ''}
         ORDER BY r.submitted_at LIMIT 100`,
      )
      .bind(input.projectId, input.userId)
      .all<{
        id: string;
        task_id: string;
        plan: string;
        submitted_at: number;
        review_state: string;
        task_number: number | null;
        title: string;
        status: string;
      }>(),
    // Decisions are answered by the person asked, so only the member's own
    // view carries them; the newest question on a card leads.
    tokenId
      ? Promise.resolve({ results: [] })
      : db
          .prepare(
            `SELECT d.id, d.task_id, d.question, d.options, a.name AS agent_name, u.name AS sponsor_name
             FROM task_decisions d
             JOIN tasks dt ON dt.id=d.task_id AND dt.project_id=d.project_id AND dt.turn_kind='member'
               AND dt.turn_reason='awaiting_decision' AND dt.turn_since=d.created_at AND dt.turn_user_id=d.target_user_id
             LEFT JOIN agents a ON a.id = d.asker_agent_id
             LEFT JOIN users u ON u.id = a.sponsor_user_id
             WHERE d.project_id = ? AND d.target_user_id = ? AND d.status = 'open'
             ORDER BY d.created_at ASC, d.id ASC LIMIT 200`,
          )
          .bind(input.projectId, input.userId)
          .all<{
            id: string;
            task_id: string;
            question: string;
            options: string;
            agent_name: string | null;
            sponsor_name: string | null;
          }>(),
    resubmits
      ? db
          .prepare(
            `SELECT s.id, s.task_id, s.submitter_token_id, s.submitted_at, a.name AS agent_name,
                    COALESCE((SELECT e.created_at FROM task_events e WHERE e.id = 'stale:' || s.id), s.submitted_at) AS since,
                    t.task_number, t.title, t.status
             FROM task_submissions s
             JOIN tasks t ON t.id = s.task_id AND t.project_id = s.project_id
             LEFT JOIN agents a ON a.id = s.submitter_token_id
             WHERE s.project_id = ? AND s.submitter_user_id = ? AND s.status = 'pending'
               AND t.archived_at IS NULL AND t.status <> 'shipped'
               AND (? IS NULL OR s.submitter_token_id = ?)
               ${input.humanOnly ? 'AND s.submitter_token_id IS NULL' : ''}
               AND NOT (${versionMatchesSql})
             ORDER BY s.submitted_at ASC, s.id ASC LIMIT 100`,
          )
          .bind(input.projectId, input.userId, tokenId, tokenId)
          .all<{
            id: string;
            task_id: string;
            submitter_token_id: string | null;
            submitted_at: number;
            agent_name: string | null;
            since: number;
            task_number: number | null;
            title: string;
            status: string;
          }>()
      : Promise.resolve({ results: [] }),
  ]);
  // Kanby's stale notice is a mention of the submitter; the resubmit entry
  // replaces it while the delivery is still stale.
  const staleNotices = new Set(stale.results.map((row) => `stale:${row.id}`));
  const decisionByTask = new Map<string, QueueDecision>();
  for (const row of decisions.results) {
    let options: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.options);
      if (Array.isArray(parsed))
        options = parsed.filter((value) => typeof value === 'string');
    } catch {
      options = [];
    }
    decisionByTask.set(row.task_id, {
      id: row.id,
      question: row.question,
      options,
      askedBy: agentLabel(row.sponsor_name ?? '', row.agent_name ?? 'Agent'),
    });
  }
  const items: TurnQueueItem[] = [
    ...reviews.results.map((row) => ({
      type: 'review' as const,
      taskId: row.task_id,
      ref: taskRef({ id: row.task_id, task_number: row.task_number }),
      title: row.title,
      status: row.status,
      since: row.submitted_at,
      turn: null,
      mention: null,
      review: {
        id: row.id,
        title: JSON.parse(row.plan).title as string,
        state: row.review_state,
      },
    })),
    ...turns.results.map((row) => ({
      type: 'turn' as const,
      taskId: row.id,
      ref: taskRef(row),
      title: row.title,
      status: row.status,
      since: Number(row.turn_since ?? 0),
      turn: mapTurn(row) ?? null,
      claimedBy: row.claimed_by ?? null,
      mention: null,
      decision:
        row.turn_kind === 'member'
          ? (decisionByTask.get(row.id) ?? null)
          : null,
    })),
    ...stale.results.map((row) => ({
      type: 'resubmit' as const,
      taskId: row.task_id,
      ref: taskRef({ id: row.task_id, task_number: row.task_number }),
      title: row.title,
      status: row.status,
      since: Number(row.since),
      turn: null,
      mention: null,
      submission: {
        id: row.id,
        submittedAt: Number(row.submitted_at),
        agentId: row.submitter_token_id,
        agentName: row.agent_name,
      },
    })),
    ...mentions.results
      .filter((row) => !staleNotices.has(row.event_id))
      .map((row) => ({
        type: 'mention' as const,
        taskId: row.task_id,
        ref: taskRef({ id: row.task_id, task_number: row.task_number }),
        title: row.title,
        status: row.status,
        since: Number(row.created_at),
        turn: null,
        mention: {
          id: row.id,
          targetKind: row.target_kind,
          targetTokenId: row.target_token_id,
          by:
            row.source === 'agent' && row.actor_user_name && row.actor_name
              ? agentLabel(row.actor_user_name, row.actor_name)
              : (row.actor_name ?? ''),
          body: row.body,
          eventId: row.event_id,
        },
      })),
  ];
  return items.sort(
    (left, right) =>
      left.since - right.since || left.taskId.localeCompare(right.taskId),
  );
}

/** Number of conversation entries by others since the reader's cursor. */
export async function unreadCounts(
  projectId: string,
  taskIds: string[],
  readerId: string,
) {
  await ensureSchema();
  const counts = new Map<string, number>();
  const unique = [...new Set(taskIds)];
  if (!unique.length) return counts;
  // Task ids and kinds travel as JSON parameters so the statement stays far
  // below D1's 100 bound-parameter limit however long the queue is.
  const result = await database()
    .prepare(
      `SELECT e.task_id, COUNT(*) AS unread FROM task_events e
       LEFT JOIN task_read_cursors c ON c.task_id = e.task_id AND c.reader_id = ?
       WHERE e.project_id = ? AND e.task_id IN (SELECT value FROM json_each(?))
         AND e.kind IN (SELECT value FROM json_each(?))
         AND (c.read_at IS NULL OR e.created_at > c.read_at
              OR (e.created_at = c.read_at AND e.id > COALESCE(c.read_event_id, '')))
         AND NOT (e.source = 'agent' AND e.actor_id = ?)
       GROUP BY e.task_id`,
    )
    .bind(
      readerId,
      projectId,
      JSON.stringify(unique),
      JSON.stringify(CONVERSATION_KINDS),
      readerId,
    )
    .all<{ task_id: string; unread: number }>();
  for (const row of result.results) counts.set(row.task_id, Number(row.unread));
  return counts;
}
