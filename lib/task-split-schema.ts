import { z } from 'zod';

const id = z.string().trim().min(1).max(120);
export const splitChildSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    note: z.string().max(2000).default(''),
    acceptanceIds: z.array(id).max(100).default([]),
    reviewerId: id.optional(),
    pullRequests: z
      .array(
        z
          .object({
            url: z.url().max(500),
            deliveryRole: z.enum(['required', 'reference']).default('required'),
          })
          .strict(),
      )
      .max(30)
      .default([]),
    evidence: z.array(z.string().min(1).max(500)).max(12).default([]),
  })
  .strict();
export const splitPlanSchema = z
  .array(splitChildSchema)
  .min(1)
  .max(20)
  .superRefine((children, ctx) => {
    const seen = new Set<string>();
    for (const child of children) {
      for (const id of child.acceptanceIds) {
        if (seen.has(id))
          ctx.addIssue({
            code: 'custom',
            message: 'Each acceptance item may be moved only once',
          });
        seen.add(id);
      }
      if (
        new Set(child.pullRequests.map((pr) => pr.url)).size !==
        child.pullRequests.length
      )
        ctx.addIssue({ code: 'custom', message: 'Duplicate PR in child' });
    }
  });
export type SplitChild = z.infer<typeof splitChildSchema>;
export type SplitChildInput = z.input<typeof splitChildSchema>;
export function parseSplitPlan(body: { children?: unknown; titles?: unknown }) {
  if (body.children !== undefined && body.titles !== undefined) return null;
  const parsed = splitPlanSchema.safeParse(
    body.children ??
      (Array.isArray(body.titles)
        ? body.titles.map((title) => ({ title }))
        : null),
  );
  return parsed.success ? parsed.data : null;
}
