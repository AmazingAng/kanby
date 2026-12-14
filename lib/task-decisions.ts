import { agentActiveSql } from '@/lib/agent-availability';
import { database, ensureSchema } from '@/lib/db';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import { prepareTaskEventNotification } from '@/lib/task-event-outbox';
import {
  dispatchTaskEventNotifications,
  pendingSubmissionSql,
  TaskSubmissionError,
} from '@/lib/task-submissions';
import { agentLabel, MAX_TURN_NOTE_LENGTH } from '@/lib/task-turn';

import {
  MAX_DECISION_ANSWER_LENGTH,
  MAX_DECISION_OPTION_LENGTH,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_LENGTH,
} from '@/lib/task-decision-limits';

export {
  MAX_DECISION_ANSWER_LENGTH,
  MAX_DECISION_OPTION_LENGTH,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_LENGTH,
};

export type DecisionRecord = {
  id: string;
  taskId: string;
  question: string;
  options: string[];
  status: 'open' | 'answered' | 'cancelled';
  answer: string | null;
  askedBy: { agentId: string; label: string };
  targetUserId: string;
  createdAt: number;
  answeredAt: number | null;
};

type DecisionRow = {
  id: string;
  task_id: string;
  question: string;
  options: string;
  status: DecisionRecord['status'];
  answer: string | null;
  asker_agent_id: string;
  agent_name: string | null;
  sponsor_name: string | null;
  target_user_id: string;
  created_at: number;
  answered_at: number | null;
};

const DECISION_COLUMNS = `d.id, d.task_id, d.question, d.options, d.status, d.answer, d.asker_agent_id,
  a.name AS agent_name, u.name AS sponsor_name, d.target_user_id, d.created_at, d.answered_at`;
const DECISION_JOINS = `LEFT JOIN agents a ON a.id = d.asker_agent_id
  LEFT JOIN users u ON u.id = a.sponsor_user_id`;

function mapDecision(row: DecisionRow): DecisionRecord {
  let options: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.options);
    if (Array.isArray(parsed))
      options = parsed.filter(
        (value): value is string => typeof value === 'string',
      );
  } catch {
    options = [];
  }
  return {
    id: row.id,
    taskId: row.task_id,
    question: row.question,
    options,
    status: row.status,
    answer: row.answer,
    askedBy: {
      agentId: row.asker_agent_id,
      label: agentLabel(row.sponsor_name ?? '', row.agent_name ?? 'Agent'),
    },
    targetUserId: row.target_user_id,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
  };
}

export class DecisionError extends TaskSubmissionError {}

type AskingActor = {
  source: 'user' | 'agent';
  userId: string;
  userLogin: string;
  userName: string;
  avatarUrl: string | null;
  tokenId: string | null;
  agentName: string | null;
};

export type Responder = {
  id: string;
  login: string;
  name: string;
  avatarUrl: string | null;
};

/** Validates and normalizes `options`: up to six short, distinct strings. */
export function parseDecisionOptions(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_DECISION_OPTIONS) return null;
  const options: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const option = item.trim();
    if (!option || option.length > MAX_DECISION_OPTION_LENGTH) return null;
    if (!options.includes(option)) options.push(option);
  }
  return options;
}

function decisionNote(question: string, options: string[]) {
  return [question, ...options.map((option) => `· ${option}`)]
    .join('\n')
    .slice(0, MAX_TURN_NOTE_LENGTH);
}

const ref = (task: { id: string; task_number: number | null }) =>
  task.task_number ? `KANBY-${task.task_number}` : task.id.slice(0, 8);

/**
 * An agent asks a person to decide something. The turn goes to that person
 * (by default the agent's sponsor) with `awaiting_decision`; a newer question
 * from the same agent on the same card replaces its older one.
 */
