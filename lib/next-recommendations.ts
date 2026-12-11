import type { AgentIdentity } from '@/lib/agent';
import { database, ensureSchema } from '@/lib/db';
import { waitingOnBlockerSql } from '@/lib/task-blockers';
import { versionMatchesSql } from '@/lib/task-submissions';
import { taskRef } from '@/lib/turns';

const instructions = {
  resubmit: [
    '你提交的交付在等待验收期间有了变化',
    '用 kanby task context 核对变化，补齐证据后重新提交验收。',
  ],
  mention: ['有一条给你的未处理 @', '阅读对话，回应提到你的事项。'],
  turn: ['开发轮次交给了你', '查看交接说明和认领状态，继续开发。'],
  review: ['轮到你复核', '查看交付证据，再决定如何回应。'],
  decision: [
    '轮到你处理决策或阻塞',
    '阅读交接问题，回复结论或说明还需要谁协助。',
  ],
  answer: ['你的问题已有答复', '阅读轮次备注里的答复，按结论继续开发。'],
  resume: ['你持有这张卡的有效认领', '继续已认领的工作。'],
  owned: ['这张卡由你负责', '认领后继续推进。'],
  reclaim: ['你上次的认领已到期', '确认仍可接手，再重新认领。'],
  claim: ['这张卡可以认领', '阅读任务范围，决定接手后再认领。'],
} as const;

export async function nextRecommendations(identity: AgentIdentity) {
  if (!identity.scopes.has('task:write'))
    return {
      recommendation: null,
      alternatives: [],
      emptyReason: '当前凭证只有读取权限。',
    };
  await ensureSchema();
  // One row per card before applying the limit, independent of inbox pagination.
  const result = await database()
    .prepare(
      `
    WITH me AS (SELECT ? AS project, ? AS member, ? AS agent, ? AS now),
    mentions AS (
      SELECT m.task_id, min(m.created_at) AS since
      FROM task_mentions m, me
      WHERE m.project_id = me.project AND m.target_user_id = me.member
        AND m.target_kind = 'agent' AND (m.target_token_id IS NULL OR m.target_token_id = me.agent)
        AND m.resolved_at IS NULL GROUP BY m.task_id
    ), cards AS (
      SELECT t.*, me.agent AS me_agent, m.since AS mentioned_since, c.created_at AS claimed_since,
        c.token_id = me.agent AS own_claim, c.lease_expires_at > me.now AS live_claim,
        t.turn_user_id = me.member AS my_member,
        t.agent_id = me.agent AS own_card,
        (SELECT coalesce((SELECT e.created_at FROM task_events e WHERE e.id = 'stale:' || s.id), s.submitted_at)
          FROM task_submissions s WHERE s.task_id = t.id AND s.project_id = t.project_id
            AND s.status = 'pending' AND s.submitter_token_id = me.agent
            AND NOT (${versionMatchesSql})) AS stale_since,
        t.agent_id IS NOT NULL AND t.agent_id <> me.agent AND EXISTS (
          SELECT 1 FROM agents oa
          JOIN project_members opm ON opm.project_id = oa.project_id AND opm.user_id = oa.sponsor_user_id
          WHERE oa.id = t.agent_id AND oa.project_id = t.project_id AND oa.status = 'active'
            AND EXISTS (SELECT 1 FROM agent_tokens oat WHERE oat.agent_id = oa.id
              AND oat.revoked_at IS NULL AND (oat.expires_at IS NULL OR oat.expires_at > me.now))
        ) AS others_card,
        t.turn_kind = 'agent' AND t.turn_user_id = me.member
          AND (t.turn_token_id IS NULL OR t.turn_token_id = me.agent) AS my_turn
      FROM tasks t JOIN me ON me.project = t.project_id
      LEFT JOIN mentions m ON m.task_id = t.id
      LEFT JOIN task_agent_claims c ON c.project_id = t.project_id AND c.task_id = t.id
      WHERE t.archived_at IS NULL AND t.status <> 'shipped'
    ), candidates AS (
      SELECT id, task_number, title, due,
        CASE
          WHEN stale_since IS NOT NULL THEN 'resubmit'
          WHEN mentioned_since IS NOT NULL THEN 'mention'
          WHEN my_turn AND turn_reason IN ('awaiting_review','awaiting_acceptance') THEN 'review'
          WHEN my_turn AND turn_reason IN ('blocked','awaiting_decision') THEN 'decision'
          WHEN live_claim AND NOT own_claim THEN NULL
          -- A card waiting for another card is not offered for development;
          -- Kanby hands its turn back once the wait is over.
          WHEN ${waitingOnBlockerSql('cards')} THEN NULL
          WHEN my_turn AND turn_reason = 'developing' AND EXISTS (
              SELECT 1 FROM task_decisions d WHERE d.task_id = cards.id AND d.asker_agent_id = me_agent
                AND d.status = 'answered' AND d.answered_at = cards.turn_since) THEN 'answer'
          WHEN my_turn AND turn_reason = 'developing' THEN 'turn'
          WHEN turn_kind IS NULL OR (turn_kind = 'member' AND my_member AND turn_reason = 'developing'
              AND (own_claim OR (status = 'ideas' AND turn_since = created_at AND turn_note IS NULL)))
            THEN CASE
              WHEN EXISTS (SELECT 1 FROM task_submissions s WHERE s.task_id = cards.id AND s.status = 'pending') THEN NULL
              WHEN own_claim AND live_claim THEN 'resume'
              WHEN own_card THEN 'owned'
              WHEN own_claim THEN 'reclaim'
              -- Another available agent is responsible for this card.
              WHEN others_card THEN NULL
              ELSE 'claim' END
        END AS action,
        coalesce(stale_since, mentioned_since, CASE WHEN my_turn THEN turn_since WHEN own_claim THEN claimed_since END, created_at) AS since
      FROM cards
    )
    SELECT * FROM candidates WHERE action IS NOT NULL
    ORDER BY CASE action WHEN 'resume' THEN 1 WHEN 'owned' THEN 1 WHEN 'reclaim' THEN 1 WHEN 'claim' THEN 2 ELSE 0 END,
      date(due) IS NULL, date(due), since, id LIMIT 6`,
    )
    .bind(identity.projectId, identity.userId, identity.tokenId, Date.now())
    .all<{
      id: string;
      task_number: number | null;
      title: string;
      due: string | null;
      action: keyof typeof instructions;
      since: number;
    }>();
  const choices = result.results.map((row) => {
    const ref = taskRef(row);
    const [reason, nextAction] = instructions[row.action];
    return {
      taskId: row.id,
      ref,
      title: row.title,
      due: row.due,
      since: row.since,
      action: row.action,
      reason,
      nextAction,
      command: `kanby task get ${row.task_number ? ref : row.id}`,
    };
  });
  return {
    recommendation: choices[0] ?? null,
    alternatives: choices.slice(1),
    emptyReason: choices.length
      ? null
      : '当前没有轮到你、由你负责或可认领的卡片。',
  };
}
