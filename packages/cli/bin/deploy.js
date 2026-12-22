import { execFileSync } from 'node:child_process';

// `kanby deploy record` tells Kanby which commit an environment now runs.
// Kanby lists the merged PRs on the project's cards that are not live there
// yet; this command finds which of them the commit contains, from the local
// git history, so cards can show "已上线" next to each delivery PR.

const HISTORY_LIMIT = 20000;

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/** "owner/name" from a GitHub remote URL (https or ssh), else null. */
export function repositoryFromRemote(url) {
  const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
    String(url ?? '').trim(),
  );
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * PR numbers merged into first-parent history, from `%H<TAB>%s` lines:
 * squash merges end with "(#N)", merge commits start "Merge pull request #N".
 * Rebase merges leave no trace and are not detected.
 */
export function mergedPullRequests(log) {
  const merged = new Map();
  for (const line of String(log).split('\n')) {
    const [sha, ...rest] = line.split('\t');
    const subject = rest.join('\t');
    const number =
      /\(#(\d+)\)\s*$/.exec(subject)?.[1] ??
      /^Merge pull request #(\d+)\b/.exec(subject)?.[1];
    if (sha && number && !merged.has(Number(number)))
      merged.set(Number(number), sha);
  }
  return merged;
}

function flag(args, name) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--'))
    throw new Error(`--${name} requires a value`);
  return value;
}

export async function deployCommand(args, api, { cwd = process.cwd() } = {}) {
  const command = args[0];
  const environment = flag(args, 'env') ?? 'production';
  const json = args.includes('--json');
  if (command === 'pending') {
    const data = await api(
      `/api/v1/releases?${new URLSearchParams({ environment })}`,
    );
    console.log(
      json
        ? JSON.stringify(data, null, 2)
        : data.pending.length
          ? data.pending
              .map((pr) => `${pr.repository}#${pr.number}\t${pr.url}`)
              .join('\n')
          : `No merged PRs waiting for ${environment}`,
    );
    return;
  }
  if (command !== 'record')
    throw new Error(
      'Usage: kanby deploy record --env <name> [--commit <rev>] [--repo owner/name] [--json] | kanby deploy pending [--env <name>] [--json]',
    );
  const commit = git(
    ['rev-parse', '--verify', `${flag(args, 'commit') ?? 'HEAD'}^{commit}`],
    cwd,
  );
  const repository =
    flag(args, 'repo') ??
    repositoryFromRemote(git(['remote', 'get-url', 'origin'], cwd));
  if (!repository)
    throw new Error(
      'Cannot tell the GitHub repository; pass --repo owner/name',
    );
  const { pending } = await api(
    `/api/v1/releases?${new URLSearchParams({ environment })}`,
  );
  const merged = mergedPullRequests(
    git(
      [
        'log',
        '--first-parent',
        `--max-count=${HISTORY_LIMIT}`,
        '--format=%H%x09%s',
        commit,
      ],
      cwd,
    ),
  );
  const pullRequests = pending
    .filter(
      (pr) =>
        pr.repository.toLowerCase() === repository.toLowerCase() &&
        merged.has(pr.number),
    )
    .map((pr) => pr.number);
  const data = await api('/api/v1/releases', {
    method: 'POST',
    body: JSON.stringify({ environment, commit, repository, pullRequests }),
  });
  console.log(
    json
      ? JSON.stringify(data, null, 2)
      : `Recorded ${data.repository} ${data.commit.slice(0, 7)} as live in ${data.environment}: ${data.newlyLive} merged PR(s) newly live${data.tasks.length ? ` (${data.tasks.join(', ')})` : ''}`,
  );
}
