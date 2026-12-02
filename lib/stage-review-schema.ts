import { z } from 'zod';
const ids = z
  .array(z.string().trim().min(1).max(300))
  .max(30)
  .refine((v) => new Set(v).size === v.length);
export const stagePlanSchema = z.object({
  title: z.string().trim().min(1).max(160),
  scope: z.string().trim().min(1).max(4000),
  reviewerId: z.string().min(1).max(80),
  acceptanceIds: ids.default([]),
  pullRequests: ids.default([]),
  evidence: z.array(z.string().trim().min(1).max(4000)).min(1).max(20),
  required: z.boolean().default(true),
});
const key = { taskId: z.string().min(1).max(80), id: z.uuid() };
export const stageCommandSchema = z.discriminatedUnion('action', [
  stagePlanSchema.extend({
    ...key,
    action: z.literal('create'),
    convertSubmissionId: z.string().min(1).max(80).optional(),
  }),
  z.object({
    ...key,
    action: z.literal('resubmit'),
    revision: z.number().int().positive(),
    evidence: z.array(z.string().trim().min(1).max(4000)).min(1).max(20),
  }),
  z.object({
    ...key,
    action: z.enum(['approve', 'request_changes', 'waive']),
    revision: z.number().int().positive(),
    note: z.string().trim().min(1).max(2000),
  }),
]);
export type StagePlan = z.infer<typeof stagePlanSchema>;
export type StageCommand = z.infer<typeof stageCommandSchema>;
export type StageReview = StagePlan & {
  id: string;
  taskId: string;
  revision: number;
  state: 'pending' | 'stale' | 'accepted' | 'returned';
  status: 'pending' | 'accepted' | 'returned';
  submittedAt: number;
  note: string | null;
  submitterId: string;
  submitterUserId: string;
  submitterKind: 'human' | 'agent';
};
