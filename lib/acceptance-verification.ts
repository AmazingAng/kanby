import { criterionVerifiers } from '@/packages/cli/bin/task-protocol.js';
export { criterionVerifiers };
export type CriterionVerifier = (typeof criterionVerifiers)[number];
export type CriterionConfiguration = {
  verifier: CriterionVerifier;
  workflow?: string;
};

export const criterionVerifierLabels: Record<CriterionVerifier, string> = {
  human: '人工',
  agent: 'Agent',
  ci: 'GitHub CI',
};

export function criterionConfiguration(
  verifier: unknown,
  workflow: unknown,
): CriterionConfiguration | null | undefined {
  if (verifier === undefined && workflow === undefined) return undefined;
  if (!criterionVerifiers.some((option) => option === verifier)) return null;
  if (verifier === 'ci') {
    return typeof workflow === 'string' &&
      /^[1-9][0-9]{0,15}$/.test(workflow) &&
      Number.isSafeInteger(Number(workflow))
      ? { verifier, workflow }
      : null;
  }
  return workflow === undefined
    ? { verifier: verifier as CriterionVerifier }
    : null;
}

export function criterionEvidence(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 1000)
    return null;
  return value.trim();
}

export class CriterionVerificationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CriterionVerificationError';
  }
}
