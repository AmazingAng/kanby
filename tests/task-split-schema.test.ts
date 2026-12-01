import { expect, it } from 'vitest';
import fc from 'fast-check';
import { parseSplitPlan } from '@/lib/task-split-schema';

it('normalizes legacy titles without silently accepting conflicting input formats', () => {
  expect(parseSplitPlan({ titles: [' C '] })).toMatchObject([
    { title: 'C', acceptanceIds: [], pullRequests: [], evidence: [] },
  ]);
  expect(
    parseSplitPlan({ titles: ['C'], children: [{ title: 'D' }] }),
  ).toBeNull();
  expect(parseSplitPlan({})).toBeNull();
  expect(
    parseSplitPlan({ children: [{ title: 'C', verifier: 'agent' }] }),
  ).toBeNull();
});
it('rejects duplicate PRs within a child, malformed roles, and oversized batches', () => {
  const pr = { url: 'https://github.com/acme/service/pull/1' };
  expect(
    parseSplitPlan({ children: [{ title: 'C', pullRequests: [pr, pr] }] }),
  ).toBeNull();
  expect(
    parseSplitPlan({
      children: [
        { title: 'C', pullRequests: [{ ...pr, deliveryRole: 'optional' }] },
      ],
    }),
  ).toBeNull();
  expect(
    parseSplitPlan({
      children: Array.from({ length: 21 }, () => ({ title: 'C' })),
    }),
  ).toBeNull();
});
it('every accepted plan assigns each requirement to at most one child', () => {
  fc.assert(
    fc.property(
      fc.array(fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 6 }), {
        minLength: 1,
        maxLength: 20,
      }),
      (groups) => {
        const ids = groups.flat();
        const plan = parseSplitPlan({
          children: groups.map((group, index) => ({
            title: `Child ${index}`,
            acceptanceIds: group.map(String),
          })),
        });
        expect(Boolean(plan)).toBe(new Set(ids).size === ids.length);
        if (plan)
          expect(plan.flatMap((child) => child.acceptanceIds)).toEqual(
            ids.map(String),
          );
      },
    ),
  );
});
