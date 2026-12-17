import { criterionVerifiers } from '@/packages/cli/bin/task-protocol.js';
export { criterionVerifiers };
export type CriterionVerifier = (typeof criterionVerifiers)[number];
export type CriterionConfiguration = {
  verifier: CriterionVerifier;
  workflow?: string;
  /** A human check that needs at least one screenshot in its evidence. */
  screenshot?: true;
};

/** Most screenshots one check's evidence can reference. */
export const MAX_CRITERION_SCREENSHOTS = 9;

export const criterionVerifierLabels: Record<CriterionVerifier, string> = {
  human: '人工',
  agent: 'Agent',
  ci: 'GitHub CI',
};

export function criterionConfiguration(
  verifier: unknown,
  workflow: unknown,
  requires?: unknown,
): CriterionConfiguration | null | undefined {
  if (
    verifier === undefined &&
    workflow === undefined &&
    requires === undefined
  )
    return undefined;
  if (!criterionVerifiers.some((option) => option === verifier)) return null;
  // Only a person can attach a screenshot, so only human checks require one.
  if (requires !== undefined && requires !== 'any' && requires !== 'screenshot')
    return null;
  if (requires === 'screenshot' && verifier !== 'human') return null;
  if (verifier === 'ci') {
    return typeof workflow === 'string' &&
      /^[1-9][0-9]{0,15}$/.test(workflow) &&
      Number.isSafeInteger(Number(workflow))
      ? { verifier, workflow }
      : null;
  }
  if (workflow !== undefined) return null;
  return requires === 'screenshot'
    ? { verifier: verifier as CriterionVerifier, screenshot: true }
    : { verifier: verifier as CriterionVerifier };
}

export function criterionEvidence(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const proof = value.trim();
  if (!proof || proof.length > 1000 + MAX_CRITERION_SCREENSHOTS * 48)
    return null;
  // The web and mini clients append each image as a separate 47-character
  // attachment token plus a newline. Keep the text budget independent.
  const lines = proof.split('\n');
  for (
    let i = 0;
    i < MAX_CRITERION_SCREENSHOTS &&
    /^attachment:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
      lines.at(-1) ?? '',
    );
    i++
  )
    lines.pop();
  return lines.join('\n').length <= 1000 ? proof : null;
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
