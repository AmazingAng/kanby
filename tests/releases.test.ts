import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET, POST } from '@/app/api/v1/releases/route';
import { getTaskById } from '@/lib/db';
import { awaitingRelease, releaseLabel } from '@/lib/release-label';
import {
  mergedPullRequests,
  repositoryFromRemote,
} from '../packages/cli/bin/deploy.js';
import { TestD1Database, applyMigrations } from './support/d1';
import {
  configureEnvironment,
  linkGitHubRepository,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
} from './support/fixtures';

const project = 'project-1';
const commitA = 'a'.repeat(40);
const commitB = 'b'.repeat(40);
let db: TestD1Database;
let token: string;

beforeEach(() => {
  db = new TestD1Database();
  applyMigrations(db);
  configureEnvironment(db);
  seedProject(db);
  token = seedAgentToken(
    db,
    '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
    'e'.repeat(48),
    'Codex',
  );
  linkGitHubRepository(db, 'repo-1');
  for (const [id, number] of [
    ['task-1', 1],
    ['task-2', 2],
  ] as const) {
    seedTask(db, { id });
    db.sqlite
      .prepare(
        "UPDATE tasks SET task_number = ?, status = 'building' WHERE id = ?",
      )
      .run(number, id);
  }
  db.exec(`INSERT INTO github_task_links (task_id, project_id, repository_id, kind, item_number, url, title, state, ci_status, updated_at, delivery_role) VALUES
    ('task-1', 'project-1', 'repo-1', 'pull_request', 30, 'https://github.com/test/repo-1/pull/30', 'Ship', 'merged', 'success', 1, 'required'),
    ('task-1', 'project-1', 'repo-1', 'pull_request', 31, 'https://github.com/test/repo-1/pull/31', 'Open', 'open', NULL, 1, 'required'),
    ('task-2', 'project-1', 'repo-1', 'pull_request', 32, 'https://github.com/test/repo-1/pull/32', 'Later', 'merged', NULL, 1, 'required');`);
});
afterEach(() => db.close());

const pending = async (environment = 'production') =>
  (
    (await (
      await GET(
        new Request(`${origin}/api/v1/releases?environment=${environment}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      )
    ).json()) as { data: { pending: Array<{ number: number }> } }
  ).data.pending.map((pr) => pr.number);
const record = (body: object) =>
  POST(
    new Request(`${origin}/api/v1/releases`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
const pr = async (task: string, number: number) =>
  (await getTaskById(project, task))?.githubLinks?.find(
    (link) => link.number === number,
  );

describe('release recording', () => {
  it('marks the merged PRs a release carries as live and keeps the first release', async () => {
    expect(await pending()).toEqual([30, 32]);
    // Before any release, cards look as they always did.
    expect(releaseLabel((await pr('task-1', 30))!)).toBeNull();

    const first = await record({
      environment: 'production',
      commit: commitA,
      repository: 'TEST/repo-1',
      pullRequests: [30, 31, 99],
    });
    expect(first.status).toBe(200);
    const data = ((await first.json()) as { data: Record<string, unknown> })
      .data;
    // Only merged PRs on this project's cards count; #31 is open.
    expect(data).toMatchObject({
      repository: 'test/repo-1',
      environment: 'production',
      commit: commitA,
      newlyLive: 1,
      tasks: ['KANBY-1'],
    });
    expect(await pending()).toEqual([32]);
    expect(await pending('preview')).toEqual([30, 32]);

    const live = (await pr('task-1', 30))!;
    expect(live.release?.commit).toBe(commitA);
    expect(releaseLabel(live)).toBe('已上线 aaaaaaa');
    const waiting = (await pr('task-2', 32))!;
    expect(releaseLabel(waiting)).toBe('待上线');
    expect(awaitingRelease([waiting])).toBe(true);
    expect(awaitingRelease([{ ...waiting, deliveryRole: 'reference' }])).toBe(
      false,
    );
    expect(releaseLabel((await pr('task-1', 31))!)).toBeNull();

    // Recording the same commit again is a no-op that returns the same release.
    const again = await record({
      environment: 'production',
      commit: commitA,
      repository: 'test/repo-1',
      pullRequests: [30],
    });
    expect(((await again.json()) as { data: object }).data).toMatchObject({
      id: data.id,
      newlyLive: 0,
    });

    await record({
      environment: 'production',
      commit: commitB,
      repository: 'test/repo-1',
      pullRequests: [30, 32],
    });
    expect((await pr('task-1', 30))!.release?.commit).toBe(commitA);
    expect((await pr('task-2', 32))!.release?.commit).toBe(commitB);
    expect(await pending()).toEqual([]);
  });

  it('rejects malformed releases and repositories outside the project', async () => {
    const base = {
      environment: 'production',
      commit: commitA,
      repository: 'test/repo-1',
      pullRequests: [30],
    };
    for (const body of [
      { ...base, commit: 'abc1234' },
      { ...base, environment: 'Prod!' },
      { ...base, repository: 'repo-1' },
      { ...base, pullRequests: [0] },
      { ...base, pullRequests: '30' },
    ])
      expect((await record(body)).status).toBe(400);
    const other = await record({ ...base, repository: 'someone/else' });
    expect(other.status).toBe(404);
    expect(
      db.sqlite.prepare('SELECT count(*) n FROM project_releases').get(),
    ).toEqual({ n: 0 });
    const anonymous = await GET(new Request(`${origin}/api/v1/releases`));
    expect(anonymous.status).toBe(401);
  });
});

describe('kanby deploy helpers', () => {
  it('finds squash and merge-commit PR numbers in first-parent history', () => {
    const merged = mergedPullRequests(
      [
        `${'1'.repeat(40)}\tLay the card dialog out in two columns (#70)`,
        `${'2'.repeat(40)}\tMerge pull request #12 from team/branch`,
        `${'3'.repeat(40)}\tFix (#5) in the middle of a subject`,
        `${'4'.repeat(40)}\tRevert "Ship (#70)"`,
      ].join('\n'),
    );
    expect([...merged.keys()]).toEqual([70, 12]);
    expect(merged.get(70)).toBe('1'.repeat(40));
  });

  it('reads owner/name from GitHub remotes', () => {
    expect(repositoryFromRemote('git@github.com:AmazingAng/kanby.git')).toBe(
      'AmazingAng/kanby',
    );
    expect(repositoryFromRemote('https://github.com/AmazingAng/kanby')).toBe(
      'AmazingAng/kanby',
    );
    expect(repositoryFromRemote('https://gitlab.com/a/b.git')).toBeNull();
  });
});
