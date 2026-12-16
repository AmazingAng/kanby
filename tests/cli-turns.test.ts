import {
  GET as reviewsGET,
  POST as reviewsPOST,
} from '@/app/api/v1/reviews/route';
import { POST as runnerPOST } from '@/app/api/v1/runner/route';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as projectsGET } from '@/app/api/v1/projects/route';
import { appendTaskActivity } from '@/lib/task-activity';
import { GET as nextGET } from '@/app/api/v1/next/route';
import {
  GET as tasksGET,
  POST as tasksPOST,
  PATCH as tasksPATCH,
} from '@/app/api/v1/tasks/route';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  configureEnvironment,
  seedAgentToken,
  seedProject,
  setAutonomy,
} from './support/fixtures';

const cli = join(process.cwd(), 'packages/cli/bin/kanby.js');
const tokenId = '33333333-3333-4333-8333-333333333333';
const tokenSecret = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN';

let database: TestD1Database;
let server: Server;
let baseUrl: string;
let token: string;
let configRoot: string;

function runCli(args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], {
        env: {
          ...process.env,
          XDG_CONFIG_HOME: configRoot,
          KANBY_TOKEN: token,
          KANBY_URL: baseUrl,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    },
  );
}

beforeEach(async () => {
  database = createMigratedDatabase();
  configureEnvironment(database);
  seedProject(database);
  token = seedAgentToken(database, tokenId, tokenSecret, 'codex');
  database.sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, task_number, title, note, tag, owner_id, owner_login, owner_name, status, position, created_at, updated_at, created_by)
       VALUES ('task-cli-0001', 'project-1', 7, 'CLI turn', '', '产品', 'user-1', 'alice', 'Alice', 'building', 0, 1, 1, 'user-1')`,
    )
    .run();
  configRoot = mkdtempSync(join(tmpdir(), 'kanby-cli-turns-'));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // Bridge the CLI's HTTP calls to the real route handlers.
  server = createServer((incoming, outgoing) => {
    let body = '';
    incoming.setEncoding('utf8');
    incoming.on('data', (chunk) => (body += chunk));
    incoming.on('end', () => {
      void (async () => {
        const url = new URL(incoming.url ?? '/', baseUrl);
        const request = new Request(url, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          body: ['GET', 'HEAD'].includes(incoming.method ?? 'GET')
            ? undefined
            : body,
        });
        const handler =
          url.pathname === '/api/v1/runner'
            ? runnerPOST
            : url.pathname === '/api/v1/reviews'
              ? incoming.method === 'POST'
                ? reviewsPOST
                : reviewsGET
              : url.pathname === '/api/v1/next'
                ? nextGET
                : url.pathname === '/api/v1/projects'
                  ? projectsGET
                  : incoming.method === 'PATCH'
                    ? tasksPATCH
                    : incoming.method === 'POST'
                      ? tasksPOST
                      : tasksGET;
        const response = await handler(request);
        outgoing.writeHead(response.status, {
          'Content-Type': 'application/json',
        });
        outgoing.end(await response.text());
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(configRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
  database.close();
});

describe('turn-based CLI commands', () => {
  it('prints all delivery PRs and their roles in the task and its context', async () => {
    database.exec(`INSERT INTO github_repositories
      (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at) VALUES
      ('repo-cli', 'install-cli', 'cli', 'team/cli', 'https://github.com/team/cli', 'main', 0, 1, 1);
      INSERT INTO github_task_links (task_id, project_id, repository_id, kind, item_number, url, title, state, ci_status, updated_at, delivery_role) VALUES
      ('task-cli-0001', 'project-1', 'repo-cli', 'pull_request', 30, 'https://github.com/team/cli/pull/30', 'Ship CLI', 'merged', 'success', 1, 'required'),
      ('task-cli-0001', 'project-1', 'repo-cli', 'pull_request', 31, 'https://github.com/team/cli/pull/31', 'Reference', 'open', 'pending', 1, 'reference');`);
    for (const view of ['get', 'context']) {
      const result = await runCli(['task', view, 'KANBY-7']);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'PR (required): team/cli#30 · merged · CI success',
      );
      expect(result.stdout).toContain(
        'PR (reference): team/cli#31 · open · CI pending',
      );
    }
    const invalid = await runCli([
      'task',
      'link',
      'KANBY-7',
      'https://github.com/team/cli/pull/31',
      '--role',
      'nope',
    ]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('--role must be required or reference');
  });

  it('uses shared checklist and evidence commands and reads context without marking unread', async () => {
    const run = (...args: string[]) => runCli(['task', ...args, '--json']);
    expect(
      await run(
        'checklist',
        'add',
        'KANBY-7',
        'Exercise real CLI',
        '--verifier',
        'agent',
      ),
    ).toMatchObject({ status: 0, stderr: '' });
    expect(
      await run(
        'checklist',
        'check',
        'KANBY-7',
        '1',
        '--evidence',
        'CLI exercised',
      ),
    ).toMatchObject({ status: 0, stderr: '' });
    expect(
      await run('evidence', 'add', 'KANBY-7', 'Integration tests passed'),
    ).toMatchObject({ status: 0, stderr: '' });
    expect(
      await run('submit', 'KANBY-7', '--note', 'Verify CLI'),
    ).toMatchObject({ status: 0, stderr: '' });
    await appendTaskActivity({
      projectId: 'project-1',
      taskId: 'task-cli-0001',
      source: 'user',
      kind: 'comment.created',
      actorId: 'user-1',
      actorName: 'Alice',
      summary: 'Please verify',
      body: 'Review the checks.',
    });
    const context = await run('context', 'KANBY-7');
    expect(context).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(context.stdout)).toMatchObject({
      project: { slug: 'project-one' },
      task: {
        ref: 'KANBY-7',
        status: 'building',
        turn: { reason: 'awaiting_acceptance' },
        submission: { evidence: ['Integration tests passed'] },
        acceptanceCriteria: [{ verifier: 'agent', evidence: 'CLI exercised' }],
      },
      conversation: {
        unread: expect.arrayContaining([
          expect.objectContaining({ body: 'Review the checks.' }),
        ]),
      },
    });
    // Checklist lookup may already have set a cursor. Context must leave it where it was.
    const read = () =>
      database.sqlite.prepare('SELECT * FROM task_read_cursors').all();
    const before = read();
    const repeated = await run('context', 'KANBY-7');
    expect(JSON.parse(repeated.stdout).conversation.unread).toEqual(
      JSON.parse(context.stdout).conversation.unread,
    );
    expect(read()).toEqual(before);
    expect(await run('get', 'KANBY-7')).toMatchObject({ status: 0 });
    expect(read()).not.toEqual(before);
  });

  it('prints a recommendation with a usable read command and omits an empty alternatives section', async () => {
    const result = await runCli(['next']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('推荐\nKANBY-7  CLI turn');
    expect(result.stdout).toContain('kanby task get KANBY-7');
    expect(result.stdout).not.toContain('备选');
  });

  it('hands off, comments with mentions, and shows the queue with new content', async () => {
    const handoff = await runCli([
      'task',
      'handoff',
      'KANBY-7',
      '--to',
      'owner',
      '--reason',
      'developing',
      '--note',
      '看登录流程',
    ]);
    expect(handoff.stderr).toBe('');
    expect(handoff.stdout).toContain('Handed KANBY-7 to Alice · 开发中');

    const badReason = await runCli([
      'task',
      'handoff',
      'KANBY-7',
      '--to',
      'owner',
      '--reason',
      'later',
    ]);
    expect(badReason.status).toBe(1);

    const mention = await runCli([
      'task',
      'mention',
      'KANBY-7',
      '@alice',
      '请确认文案',
    ]);
    expect(mention.status).toBe(0);
    expect(mention.stdout).toContain('notified @alice');
    expect(
      database.sqlite
        .prepare("SELECT body FROM task_events WHERE kind = 'comment.created'")
        .get(),
    ).toEqual({ body: '@alice 请确认文案' });

    database.sqlite
      .prepare(
        `INSERT INTO task_events (id, project_id, task_id, source, kind, actor_id, actor_name, actor_login, summary, body, created_at)
         VALUES ('human-1', 'project-1', 'task-cli-0001', 'user', 'comment.created', 'user-1', 'Alice', 'alice', 'Alice 发表了评论', '第二步不对', ?)`,
      )
      .run(Date.now() + 1000);

    const next = await runCli(['next']);
    expect(next.status).toBe(0);
    expect(next.stdout).toContain('Alice 的 codex');
    expect(next.stdout).toContain('轮次 1');
    expect(next.stdout).toContain('kanby next --json');
    const queue = JSON.parse((await runCli(['next', '--json'])).stdout);
    expect(queue.turns[0]).toMatchObject({ ref: 'KANBY-7', unreadCount: 1 });
    expect(queue.mentions).toHaveLength(1);

    const peek = await runCli(['task', 'get', 'KANBY-7', '--no-mark-read']);
    expect(peek.stdout).toContain('Turn: Alice · 开发中 (developing)');
    expect(peek.stdout).toContain('第二步不对');
    const json = await runCli(['task', 'get', 'KANBY-7', '--json']);
    expect(
      (JSON.parse(json.stdout) as { unread: Array<{ body: string }> }).unread,
    ).toEqual([expect.objectContaining({ body: '第二步不对' })]);
  });
});

it('CLI creates/replays/lists stage requests through the real HTTP boundary and reports rejected revisions', async () => {
  const planPath = join(configRoot, 'stage.json');
  const id = '11111111-1111-4111-8111-111111111111';
  writeFileSync(
    planPath,
    JSON.stringify({
      action: 'create',
      id,
      title: 'C dev',
      scope: 'dev abc only',
      reviewerId: 'user-1',
      evidence: ['dev test proof'],
    }),
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    const created = await runCli([
      'task',
      'review',
      'KANBY-7',
      '--plan',
      planPath,
      '--json',
    ]);
    expect(created.status).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({
      id,
      state: 'pending',
      revision: 1,
    });
  }
  const listed = await runCli(['task', 'review', 'KANBY-7', '--json']);
  expect(JSON.parse(listed.stdout)).toHaveLength(1);
  const context = await runCli(['task', 'context', 'KANBY-7', '--json']);
  expect(JSON.parse(context.stdout).task.stageReviews).toEqual([
    expect.objectContaining({ id, state: 'pending' }),
  ]);
  const plain = await runCli(['task', 'context', 'KANBY-7']);
  expect(plain.stdout).toContain('Stage reviews:');
  const next = await runCli(['next']);
  expect(next.stdout).toContain('阶段验收 1');
  writeFileSync(
    planPath,
    JSON.stringify({
      action: 'resubmit',
      id,
      revision: 99,
      evidence: ['new proof'],
    }),
  );
  const failed = await runCli([
    'task',
    'review',
    'KANBY-7',
    '--plan',
    planPath,
  ]);
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain('验收请求已变化');
});

it('CLI approves a whole submission with revision, note and evidence as the actual agent', async () => {
  setAutonomy(database, 'supervised');
  const reviewerId = '44444444-4444-4444-8444-444444444444';
  const reviewerToken = seedAgentToken(
    database,
    reviewerId,
    'r'.repeat(48),
    'reviewer',
  );
  const submitted = await runCli([
    'task',
    'submit',
    'KANBY-7',
    '--to',
    'owner',
    '--evidence',
    'delivery proof',
    '--json',
  ]);
  expect(submitted.status).toBe(0);
  token = reviewerToken;
  const context = JSON.parse(
    (await runCli(['task', 'context', 'KANBY-7', '--json'])).stdout,
  );
  const noNote = await runCli(['task', 'approve', 'KANBY-7']);
  expect(noNote.status).not.toBe(0);
  expect(noNote.stderr).toContain('--note');
  const stale = await runCli([
    'task',
    'approve',
    'KANBY-7',
    '--note',
    'Verified',
    '--revision',
    '1',
  ]);
  expect(stale.status).not.toBe(0);
  const result = await runCli([
    'task',
    'approve',
    'KANBY-7',
    '--note',
    'Verified exact delivery',
    '--evidence',
    'review report',
    '--revision',
    String(context.task.updatedAt),
    '--submission',
    context.task.submission.id,
    '--json',
  ]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).status).toBe('shipped');
  const event = database.sqlite
    .prepare(
      "SELECT source,actor_id,metadata,body FROM task_events WHERE kind='submission.accepted'",
    )
    .get() as { metadata: string };
  expect(event).toMatchObject({
    source: 'agent',
    actor_id: reviewerId,
    body: 'Verified exact delivery',
  });
  expect(JSON.parse(event.metadata).approvalEvidence).toEqual([
    'review report',
  ]);
});
it('CLI shows what changed in a stale delivery and accepts it only with the current version', async () => {
  setAutonomy(database, 'supervised');
  const reviewerToken = seedAgentToken(
    database,
    '44444444-4444-4444-8444-444444444444',
    'r'.repeat(48),
    'reviewer',
  );
  expect(
    (
      await runCli([
        'task',
        'submit',
        'KANBY-7',
        '--to',
        'owner',
        '--evidence',
        'delivery proof',
      ])
    ).status,
  ).toBe(0);
  expect(
    (await runCli(['task', 'evidence', 'add', 'KANBY-7', 'late proof'])).status,
  ).toBe(0);
  token = reviewerToken;
  const context = await runCli(['task', 'context', 'KANBY-7']);
  expect(context.stdout).toContain('Delivery: stale');
  expect(context.stdout).toContain('新增证据');
  const version = /--current-version ([0-9a-z]+)/.exec(context.stdout)?.[1];
  expect(version).toBeTruthy();

  const refused = await runCli([
    'task',
    'approve',
    'KANBY-7',
    '--note',
    'Verified',
  ]);
  expect(refused.status).toBe(3);
  expect(refused.stderr).toContain('nothing was approved');
  expect(refused.stderr).toContain(`--current-version ${version}`);
  expect(
    (
      await runCli([
        'task',
        'approve',
        'KANBY-7',
        '--note',
        'Verified',
        '--current-version',
        'NOT-A-VERSION',
      ])
    ).status,
  ).toBe(1);
  expect(
    database.sqlite
      .prepare("SELECT status FROM tasks WHERE id='task-cli-0001'")
      .get(),
  ).toEqual({ status: 'building' });

  const accepted = await runCli([
    'task',
    'approve',
    'KANBY-7',
    '--note',
    'Checked the late proof; accepted as it is now',
    '--current-version',
    version!,
    '--json',
  ]);
  expect(accepted.status).toBe(0);
  expect(JSON.parse(accepted.stdout).status).toBe('shipped');
  const event = database.sqlite
    .prepare(
      "SELECT metadata FROM task_events WHERE kind='submission.accepted'",
    )
    .get() as { metadata: string };
  expect(JSON.parse(event.metadata).acceptedCurrentVersion).toBe(true);
});
it.each([false, true])(
  'CLI refuses an old --current-version after resubmission (old snapshot returns: %s)',
  async (restoreReviewedSnapshot) => {
    const reviewer = seedAgentToken(
      database,
      '44444444-4444-4444-8444-444444444444',
      'r'.repeat(48),
      'reviewer',
    );
    const submit = (evidence: string) =>
      runCli([
        'task',
        'submit',
        'KANBY-7',
        '--to',
        'owner',
        '--evidence',
        evidence,
      ]);
    const context = async () =>
      JSON.parse(
        (await runCli(['task', 'context', 'KANBY-7', '--json'])).stdout,
      ).task;

    expect((await submit('original proof')).status).toBe(0);
    expect(
      (await runCli(['task', 'evidence', 'add', 'KANBY-7', 'reviewed proof']))
        .status,
    ).toBe(0);
    const stale = (await context()).submission;
    expect(stale.state).toBe('stale');
    expect(stale.currentVersion).toMatch(/^[0-9a-z]{8,40}$/);

    expect(
      (await runCli(['task', 'evidence', 'add', 'KANBY-7', 'unreviewed proof']))
        .status,
    ).toBe(0);
    expect((await submit('replacement proof')).status).toBe(0);
    const replacement = (await context()).submission;
    expect(replacement.state).toBe('pending');
    expect(replacement.id).not.toBe(stale.id);
    if (restoreReviewedSnapshot) {
      database.sqlite
        .prepare(
          'DELETE FROM task_delivery_evidence WHERE task_id = ? AND value = ?',
        )
        .run('task-cli-0001', 'unreviewed proof');
      expect((await context()).submission.state).toBe('stale');
    }

    token = reviewer;
    const result = await runCli([
      'task',
      'approve',
      'KANBY-7',
      '--note',
      'Verified reviewed proof',
      '--current-version',
      stale.currentVersion,
      '--json',
    ]);
    expect({ exit: result.status, status: (await context()).status }).toEqual({
      exit: 3,
      status: 'building',
    });
  },
);

it('CLI asks for a new submission when the GitHub Issue is reopened', async () => {
  expect(
    (
      await runCli([
        'task',
        'submit',
        'KANBY-7',
        '--to',
        'owner',
        '--evidence',
        'proof',
      ])
    ).status,
  ).toBe(0);
  database.exec(`INSERT INTO github_repositories
    (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at) VALUES
    ('repo-cli', 'install-cli', 'cli', 'team/cli', 'https://github.com/team/cli', 'main', 0, 1, 1);
    INSERT INTO github_task_links (task_id, project_id, repository_id, kind, item_number, url, title, state, ci_status, updated_at, delivery_role) VALUES
    ('task-cli-0001', 'project-1', 'repo-cli', 'issue', 31, 'https://github.com/team/cli/issues/31', 'Issue', 'closed', 'pending', 1, 'reference');
    UPDATE task_events SET source = 'github', metadata = '{"github":{"kind":"issue","repositoryId":"repo-cli","number":31}}'
    WHERE kind = 'submission.submitted';`);
  const context = () => runCli(['task', 'context', 'KANBY-7']);
  expect((await context()).stdout).toContain('Delivery: pending');

  database.exec(
    "UPDATE github_task_links SET state = 'open' WHERE kind = 'issue'",
  );
  const reopened = await context();
  expect(reopened.stdout).toContain('Delivery: stale');
  expect(reopened.stdout).toContain('关联的 Issue 状态有变化');
  expect(reopened.stdout).not.toContain('--current-version');
  expect(reopened.stdout).toContain('Ask the submitter to submit again');

  expect(
    (await runCli(['task', 'evidence', 'add', 'KANBY-7', 'new proof'])).status,
  ).toBe(0);
  const changed = await context();
  expect(changed.stdout).toContain('新增证据：new proof');
  expect(changed.stdout).toContain('关联的 Issue 状态有变化');
  expect(changed.stdout).not.toContain('--current-version');

  database.exec(
    "UPDATE github_task_links SET state = 'closed' WHERE kind = 'issue'",
  );
  expect((await context()).stdout).toContain('--current-version');
});

it('CLI approves a selected stage or an explicit approval plan without completing the whole card', async () => {
  setAutonomy(database, 'supervised');
  const builderToken = token;
  const reviewerToken = seedAgentToken(
    database,
    '44444444-4444-4444-8444-444444444444',
    'r'.repeat(48),
    'reviewer',
  );
  const planPath = join(configRoot, 'stage-approve.json');
  for (const [index, id] of [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ].entries()) {
    token = builderToken;
    writeFileSync(
      planPath,
      JSON.stringify({
        action: 'create',
        id,
        title: `Stage ${index}`,
        scope: 'dev abc',
        reviewerId: 'user-1',
        evidence: ['proof'],
      }),
    );
    expect(
      (await runCli(['task', 'review', 'KANBY-7', '--plan', planPath])).status,
    ).toBe(0);
    token = reviewerToken;
    if (index === 0) {
      expect(
        (
          await runCli([
            'task',
            'approve',
            'KANBY-7',
            '--review',
            id,
            '--note',
            'Verified stage',
            '--revision',
            '99',
          ])
        ).status,
      ).not.toBe(0);
      const result = await runCli([
        'task',
        'approve',
        'KANBY-7',
        '--review',
        id,
        '--note',
        'Verified stage',
        '--revision',
        '1',
        '--json',
      ]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).state).toBe('accepted');
    } else {
      writeFileSync(
        planPath,
        JSON.stringify({
          action: 'approve',
          id,
          revision: 1,
          note: 'Verified stage plan',
        }),
      );
      expect(
        (await runCli(['task', 'review', 'KANBY-7', '--plan', planPath]))
          .status,
      ).toBe(0);
    }
  }
  expect(
    database.sqlite
      .prepare("SELECT status FROM tasks WHERE id='task-cli-0001'")
      .get(),
  ).toEqual({ status: 'building' });
});
it('CLI rejects missing pin values and ambiguous stage approval arguments', async () => {
  for (const flags of [
    ['--revision'],
    ['--submission'],
    ['--review'],
    ['--review', 'missing'],
    ['--review', 'missing', '--submission', 'x'],
    ['--review', 'missing', '--evidence', 'proof'],
    ['--evidence'],
  ]) {
    const result = await runCli([
      'task',
      'approve',
      'KANBY-7',
      '--note',
      'verified',
      ...flags,
      '--json',
    ]);
    expect(result.status).not.toBe(0);
  }
  expect(
    database.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE kind IN ('submission.accepted','stage.approve')",
      )
      .get(),
  ).toEqual({ n: 0 });
});

it('runs only the local command on the exact project and delegated turn once', async () => {
  const run = () =>
    runCli([
      'runner',
      'project-one/KANBY-7',
      '--',
      process.execPath,
      '-e',
      'console.log("ran",process.env.KANBY_TASK_REF,process.argv[1])',
      'literal;echo',
    ]);
  expect((await run()).stdout).toContain('idle');
  database.sqlite
    .prepare(
      "UPDATE tasks SET agent_id=?,turn_kind='agent',turn_user_id='user-1',turn_reason='developing',turn_since=123,turn_token_id=?,turn_note='do not interpret me'",
    )
    .run(tokenId, tokenId);
  expect(await run()).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('ran KANBY-7 literal;echo'),
  });
  expect((await run()).stdout).toContain('idle');
  expect(
    database.sqlite
      .prepare('SELECT count(*) AS n FROM task_agent_claims')
      .get(),
  ).toEqual({ n: 0 });
  database.exec('UPDATE tasks SET turn_since=456');
  const failed = await runCli([
    'runner',
    'project-one/KANBY-7',
    '--',
    process.execPath,
    '-e',
    'process.exit(5)',
  ]);
  expect(failed.status).not.toBe(0);
  expect(
    database.sqlite
      .prepare(
        "SELECT count(*) AS n FROM task_events WHERE kind='runner.failed'",
      )
      .get(),
  ).toEqual({ n: 1 });
});

it('creates, classifies, relates and reads an independent fix through the CLI', async () => {
  const run = (...args: string[]) => runCli(['task', ...args]);
  const created = await run(
    'create',
    'Fix sample',
    '--type',
    'bug',
    '--priority',
    'P1',
    '--fixes',
    'KANBY-7',
    '--json',
  );
  expect(created.status).toBe(0);
  const card = JSON.parse(created.stdout);
  expect(card).toMatchObject({
    title: 'Fix sample',
    workType: 'bug',
    priority: 'P1',
    relations: [{ kind: 'fixes' }],
  });
  expect((await run('context', card.ref)).stdout).toContain('fixes KANBY-7');
  expect(
    (
      await run(
        'classify',
        card.ref,
        '--priority',
        'none',
        '--type',
        'improvement',
      )
    ).status,
  ).toBe(0);
  expect(
    (await run('relate', card.ref, '--fixes', 'KANBY-7', '--remove')).status,
  ).toBe(0);
  expect((await run('relate', card.ref, '--related', 'KANBY-7')).status).toBe(
    0,
  );
  const ctx = JSON.parse((await run('context', card.ref, '--json')).stdout);
  expect(ctx.task).toMatchObject({
    workType: 'improvement',
    priority: null,
    relatedContext: [{ kind: 'related', ref: 'KANBY-7' }],
  });
  expect(
    (await run('create', 'Bad', '--fixes', 'KANBY-7', '--related', card.ref))
      .status,
  ).not.toBe(0);
  expect((await run('classify', card.ref, '--priority', 'P9')).status).not.toBe(
    0,
  );
});

it('replays a classification intent without undoing later edits', async () => {
  const change = (p: string, key: string) =>
    runCli([
      'task',
      'classify',
      'KANBY-7',
      '--priority',
      p,
      '--idempotency-key',
      key,
    ]);
  expect((await change('P1', 'review-111')).status).toBe(0);
  expect((await change('P2', 'review-222')).status).toBe(0);
  expect((await change('P1', 'review-111')).status).toBe(0);
  expect((await change('P0', 'review-111')).status).not.toBe(0);
  expect(
    database.sqlite
      .prepare('SELECT priority FROM tasks WHERE task_number=7')
      .get(),
  ).toEqual({ priority: 'P2' });
  expect(
    database.sqlite
      .prepare(
        "SELECT count(*) n FROM task_events WHERE kind='task.classified'",
      )
      .get(),
  ).toEqual({ n: 2 });
});
it('explains inverse removal and shows an outstanding fix on its feature', async () => {
  const run = (...args: string[]) => runCli(['task', ...args]);
  const split = await run('split', 'KANBY-7', 'Batch', '--json');
  expect(split.status, split.stderr).toBe(0);
  const child = JSON.parse(split.stdout).tasks[0].ref;
  const fix = JSON.parse(
    (await run('create', 'Fix batch', '--fixes', child, '--json')).stdout,
  );
  const inverse = await run('relate', child, '--fixes', fix.ref, '--remove');
  expect(inverse.status).not.toBe(0);
  expect(inverse.stderr).toContain(fix.ref);
  const context = await run('context', 'KANBY-7');
  for (const label of ['Open bugs: 1', child, fix.ref])
    expect(context.stdout).toContain(label);
});