export async function askDecision(input: {
  projectId: string;
  taskId: string;
  actor: AskingActor;
  /** Defaults to the agent's sponsor. */
  targetUserId?: string | null;
  question: string;
  options: string[];
}) {
  await ensureSchema();
  const { projectId, taskId, actor } = input;
  if (actor.source !== 'agent' || !actor.tokenId)
    throw new DecisionError(403, 'requires_agent', '只有 Agent 可以发起决策');
  const agentId = actor.tokenId;
  const targetUserId = input.targetUserId || actor.userId;
  const question = input.question.trim();
  if (!question || question.length > MAX_DECISION_QUESTION_LENGTH)
    throw new DecisionError(
      400,
      'invalid_question',
      `问题不能为空，且不超过 ${MAX_DECISION_QUESTION_LENGTH} 字`,
    );
  const db = database();
  const [task, target] = await Promise.all([
    db
      .prepare(
        `SELECT t.id, t.task_number, t.title, t.status, t.archived_at,t.turn_since, p.slug AS project_slug
         FROM tasks t JOIN projects p ON p.id = t.project_id
         WHERE t.id = ? AND t.project_id = ?`,
      )
      .bind(taskId, projectId)
      .first<{
        id: string;
        task_number: number | null;
        title: string;
        turn_since: number | null;
        status: string;
        archived_at: number | null;
        project_slug: string | null;
      }>(),
    db
      .prepare(
        `SELECT u.name FROM project_members pm JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ? AND pm.user_id = ?`,
      )
      .bind(projectId, targetUserId)
      .first<{ name: string }>(),
  ]);
  if (!task || task.archived_at !== null || task.status === 'shipped')
    throw new DecisionError(404, 'not_found', '卡片不存在、已归档或已上线');
  if (!target)
    throw new DecisionError(400, 'invalid_target', '请向项目成员提问');
  const decisionId = crypto.randomUUID();
  const now = Math.max(Date.now(), (task.turn_since ?? 0) + 1);
  const askedBy = agentLabel(actor.userName, actor.agentName ?? 'Agent');
  const note = decisionNote(question, input.options);
  // The turn change gates everything else: its event exists only when the
  // card was free to hand over, and the decision rows follow that event.
  const eventExists = 'EXISTS (SELECT 1 FROM task_events WHERE id = ?)';
  const [turn] = await db.batch([
    db
      .prepare(
        `UPDATE tasks SET turn_kind = 'member', turn_user_id = ?, turn_token_id = NULL,
           turn_reason = 'awaiting_decision', turn_note = ?, turn_since = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND status <> 'shipped'
           AND NOT ${pendingSubmissionSql}
           AND NOT EXISTS (SELECT 1 FROM task_decisions d WHERE d.task_id=tasks.id
             AND d.status='open' AND d.asker_agent_id<>? AND d.created_at=tasks.turn_since
             AND tasks.turn_kind='member' AND tasks.turn_reason='awaiting_decision')`,
      )
      .bind(targetUserId, note, now, taskId, projectId, agentId),
    prepareTaskActivityStatement(
      db,
      {
        id: decisionId,
        projectId,
        taskId,
        source: 'agent',
        kind: 'decision.asked',
        actorId: agentId,
        actorName: actor.agentName ?? actor.userName,
        actorLogin: actor.userLogin,
        actorAvatarUrl: actor.avatarUrl,
        summary: `${askedBy} 请 ${target.name} 决策`,
        body: question,
        metadata: {
          decisionId,
          options: input.options,
          to: {
            kind: 'member',
            userId: targetUserId,
            tokenId: null,
            reason: 'awaiting_decision',
            label: target.name,
          },
        },
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
    db
      .prepare(
        `UPDATE task_decisions SET status = 'cancelled', answered_at = ?
         WHERE task_id = ? AND project_id = ? AND asker_agent_id = ? AND status = 'open'
           AND ${eventExists}`,
      )
      .bind(now, taskId, projectId, agentId, decisionId),
    db
      .prepare(
        `INSERT INTO task_decisions (id, project_id, task_id, asker_agent_id, target_user_id, question, options, status, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, 'open', ? WHERE ${eventExists}`,
      )
      .bind(
        decisionId,
        projectId,
        taskId,
        agentId,
        targetUserId,
        question,
        JSON.stringify(input.options),
        now,
        decisionId,
      ),
    prepareTaskEventNotification(
      db,
      decisionId,
      {
        projectId,
        projectSlug: task.project_slug,
        taskId,
        taskRef: ref(task),
        taskTitle: task.title,
        kind: 'turn.changed',
        actorName: askedBy,
        actorId: actor.userId,
        receiptFor: actor.userId,
        recipients: [{ userId: targetUserId, name: target.name }],
        reasonLabel: '待决策',
        note,
      },
      { availableAt: now },
    ),
  ]);
  if (
    !turn?.meta.changes &&
    (await db
      .prepare("SELECT 1 FROM task_decisions WHERE task_id=? AND status='open'")
      .bind(taskId)
      .first())
  )
    throw new DecisionError(
      409,
      'decision_pending',
      '已有 Agent 正在等待决策，请等答复后再提问',
    );
  if (!turn?.meta.changes)
    throw new DecisionError(
      409,
      'submission_pending',
      '交付正在等待验收，请先撤回再提问',
    );
  await dispatchTaskEventNotifications();
  return getDecision(projectId, decisionId);
}

export async function getDecision(projectId: string, decisionId: string) {
  await ensureSchema();
  const row = await database()
    .prepare(
      `SELECT ${DECISION_COLUMNS} FROM task_decisions d ${DECISION_JOINS}
       WHERE d.id = ? AND d.project_id = ?`,
    )
    .bind(decisionId, projectId)
    .first<DecisionRow>();
  return row ? mapDecision(row) : null;
}

/** Open decisions addressed to a member, keyed by card. */
export async function openDecisionsByTask(projectId: string, userId: string) {
  await ensureSchema();
  const rows = await database()
    .prepare(
      `SELECT ${DECISION_COLUMNS} FROM task_decisions d ${DECISION_JOINS}
       WHERE d.project_id = ? AND d.target_user_id = ? AND d.status = 'open'
       ORDER BY d.created_at ASC LIMIT 200`,
    )
    .bind(projectId, userId)
    .all<DecisionRow>();
  // A card may hold questions from several agents; the newest one leads.
  const byTask = new Map<string, DecisionRecord>();
  for (const row of rows.results) byTask.set(row.task_id, mapDecision(row));
  return byTask;
}

/** Recent decisions on a card, oldest first. */
export async function listTaskDecisions(projectId: string, taskId: string) {
  await ensureSchema();
  const rows = await database()
    .prepare(
      `SELECT ${DECISION_COLUMNS} FROM task_decisions d ${DECISION_JOINS}
       WHERE d.project_id = ? AND d.task_id = ?
       ORDER BY d.created_at DESC LIMIT 20`,
    )
    .bind(projectId, taskId)
    .all<DecisionRow>();
  return rows.results.map(mapDecision).reverse();
}

/**
 * Hands the turn back to `agentId` when the card is still waiting on
 * `holderId` for a decision or an unblock. When the agent can no longer work,
 * the turn goes to its sponsor instead. With `afterChange`, nothing happens
 * unless the statement before this one changed a row.
 */
async function returnTurnStatements(
  db: D1Database,
  input: {
    projectId: string;
    taskId: string;
    agentId: string;
    holderId: string;
    responder: Responder;
    note: string;
    now: number;
    afterChange: boolean;
  },
) {
  const { projectId, taskId, agentId, responder, now } = input;
  const agent = await db
    .prepare(
      `SELECT a.sponsor_user_id, a.name, u.name AS sponsor_name FROM agents a
       JOIN users u ON u.id = a.sponsor_user_id
       WHERE a.id = ? AND a.project_id = ?`,
    )
    .bind(agentId, projectId)
    .first<{ sponsor_user_id: string; name: string; sponsor_name: string }>();
  if (!agent) return [];
  const note = input.note.slice(0, MAX_TURN_NOTE_LENGTH);
  const label = agentLabel(agent.sponsor_name, agent.name);
  return [
    db
      .prepare(
        `UPDATE tasks SET
           turn_kind = CASE WHEN ${agentActiveSql('?', 'tasks.project_id')} THEN 'agent' ELSE 'member' END,
           turn_user_id = ?,
           turn_token_id = CASE WHEN ${agentActiveSql('?', 'tasks.project_id')} THEN ? END,
           turn_reason = 'developing', turn_note = ?, turn_since = ?
         WHERE id = ? AND project_id = ? AND archived_at IS NULL AND status <> 'shipped'
           AND turn_kind = 'member' AND turn_user_id = ?
           AND turn_reason IN ('awaiting_decision', 'blocked')
           AND EXISTS (SELECT 1 FROM project_members WHERE project_id = tasks.project_id AND user_id = ?)
           AND (? = 0 OR changes() > 0)`,
      )
      .bind(
        agentId,
        now,
        agent.sponsor_user_id,
        agentId,
        now,
        agentId,
        note,
        now,
        taskId,
        projectId,
        input.holderId,
        agent.sponsor_user_id,
        input.afterChange ? 1 : 0,
      ),
    prepareTaskActivityStatement(
      db,
      {
        projectId,
        taskId,
        source: 'user',
        kind: 'turn.changed',
        actorId: responder.id,
        actorName: responder.name,
        actorLogin: responder.login,
        actorAvatarUrl: responder.avatarUrl,
        summary: `${responder.name} 答复后交还给 ${label} 继续`,
        body: note,
        metadata: {
          from: {
            kind: 'member',
            userId: input.holderId,
            tokenId: null,
            reason: null,
          },
          to: {
            kind: 'agent',
            userId: agent.sponsor_user_id,
            tokenId: agentId,
            reason: 'developing',
            label,
          },
          automatic: true,
        },
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  ];
}

/**
 * A member answers a decision, by picking an option or writing a reply. The
 * card's turn returns to the agent that asked. The person asked or a project
 * owner may answer.
 */
export async function answerDecision(input: {
  projectId: string;
  decisionId: string;
  /** When given, the decision must belong to this card. */
  taskId?: string;
  user: Responder;
  answer: string;
  /**
   * The answer was a comment on the card. The agent gets it as written and
   * judges whether it answers the question, asks again or pauses.
   */
  viaComment?: boolean;
}) {
  await ensureSchema();
  const db = database();
  const decision = await getDecision(input.projectId, input.decisionId);
  if (!decision || (input.taskId && decision.taskId !== input.taskId))
    throw new DecisionError(404, 'not_found', '决策不存在');
  if (decision.status !== 'open')
    throw new DecisionError(409, 'decision_closed', '这个决策已经答复或取消');
  const role = await db
    .prepare(
      'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
    )
    .bind(input.projectId, input.user.id)
    .first<{ role: string }>();
  if (
    !role ||
    (role.role !== 'owner' && decision.targetUserId !== input.user.id)
  )
    throw new DecisionError(
      403,
      'requires_decider',
      '请由被询问的成员或项目负责人答复',
    );
  const answer = input.answer.trim();
  if (!answer || answer.length > MAX_DECISION_ANSWER_LENGTH)
    throw new DecisionError(
      400,
      'invalid_answer',
      `答复不能为空，且不超过 ${MAX_DECISION_ANSWER_LENGTH} 字`,
    );
  const now = Math.max(Date.now(), decision.createdAt + 1);
  const answeredEvent = crypto.randomUUID();
  const statements = [
    db
      .prepare(
        `UPDATE task_decisions SET status = 'answered', answer = ?, answered_by = ?, answered_at = ?
         WHERE id = ? AND project_id = ? AND status = 'open'
         AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=task_decisions.task_id AND t.project_id=task_decisions.project_id
           AND t.turn_kind='member' AND t.turn_user_id=task_decisions.target_user_id AND t.turn_reason='awaiting_decision'
           AND t.turn_since=task_decisions.created_at AND t.archived_at IS NULL AND t.status<>'shipped')
         AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id=task_decisions.project_id AND m.user_id=?
           AND (m.user_id=task_decisions.target_user_id OR m.role='owner'))`,
      )
      .bind(
        answer,
        input.user.id,
        now,
        decision.id,
        input.projectId,
        input.user.id,
      ),
    prepareTaskActivityStatement(
      db,
      {
        id: answeredEvent,
        projectId: input.projectId,
        taskId: decision.taskId,
        source: 'user',
        kind: 'decision.answered',
        actorId: input.user.id,
        actorName: input.user.name,
        actorLogin: input.user.login,
        actorAvatarUrl: input.user.avatarUrl,
        summary: `${input.user.name} ${input.viaComment ? '在评论中' : ''}答复了 ${decision.askedBy.label} 的问题`,
        body: answer,
        metadata: {
          decisionId: decision.id,
          question: decision.question,
          ...(input.viaComment ? { via: 'comment' } : {}),
        },
        createdAt: now,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
    ...(await returnTurnStatements(db, {
      projectId: input.projectId,
      taskId: decision.taskId,
      agentId: decision.askedBy.agentId,
      // The person who was asked holds the turn, even when an owner answers.
      holderId: decision.targetUserId,
      responder: input.user,
      note: input.viaComment
        ? `问题：${decision.question}\n${input.user.name} 在卡片上评论：${answer}\n（评论可能是答复、追问或暂停，请按内容处理）`
        : `问题：${decision.question}\n答复：${answer}`,
      now,
      afterChange: true,
    })),
  ];
  const [updated] = await db.batch(statements);
  if (!updated?.meta.changes)
    throw new DecisionError(409, 'decision_closed', '这个决策已经答复或取消');
  return getDecision(input.projectId, decision.id);
}

/**
 * A comment from the member an agent handed the card to, for a decision or an
 * unblock, hands it back. The agent reads the comment and decides whether it
 * answers the question, asks something new or pauses: a follow-up costs one
 * round trip, while a reply nobody counts would leave the card stalled.
 * An open decision bound to the current turn takes the comment as its answer.
 * Returns whether the turn went back.
 */
export async function answerByComment(input: {
  projectId: string;
  taskId: string;
  user: Responder;
  body: string;
}) {
  await ensureSchema();
  const db = database();
  const body = input.body.trim().slice(0, MAX_DECISION_ANSWER_LENGTH);
  if (!body) return false;
  const waiting = await db
    .prepare(
      `SELECT t.turn_reason, t.turn_since,
         (SELECT d.id FROM task_decisions d WHERE d.task_id = t.id AND d.project_id = t.project_id
            AND d.status = 'open' AND d.target_user_id = t.turn_user_id AND d.created_at = t.turn_since
          ORDER BY d.id LIMIT 1) AS decision_id,
         (SELECT e.actor_id FROM task_events e WHERE e.task_id = t.id AND e.project_id = t.project_id
            AND e.created_at = t.turn_since AND e.source = 'agent'
            AND e.kind IN ('turn.changed', 'decision.asked')
          ORDER BY e.id LIMIT 1) AS agent_id
       FROM tasks t
       WHERE t.id = ? AND t.project_id = ? AND t.archived_at IS NULL AND t.status <> 'shipped'
         AND t.turn_kind = 'member' AND t.turn_user_id = ?
         AND t.turn_reason IN ('awaiting_decision', 'blocked')`,
    )
    .bind(input.taskId, input.projectId, input.user.id)
    .first<{
      turn_reason: string;
      turn_since: number;
      decision_id: string | null;
      agent_id: string | null;
    }>();
  if (!waiting) return false;
  if (waiting.decision_id) {
    try {
      await answerDecision({
        projectId: input.projectId,
        decisionId: waiting.decision_id,
        taskId: input.taskId,
        user: input.user,
        answer: body,
        viaComment: true,
      });
      return true;
    } catch (error) {
      if (error instanceof DecisionError) return false;
      throw error;
    }
  }
  // A handoff for a decision or an unblock without a structured question.
  if (!waiting.agent_id) return false;
  const now = Math.max(Date.now(), waiting.turn_since + 1);
  const returned = await returnTurnStatements(db, {
    projectId: input.projectId,
    taskId: input.taskId,
    agentId: waiting.agent_id,
    holderId: input.user.id,
    responder: input.user,
    note: `${input.user.name} 在卡片上评论：${body}\n（评论可能是答复、追问或暂停，请按内容处理）`,
    now,
    afterChange: true,
  });
  if (!returned.length) return false;
  // The guard matches only the turn the comment was written against, so a
  // newer turn is never taken back.
  const [, turn] = await db.batch([
    db
      .prepare(
        'UPDATE tasks SET turn_since = turn_since WHERE id = ? AND project_id = ? AND turn_since = ?',
      )
      .bind(input.taskId, input.projectId, waiting.turn_since),
    ...returned,
  ]);
  return Boolean(turn?.meta.changes);
}
