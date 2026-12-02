// Executable negative controls: each edit must match once, fail its targeted
// regression, and restore the exact original bytes, including on interruption.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const controls = [
  {
    file: 'lib/stage-reviews.ts',
    from: "actor.kind === 'human' &&",
    to: 'true &&',
    test: 'lets the reviewer waive a required stage',
  },
  {
    file: 'lib/stage-reviews.ts',
    from: 'version = previous.revision + 1',
    to: 'version = previous.revision',
    test: 'returns and resubmits',
  },
  {
    file: 'lib/stage-reviews.ts',
    from: "input.action === 'approve' && present(previous).state === 'stale'",
    to: 'false',
    test: 'isolates snapshots',
  },
  {
    file: 'lib/stage-review-snapshot.ts',
    from: "r.status <> 'accepted'",
    to: "r.status = 'accepted'",
    test: 'blocks whole-card completion',
  },
  {
    file: 'lib/stage-reviews.ts',
    from: 'AND (${stageSnapshotSql}) = ?\n      ${input.action',
    to: 'OR (? IS NOT NULL)\n      ${input.action',
    test: 'atomically rejects delivery changes',
  },
];
for (const [index, control] of controls.entries()) {
  const original = readFileSync(control.file, 'utf8');
  const occurrences = original.split(control.from).length - 1;
  if (occurrences !== 1)
    throw new Error(
      `Control ${index + 1}: expected one anchor, found ${occurrences}`,
    );
  let result;
  try {
    writeFileSync(control.file, original.replace(control.from, control.to));
    result = spawnSync(
      process.execPath,
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        'tests/stage-reviews.test.ts',
        '-t',
        control.test,
      ],
      { encoding: 'utf8' },
    );
  } finally {
    writeFileSync(control.file, original);
  }
  if (
    result.error ||
    result.status === null ||
    result.status === 0 ||
    !(result.stdout + result.stderr).includes('AssertionError')
  )
    throw new Error(
      `Control ${index + 1} not killed by a test assertion: ${result.stdout}\n${result.stderr}`,
    );
  console.log(`KILLED ${index + 1}: ${control.test}`);
}
console.log(
  `PASS ${controls.length}/${controls.length} stage negative controls`,
);
