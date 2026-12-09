/**
 * A delivery snapshot (the `task_delivery_inputs` view) lists what a
 * submission covers: required PRs and their heads, attachments, evidence and
 * agent/CI checks. When it changes after submission the delivery is stale.
 * These helpers say what changed and name the exact current version, so a
 * reviewer can accept the card as it is now instead of waiting for an agent.
 */

type Snapshot = {
  pullRequests?: Array<[string | number, number, string | null]>;
  attachments?: string[];
  evidence?: string[];
  checks?: Array<[string, number, string | null, string | null]>;
};

function parse(snapshot: string | null): Snapshot {
  if (!snapshot) return {};
  try {
    const value = JSON.parse(snapshot) as unknown;
    return value && typeof value === 'object' ? (value as Snapshot) : {};
  } catch {
    return {};
  }
}

/** A stable token binding a snapshot to its submission (two 32-bit FNV-1a hashes). */
export function deliveryVersion(submissionId: string, snapshot: string) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([submissionId, snapshot]),
  );
  const hash = (seed: number) => {
    let value = seed >>> 0;
    for (const byte of bytes) value = Math.imul(value ^ byte, 0x01000193) >>> 0;
    return value.toString(36).padStart(7, '0');
  };
  return `${hash(0x811c9dc5)}${hash(0x9747b28c)}${bytes.length.toString(36)}`;
}

function shortEvidence(value: string) {
  return value.length > 60 ? `${value.slice(0, 57)}…` : value;
}

/** Human-readable differences between the submitted and current snapshot. */
export function describeDeliveryChanges(
  submitted: string | null,
  current: string | null,
  issueChanged = false,
): string[] {
  const before = parse(submitted);
  const after = parse(current);
  const changes: string[] = [];

  const prKey = (pr: [string | number, number, string | null]) =>
    `${pr[0]}:${pr[1]}`;
  const beforePrs = new Map(
    (before.pullRequests ?? []).map((pr) => [prKey(pr), pr]),
  );
  const afterPrs = new Map(
    (after.pullRequests ?? []).map((pr) => [prKey(pr), pr]),
  );
  for (const [key, pr] of afterPrs) {
    const old = beforePrs.get(key);
    if (!old) changes.push(`新增必需 PR #${pr[1]}`);
    else if (old[2] !== pr[2]) changes.push(`必需 PR #${pr[1]} 有新提交`);
  }
  for (const [key, pr] of beforePrs)
    if (!afterPrs.has(key)) changes.push(`移除必需 PR #${pr[1]}`);

  const added = (a: string[] = [], b: string[] = []) =>
    b.filter((value) => !a.includes(value));
  const attachmentsAdded = added(before.attachments, after.attachments).length;
  const attachmentsRemoved = added(
    after.attachments,
    before.attachments,
  ).length;
  if (attachmentsAdded) changes.push(`新增 ${attachmentsAdded} 个附件`);
  if (attachmentsRemoved) changes.push(`移除 ${attachmentsRemoved} 个附件`);
  for (const value of added(before.evidence, after.evidence))
    changes.push(`新增证据：${shortEvidence(value)}`);
  for (const value of added(after.evidence, before.evidence))
    changes.push(`移除证据：${shortEvidence(value)}`);

  const checkKey = (check: [string, number, string | null, string | null]) =>
    JSON.stringify(check);
  const beforeChecks = new Set((before.checks ?? []).map(checkKey));
  const changedChecks = (after.checks ?? []).filter(
    (check) => !beforeChecks.has(checkKey(check)),
  ).length;
  const removedChecks = (before.checks ?? []).filter(
    (check) => !(after.checks ?? []).some((next) => next[0] === check[0]),
  ).length;
  if (changedChecks) changes.push(`${changedChecks} 个 Agent/CI 验收项有变化`);
  if (removedChecks) changes.push(`移除 ${removedChecks} 个 Agent/CI 验收项`);

  if (issueChanged || changes.length === 0)
    changes.push('关联的 Issue 状态有变化');
  return changes;
}
