import { splitPlanSchema } from '@/lib/task-split-schema';
import { z } from 'zod';
import { MAX_TASK_BRIEF_LENGTH } from '@/lib/task-brief-row';

import {
  criterionEvidence,
  criterionConfiguration,
} from '@/lib/acceptance-verification';
import {
  archiveReasons,
  criterionVerifiers,
  taskStatuses,
  taskTags,
  maxDeliveryEvidence,
  maxDeliveryEvidenceLength,
} from '@/packages/cli/bin/task-protocol.js';
import {
  MAX_COMMENT_LENGTH,
  MAX_TURN_NOTE_LENGTH,
  TURN_REASONS,
} from '@/lib/task-turn';
import {
  MAX_DECISION_ANSWER_LENGTH,
  MAX_DECISION_OPTION_LENGTH,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_LENGTH,
} from '@/lib/task-decision-limits';

import { workTypes, priorities } from '@/lib/task-relation-row';

const classification = z.object({
  workType: z.enum(workTypes),
  priority: z.enum(priorities).nullable(),
});
export const webCreateKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const classificationChanges = classification
  .partial()
  .strict()
  .refine(
    (changes) =>
      changes.workType !== undefined || changes.priority !== undefined,
  );
const relation = z
  .object({
    kind: z.enum(['fixes', 'related']),
    target: z.string().trim().min(1).max(80),
  })
  .strict();
export const createWorkSchema = classification
  .partial()
  .extend({ relation: relation.optional() });
const classify = classification.extend({
  type: z.literal('classify'),
  taskId: z.string().min(1),
  expected: classification,
});
const relate = z.object({
  type: z.literal('relate'),
  taskId: z.string().min(1),
  relation,
  remove: z.boolean().optional(),
});
export function parseWorkAction(taskId: string, body: Record<string, unknown>) {
  return z
    .discriminatedUnion('type', [classify, relate])
    .safeParse({ ...body, type: body.action, taskId });
}
// Hash only the caller's intent for replay. Resolve omitted values from the
// snapshot read by PATCH and keep the same compare-and-set as explicit edits.
export function parseAgentWorkAction(
  task: { id: string } & Partial<z.infer<typeof classification>>,
  body: Record<string, unknown>,
) {
  if (body.action !== 'classify' || !('changes' in body))
    return parseWorkAction(task.id, body);
  const changes = classificationChanges.safeParse(body.changes);
  if (
    !changes.success ||
    'expected' in body ||
    'workType' in body ||
    'priority' in body
  )
    return { success: false as const };
  const expected = {
    workType: task.workType ?? 'task',
    priority: task.priority ?? null,
  };
  return parseWorkAction(task.id, {
    action: 'classify',
    expected,
    ...expected,
    ...changes.data,
  });
}
export const delegationSchema = z
  .object({
    agentId: z.string().min(1).max(80).nullable(),
    since: z.number().int().nonnegative().nullable(),
  })
  .strict();
const identifier = z.string().min(1);
const revision = z.number().int().positive();
const status = z.enum(taskStatuses);
const title = z.string().min(1).max(160);
const due = z.string().max(40).optional();
const evidence = z.string().min(1).max(maxDeliveryEvidenceLength);
const task = { taskId: identifier };
// The exact current delivery a reviewer accepts when it changed after submission.
const deliveryVersion = z.string().regex(/^[0-9a-z]{8,40}$/);
const check = {
  ...task,
  id: identifier,
  expectedUpdatedAt: revision,
  expectedTaskUpdatedAt: revision,
};
const configuration = z
  .object({
    verifier: z.enum(criterionVerifiers),
    workflow: z.string().optional(),
    screenshot: z.literal(true).optional(),
  })
  .refine((value) =>
    Boolean(
      criterionConfiguration(
        value.verifier,
        value.workflow,
        value.screenshot ? 'screenshot' : undefined,
      ),
    ),
  )
  .optional();
const target = z.object({
  kind: z.enum(['member', 'agent']),
  userId: identifier,
  tokenId: identifier.nullable(),
});

const memberId = z.string().trim().min(1).max(80);
const ownerIds = z
  .array(memberId)
  .min(1)
  .max(3)
  .refine((ids) => new Set(ids).size === ids.length);

export function parseCreateAssignment(body: Record<string, unknown>) {
  return z
    .object({
      ownerIds: ownerIds.optional(),
      ownerId: memberId.optional(),
      turnUserId: memberId.optional(),
    })
    .transform(({ ownerIds, ownerId, turnUserId }) => ({
      ownerIds: ownerIds ?? (ownerId ? [ownerId] : undefined),
      turnUserId,
    }))
    .safeParse(body);
}

export const approvalDetailsSchema = z.object({
  note: z.string().trim().max(2000).optional(),
  evidence: z
    .array(z.string().trim().min(1).max(maxDeliveryEvidenceLength))
    .max(maxDeliveryEvidence)
    .transform((items) => [...new Set(items)])
    .optional(),
});
export type TaskApprovalDetails = z.infer<typeof approvalDetailsSchema>;

