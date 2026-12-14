import { z } from 'zod';
import { authenticateAgent } from '@/lib/agent';
import { database } from '@/lib/db';
import {
  isJsonContentType,
  readJsonObjectWithLimit,
} from '@/lib/request-limits';
import { prepareTaskActivityStatement } from '@/lib/task-activity';
import { waitingOnBlockerSql } from '@/lib/task-blockers';
import { pendingSubmissionSql } from '@/lib/task-submissions';

export const dynamic = 'force-dynamic';

const target = {
  project: z.string().min(1).max(128),
  ref: z.string().regex(/^KANBY-[1-9]\d{0,8}$/),
};
const command = z.discriminatedUnion('action', [
  z.object({ ...target, action: z.literal('take') }).strict(),
  z.object({ ...target, action: z.literal('renew'), runId: z.uuid() }).strict(),
  z
    .object({
      ...target,
      action: z.literal('finish'),
      runId: z.uuid(),
      success: z.boolean(),
    })
    .strict(),
]);
const fail = (status: number, code: string, message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });
const ok = (state: string, runId?: string) =>
  Response.json(
    { ok: true, data: { state, runId } },
    { headers: { 'Cache-Control': 'no-store' } },
  );
const lost = () =>
  fail(409, 'run_lost', 'This execution no longer owns the lease');

// Never launch from a recommendation, a mention or a generic sponsor turn.
// The claim and its durable one-attempt-per-turn receipt commit together.
const eligible = `status!='shipped' AND archived_at IS NULL AND agent_id=?
  AND turn_kind='agent' AND turn_token_id=agent_id AND turn_user_id=? AND turn_reason='developing'
  AND turn_since IS NOT NULL AND NOT ${waitingOnBlockerSql('tasks')} AND NOT ${pendingSubmissionSql}
  AND EXISTS (SELECT 1 FROM agents a
    JOIN agent_tokens k ON k.agent_id=a.id AND k.project_id=a.project_id
    JOIN project_members m ON m.project_id=a.project_id AND m.user_id=a.sponsor_user_id
    WHERE a.id=tasks.agent_id AND a.project_id=tasks.project_id AND a.status='active'
      AND a.sponsor_user_id=tasks.turn_user_id AND k.id=? AND k.revoked_at IS NULL
      AND (k.expires_at IS NULL OR k.expires_at>?) AND instr(','||k.scopes||',',',task:write,')>0)`;

export async function POST(request: Request) {
  const auth = await authenticateAgent(request, 'task:write');
  if (!auth)
    return fail(401, 'unauthorized', 'A project write token is required');
  if (!isJsonContentType(request))
    return fail(415, 'invalid_content', 'JSON required');
  const body = await readJsonObjectWithLimit(request, 2048);
  const parsed = command.safeParse(body.ok ? body.body : null);
  if (!parsed.success)
    return fail(400, 'invalid_request', 'Invalid runner request');
  const input = parsed.data;
  if (input.project !== auth.projectSlug)
    return fail(403, 'project_mismatch', 'Check the project and credential');
  const db = database();
  const task = await db
    .prepare(
      'SELECT id,status,archived_at,turn_since FROM tasks WHERE project_id=? AND task_number=?',
    )
    .bind(auth.projectId, Number(input.ref.slice(6)))
    .first<{
      id: string;
      status: string;
      archived_at: number | null;
      turn_since: number | null;
    }>();
  if (!task) return fail(404, 'not_found', 'Unknown task');
  const now = Date.now();
  const until = now + 120000;
  const eligibility = [auth.agentId, auth.userId, auth.credentialId, now];
  const actor = {
    taskId: task.id,
    projectId: auth.projectId,
    source: 'agent' as const,
    actorId: auth.agentId,
    actorName: auth.agentName,
    actorLogin: auth.userLogin,
    actorAvatarUrl: auth.userAvatarUrl,
    createdAt: now,
  };
  if (input.action === 'take') {
    if (task.status === 'shipped' || task.archived_at !== null)
      return ok('done');
    const runId = crypto.randomUUID();
    const key = `runner:${task.id}:${task.turn_since}`;
    const [claim] = await db.batch([
      db
        .prepare(`INSERT INTO task_agent_claims(task_id,project_id,token_id,agent_name,lease_expires_at,created_at,updated_at)
      SELECT id,project_id,agent_id,?,?,?,? FROM tasks WHERE id=? AND project_id=? AND turn_since=? AND ${eligible}
        AND NOT EXISTS (SELECT 1 FROM task_events WHERE project_id=tasks.project_id AND dedupe_key=?)
      ON CONFLICT(task_id) DO UPDATE SET token_id=excluded.token_id,agent_name=excluded.agent_name,
        lease_expires_at=excluded.lease_expires_at,created_at=excluded.created_at,updated_at=excluded.updated_at
      WHERE task_agent_claims.lease_expires_at<=?`)
        .bind(
          auth.agentName,
          until,
          now,
          now,
          task.id,
          auth.projectId,
          task.turn_since,
          ...eligibility,
          key,
          now,
        ),
      prepareTaskActivityStatement(
        db,
        {
          ...actor,
          id: runId,
          kind: 'runner.started',
          dedupeKey: key,
          summary: `${auth.agentName} 的 Runner 已接单`,
        },
        { onlyIfPreviousStatementChanged: true },
      ),
    ]);
    return claim.meta.changes ? ok('claimed', runId) : ok('idle');
  }
  // A delayed process may never release the next process's claim, even
  // when both runners share a durable Agent identity.
  const held = `task_id=? AND project_id=? AND token_id=? AND EXISTS (
    SELECT 1 FROM task_events e WHERE e.id=? AND e.project_id=task_agent_claims.project_id
      AND e.task_id=task_agent_claims.task_id AND e.kind='runner.started'
      AND e.actor_id=task_agent_claims.token_id AND e.created_at=task_agent_claims.created_at
      AND NOT EXISTS (SELECT 1 FROM task_events f WHERE f.project_id=e.project_id AND f.dedupe_key='runner-finish:'||e.id))`;
  const lease = [task.id, auth.projectId, auth.agentId, input.runId];
  if (input.action === 'renew') {
    const renewed = await db
      .prepare(`UPDATE task_agent_claims SET lease_expires_at=?,updated_at=?
      WHERE ${held} AND lease_expires_at>? AND EXISTS(SELECT 1 FROM tasks WHERE id=task_agent_claims.task_id
      AND ${eligible} AND EXISTS(SELECT 1 FROM task_events e WHERE e.id=? AND e.dedupe_key='runner:'||tasks.id||':'||tasks.turn_since))`)
      .bind(until, now, ...lease, now, ...eligibility, input.runId)
      .run();
    return renewed.meta.changes ? ok('active') : lost();
  }
  const [released] = await db.batch([
    db.prepare(`DELETE FROM task_agent_claims WHERE ${held}`).bind(...lease),
    prepareTaskActivityStatement(
      db,
      {
        ...actor,
        kind: input.success ? 'runner.finished' : 'runner.failed',
        summary: input.success
          ? '本地程序已退出，认领已释放'
          : '本地程序执行失败，请检查后重新委派',
        dedupeKey: 'runner-finish:' + input.runId,
        correlationId: input.runId,
      },
      { onlyIfPreviousStatementChanged: true },
    ),
  ]);
  return released.meta.changes ? ok('finished') : lost();
}