export const taskCommandSchema = z.discriminatedUnion('type', [
  classify,
  relate,
  z.object({
    type: z.literal('split'),
    ...task,
    expectedUpdatedAt: revision,
    children: splitPlanSchema,
  }),
  z.object({
    type: z.literal('create'),
    ...createWorkSchema.shape,
    webCreateKey: webCreateKeySchema.optional(),
    title,
    status,
    due,
    note: z.string().max(2000).optional(),
    ownerIds: ownerIds.optional(),
    turnUserId: memberId.optional(),
  }),
  z.object({
    type: z.literal('update'),
    ...task,
    title,
    note: z.string().max(2000),
    tag: z.enum(taskTags),
    ownerIds: z
      .array(identifier)
      .min(1)
      .max(3)
      .refine((ids) => new Set(ids).size === ids.length),
    due,
    status: status.optional(),
    expectedUpdatedAt: revision,
    editSessionId: z.string().optional(),
    acceptCurrentVersion: deliveryVersion.optional(),
  }),
  z.object({
    type: z.literal('reorder'),
    items: z
      .array(
        z.object({
          id: z.string().max(80),
          status,
          position: z.number().int().nonnegative(),
          updatedAt: z.number().int().optional(),
        }),
      )
      .max(500)
      .refine(
        (items) => new Set(items.map((item) => item.id)).size === items.length,
      ),
    movedTaskId: z.string().optional(),
  }),
  z.object({
    type: z.literal('archive'),
    ...task,
    expectedUpdatedAt: revision,
    reason: z.enum(archiveReasons).optional(),
  }),
  z.object({
    type: z.literal('restore'),
    ...task,
    expectedUpdatedAt: revision,
  }),
  z.object({
    type: z.literal('approve'),
    ...task,
    expectedUpdatedAt: revision,
    expectedSubmissionId: identifier.max(120).optional(),
    approval: approvalDetailsSchema.optional(),
    acceptCurrentVersion: deliveryVersion.optional(),
    mode: z.enum(['submission', 'mini_legacy']),
  }),
  z.object({
    type: z.literal('request_changes'),
    ...task,
    expectedUpdatedAt: revision,
    expectedSubmissionId: identifier.max(120).optional(),
    reason: z.string().min(1).max(1000),
  }),
  z.object({
    type: z.literal('submit'),
    ...task,
    acceptorId: identifier,
    acceptorAgentId: identifier.nullable().optional(),
    note: z.string().max(MAX_TURN_NOTE_LENGTH).nullable(),
    evidence: z.array(evidence).max(maxDeliveryEvidence),
    release: z.boolean(),
  }),
  z.object({ type: z.literal('evidence.add'), ...task, evidence }),
  z.object({
    type: z.literal('withdraw'),
    ...task,
    reason: z.string().max(MAX_TURN_NOTE_LENGTH).nullable(),
  }),
  z.object({
    type: z.literal('comment'),
    ...task,
    body: z.string().min(1).max(MAX_COMMENT_LENGTH),
  }),
  z.object({
    type: z.literal('ask'),
    ...task,
    targetUserId: identifier.nullable().optional(),
    question: z.string().trim().min(1).max(MAX_DECISION_QUESTION_LENGTH),
    options: z
      .array(z.string().trim().min(1).max(MAX_DECISION_OPTION_LENGTH))
      .max(MAX_DECISION_OPTIONS),
  }),
  z.object({
    type: z.literal('decision.answer'),
    ...task,
    decisionId: identifier,
    answer: z.string().trim().min(1).max(MAX_DECISION_ANSWER_LENGTH),
  }),
  z.object({
    type: z.literal('dependency.set'),
    ...task,
    blockerTaskId: identifier.max(80),
    remove: z.boolean(),
  }),
  z.object({
    type: z.literal('brief.set'),
    ...task,
    brief: z.string().max(MAX_TASK_BRIEF_LENGTH * 2),
  }),
  z.object({
    type: z.literal('agent.assign'),
    ...task,
    agentId: identifier.max(80).nullable(),
  }),
  z.object({
    type: z.literal('handoff'),
    delegate: delegationSchema.optional(),
    ...task,
    target: target.nullable(),
    reason: z.enum(TURN_REASONS).nullable(),
    note: z.string().max(MAX_TURN_NOTE_LENGTH).nullable(),
  }),
  z.object({
    type: z.literal('checklist.add'),
    ...task,
    body: z.string().min(1).max(240),
    expectedTaskUpdatedAt: revision,
    configuration,
  }),
  z.object({
    type: z.literal('checklist.update'),
    ...check,
    body: z.string().min(1).max(240).optional(),
    completed: z.boolean().optional(),
    configuration,
    evidence: z
      .string()
      .refine((value) => Boolean(criterionEvidence(value)))
      .optional(),
  }),
  z.object({ type: z.literal('checklist.remove'), ...check }),
]);

export type TaskCommand = z.infer<typeof taskCommandSchema>;
