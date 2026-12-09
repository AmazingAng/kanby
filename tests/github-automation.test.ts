import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PATCH as patchGitHubSettings } from '@/app/api/github/route';
import {
  GET as previewPublicIssue,
  POST as confirmPublicIssue,
} from '@/app/api/github/issue-publication/route';
import { POST as importIssue } from '@/app/api/github/issue-task/route';
import {
  DELETE as unlinkItem,
  POST as linkItem,
} from '@/app/api/github/task-link/route';
import { POST as githubWebhook } from '@/app/api/github/webhook/route';
import {
  GET as getAgentTask,
  PATCH as patchAgentTask,
} from '@/app/api/v1/tasks/route';
import { PATCH as webTask } from '@/app/api/tasks/route';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import * as github from '@/lib/github';
import { getTask } from '@/lib/db';
import { backfillGitHubProject } from '@/lib/github-recovery';
import { processGitHubWebhook } from '@/lib/github-webhook';
import { runGitHubIssuePublications } from '@/lib/github-issue-publications';
import { setTaskTurn, userCollabActor } from '@/lib/turns';
import {
  DEFAULT_GITHUB_AUTOMATION,
  extractKanbyTaskReference,
  getProjectGitHubAutomation,
  importGitHubIssueTask,
  isFailingCiStatus,
  setProjectGitHubAutomation,
  parseGitHubAutomationSettings,
} from '@/lib/github-automation';

import {
  applyMigrations,
  createMigratedDatabase,
  TestD1Database,
} from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
  sessionSecret,
} from './support/fixtures';

function seedGitHub(database: TestD1Database) {
  const now = 1_700_000_000_000;
  database.sqlite
    .prepare(
      `INSERT INTO github_installations
       (id, account_id, account_login, account_type, repository_selection, html_url, created_at, updated_at)
       VALUES ('77', '88', 'xapi-labs', 'Organization', 'selected', NULL, ?, ?)`,
    )
    .run(now, now);
  database.sqlite
    .prepare(
      `INSERT INTO github_project_installations
       (project_id, installation_id, connected_by, created_at)
       VALUES ('project-1', '77', 'user-1', ?)`,
    )
    .run(now);
  database.sqlite
    .prepare(
      `INSERT INTO github_repositories
       (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at)
       VALUES ('1', '77', 'kanby', 'xapi-labs/kanby', 'https://github.com/xapi-labs/kanby', 'main', 1, 1, ?)`,
    )
    .run(now);
  database.sqlite
    .prepare(
      `INSERT INTO github_project_repositories
       (project_id, repository_id, created_at) VALUES ('project-1', '1', ?)`,
    )
    .run(now);
}

async function signedWebhook(
  event: string,
  delivery: string,
  payload: Record<string, unknown>,
) {
  const raw = JSON.stringify(payload);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('test-webhook-secret'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = Array.from(
    new Uint8Array(
      await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)),
    ),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  return githubWebhook(
    new Request(`${origin}/api/github/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': event,
        'X-GitHub-Delivery': delivery,
        'X-Hub-Signature-256': `sha256=${signature}`,
      },
      body: raw,
    }),
  );
}

function pullRequestPayload(input: {
  action: string;
  taskReference?: string;
  merged?: boolean;
  branch?: string;
  headRepositoryId?: number;
  number?: number;
  at?: string;
  base?: string;
  headSha?: string | null;
}) {
  return {
    action: input.action,
    installation: { id: 77 },
    repository: { id: 1, full_name: 'xapi-labs/kanby' },
    sender: { login: 'alice', avatar_url: 'https://avatars.test/alice.png' },
    pull_request: {
      number: input.number ?? 42,
      title: 'Ship GitHub automation',
      body: input.taskReference
        ? `Implements the rules.\n\nKanby-Task: ${input.taskReference}`
        : 'No task marker',
      html_url: `https://github.com/xapi-labs/kanby/pull/${input.number ?? 42}`,
      state: input.action === 'closed' ? 'closed' : 'open',
      merged: input.merged ?? false,
      updated_at: input.at,
      merged_at: input.merged ? input.at : undefined,
      base: { ref: input.base ?? 'main' },
      user: { id: 123 },
      head: {
        ref: input.branch ?? 'github-automation',
        sha:
          input.headSha === null
            ? undefined
            : (input.headSha ?? 'a'.repeat(40)),
        repo: { id: input.headRepositoryId ?? 1 },
      },
    },
  };
}

function workflowPayload(
  branch: string,
  action: string,
  status: string,
  updates: Record<string, unknown> = {},
) {
  return {
    action,
    installation: { id: 77 },
    repository: { id: 1, full_name: 'xapi-labs/kanby' },
    sender: { login: 'github-actions' },
    workflow_run: {
      id: 91,
      run_attempt: 1,
      workflow_id: 42,
      name: 'test',
      head_branch: branch,
      head_sha: 'a'.repeat(40),
      head_repository: { id: 1 },
      conclusion: action === 'completed' ? status : null,
      status: action === 'completed' ? 'completed' : status,
      updated_at: '2026-10-01T10:01:00Z',
      html_url: 'https://github.com/xapi-labs/kanby/actions/runs/91',
      ...updates,
    },
  };
}

it('migrates legacy GitHub completion while preserving off and explicit column settings', () => {
  const db = new TestD1Database();
  try {
    applyMigrations(db, 28);
    db.sqlite.exec(`INSERT INTO github_automation_settings
      (project_id, pull_request_open_status, completion_status, updated_by, updated_at)
      VALUES ('legacy', 'shipped', 'shipped', 'owner', 123), ('off', NULL, NULL, 'owner', 124),
        ('explicit', 'ideas', 'building', 'owner', 125)`);
    db.exec(
      readFileSync('drizzle/0029_github_completion_submission.sql', 'utf8'),
    );
    db.sqlite
      .exec(`INSERT INTO github_automation_settings (project_id, updated_by, updated_at)
      VALUES ('default', 'owner', 126)`);
    expect(
      db.sqlite
        .prepare(`SELECT project_id, pull_request_open_status, completion_status, updated_at
      FROM github_automation_settings ORDER BY updated_at`)
        .all(),
    ).toEqual([
      {
        project_id: 'legacy',
        pull_request_open_status: 'building',
        completion_status: 'submit',
        updated_at: 123,
      },
      {
        project_id: 'off',
        pull_request_open_status: null,
        completion_status: null,
        updated_at: 124,
      },
      {
        project_id: 'explicit',
        pull_request_open_status: 'ideas',
        completion_status: 'building',
        updated_at: 125,
      },
      {
        project_id: 'default',
        pull_request_open_status: 'building',
        completion_status: 'submit',
        updated_at: 126,
      },
    ]);
    expect(
      parseGitHubAutomationSettings({
        ...DEFAULT_GITHUB_AUTOMATION,
        pullRequestOpenStatus: 'shipped',
        completionStatus: 'shipped',
      }),
    ).toMatchObject({
      pullRequestOpenStatus: 'building',
      completionStatus: 'submit',
    });
  } finally {
    db.close();
  }
});

it('upgrades a database with an imported Issue whose only visible link was replaced by a PR', () => {
  const legacy = new TestD1Database();
  try {
    applyMigrations(legacy, 20);
    seedProject(legacy);
    seedGitHub(legacy);
    const task = seedTask(legacy, { id: 'legacy-delivery-task' });
    legacy.sqlite
      .prepare(`INSERT INTO github_task_links (task_id,project_id,repository_id,kind,item_number,branch,url,title,state,ci_status,updated_at) VALUES (?, 'project-1', '1', 'pull_request', 42,
      'work', 'https://github.com/xapi-labs/kanby/pull/42', 'Legacy PR', 'open', 'failure', 1)`)
      .run(task.id);
    legacy.sqlite
      .prepare(`INSERT INTO github_issue_imports
      (id, project_id, repository_id, item_number, task_id, created_by, created_at)
      VALUES ('legacy-import', 'project-1', '1', 9, ?, 'user-1', 1)`)
      .run(task.id);
    const migration = readFileSync(
      'drizzle/0021_github_delivery_pilot.sql',
      'utf8',
    );
    legacy.exec(`BEGIN; ${migration} COMMIT;`);
    expect(
      legacy.sqlite
        .prepare(
          'SELECT kind, item_number, ci_status FROM github_task_links WHERE task_id = ? ORDER BY kind',
        )
        .all(task.id),
    ).toEqual([
      { kind: 'issue', item_number: 9, ci_status: null },
      { kind: 'pull_request', item_number: 42, ci_status: 'failure' },
    ]);
    expect(
      legacy.sqlite
        .prepare('SELECT COUNT(*) AS count FROM github_delivery_repositories')
        .get(),
    ).toEqual({ count: 0 });
  } finally {
    legacy.close();
  }
});

describe('project GitHub automation', () => {
  let database: TestD1Database;

  beforeEach(() => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    seedProject(database);
    seedGitHub(database);
  });

  afterEach(() => database.close());

  const alice = {
    id: 'user-1',
    login: 'alice',
    name: 'Alice',
    avatarUrl: null,
  };
  function handoff(
    taskId: string,
    reason: 'developing' | 'awaiting_review',
    kind: 'member' | 'agent' = 'member',
  ) {
    return setTaskTurn({
      projectId: 'project-1',
      taskId,
      target: { kind, userId: alice.id, tokenId: null },
      reason,
      note: 'Private details never included in the Issue',
      actor: userCollabActor(alice),
    });
  }

  function issueAgent() {
    return seedAgentToken(
      database,
      '0ac83e8c-adaf-400c-831d-b98a851599ee',
      'a'.repeat(48),
      'Builder',
    );
  }
  function stubPrivateIssueTransport(
    issueRequest: (request: Request) => Response | Promise<Response>,
  ) {
    vi.stubGlobal('fetch', (request: Request) =>
      new URL(request.url).pathname === '/repos/xapi-labs/kanby'
        ? Promise.resolve(
            Response.json({
              id: 1,
              full_name: 'xapi-labs/kanby',
              private: true,
              visibility: 'private',
            }),
          )
        : issueRequest(request),
    );
  }
  async function routeIssue(
    taskId: string,
    token: string,
    repository = 'xapi-labs/kanby',
  ) {
    const claim = await patchAgentTask(
      agentRequest(token, { action: 'claim', id: taskId }, crypto.randomUUID()),
    );
    expect(claim.status).toBe(200);
    return patchAgentTask(
      agentRequest(
        token,
        { action: 'issue.route', id: taskId, repository },
        crypto.randomUUID(),
      ),
    );
  }

  it('keeps fork PRs unlinked and recovers missing heads from previously seen history', async () => {
    const task = seedTask(database);
    database.sqlite
      .prepare('UPDATE tasks SET task_number=42 WHERE id=?')
      .run(task.id);
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey,
      webhookSecret: 'test-webhook-secret',
    });
    const updated_at = '2026-11-29T12:00:00Z';
    const headSha = 'a'.repeat(40);
    const pull = (number: number, headId: number | null) => ({
      id: 900 + number,
      number,
      title: 'Project pull',
      body: 'Kanby-Task: KANBY-42',
      html_url: `https://github.com/xapi-labs/kanby/pull/${number}`,
      state: 'open',
      updated_at,
      head: {
        ref: 'change',
        repo: headId === null ? null : { id: headId },
        sha: headSha,
      },
    });
    vi.stubGlobal('fetch', async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith('/access_tokens'))
        return Response.json({ token: 'test-token' });
      if (path.endsWith('/pulls'))
        return Response.json([pull(41, 999), pull(42, null), pull(43, 1)]);
      return Response.json([]);
    });
    try {
      expect(await backfillGitHubProject('project-1')).toEqual({ count: 3 });
      const links = () =>
        database.sqlite
          .prepare(
            'SELECT item_number, head_sha, head_updated_at FROM github_task_links',
          )
          .all();
      expect(links()).toEqual([
        {
          item_number: 43,
          head_sha: headSha,
          head_updated_at: Date.parse(updated_at),
        },
      ]);
      database.sqlite.exec(
        'UPDATE github_task_links SET head_sha=NULL, head_updated_at=NULL',
      );
      expect(await backfillGitHubProject('project-1')).toEqual({ count: 0 });
      expect(links()).toEqual([
        {
          item_number: 43,
          head_sha: headSha,
          head_updated_at: Date.parse(updated_at),
        },
      ]);
      database.sqlite
        .prepare('UPDATE github_task_links SET head_sha=?, head_updated_at=?')
        .run('b'.repeat(40), Date.parse(updated_at) + 100);
      await backfillGitHubProject('project-1');
      expect(links()).toEqual([
        {
          item_number: 43,
          head_sha: 'b'.repeat(40),
          head_updated_at: Date.parse(updated_at) + 100,
        },
      ]);
    } finally {
      app.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('rejects Agent routing to a selected public repository before creating a queue record', async () => {
    const task = seedTask(database);
    database.exec(`INSERT INTO github_agent_issue_routing VALUES ('project-1');
      UPDATE github_repositories SET private=0 WHERE id='1';`);
    const response = await routeIssue(task.id, issueAgent());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'public_repository_requires_human' },
    });
    expect(
      database.sqlite.prepare('SELECT * FROM github_issue_publications').all(),
    ).toEqual([]);
  });

  it('blocks a queued private route when the local or live repository becomes public', async () => {
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue(null);
    const token = vi
      .spyOn(github, 'createInstallationToken')
      .mockResolvedValue('test-token');
    const transport = vi.fn(() =>
      Response.json({
        id: 1,
        full_name: 'xapi-labs/kanby',
        private: false,
        visibility: 'public',
      }),
    );
    vi.stubGlobal('fetch', transport);
    try {
      database.exec(
        "INSERT INTO github_agent_issue_routing VALUES ('project-1')",
      );
      const a = seedTask(database);
      const b = seedTask(database, { id: 'task-00000002' });
      const agent = issueAgent();
      expect((await routeIssue(a.id, agent)).status).toBe(200);
      expect((await routeIssue(b.id, agent)).status).toBe(200);
      app.mockReturnValue({
        appId: '77',
        slug: 'kanby',
        privateKey: '',
        webhookSecret: 'test-webhook-secret',
      });
      database.exec("UPDATE github_repositories SET private=0 WHERE id='1'");
      await runGitHubIssuePublications('project-1', a.id);
      expect(transport).not.toHaveBeenCalled();
      database.exec("UPDATE github_repositories SET private=1 WHERE id='1'");
      await runGitHubIssuePublications('project-1', b.id);
      expect(
        transport.mock.calls.map(
          ([request]: unknown[]) => (request as Request).method,
        ),
      ).toEqual(['GET']);
      expect(
        database.sqlite
          .prepare(
            'SELECT status FROM github_issue_publications ORDER BY task_id',
          )
          .all(),
      ).toEqual([{ status: 'blocked' }, { status: 'blocked' }]);
    } finally {
      vi.unstubAllGlobals();
      token.mockRestore();
      app.mockRestore();
    }
  });

  it('allows a project owner to approve only the previewed Issue content for one repository', async () => {
    const task = seedTask(database, { title: 'Approved title' });
    database.exec(`INSERT INTO github_agent_issue_routing VALUES ('project-1');
      UPDATE github_repositories SET private=0 WHERE id='1';`);
    const endpoint = `${origin}/api/github/issue-publication?projectId=project-1&taskId=${task.id}`;
    const session = await createSessionToken(alice, sessionSecret);
    const headers = {
      Cookie: `${SESSION_COOKIE}=${session}`,
      Origin: origin,
      'Content-Type': 'application/json',
    };
    const send = (body: unknown, requestHeaders = headers) =>
      confirmPublicIssue(
        new Request(endpoint, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(body),
        }),
      );
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue(null);
    const token = vi
      .spyOn(github, 'createInstallationToken')
      .mockResolvedValue('test-token');
    const transport = vi.fn(async (request: Request) => {
      if (request.method === 'GET')
        return Response.json({
          id: 1,
          full_name: 'xapi-labs/kanby',
          private: false,
          visibility: 'public',
        });
      const body = (await request.json()) as { title: string; body: string };
      expect(body.title).toBe('Approved title');
      expect(body.body).toContain(
        'Kanby card: https://kanby.test/project-one/board?task=task-00000001',
      );
      return Response.json(
        {
          number: 23,
          title: body.title,
          html_url: 'https://github.com/xapi-labs/kanby/issues/23',
          state: 'open',
        },
        { status: 201 },
      );
    });
    vi.stubGlobal('fetch', transport);
    try {
      expect((await previewPublicIssue(new Request(endpoint))).status).toBe(
        403,
      );
      const preview = await previewPublicIssue(
        new Request(endpoint, { headers }),
      );
      expect(preview.status).toBe(200);
      const { title, cardUrl, repositories } = (await preview.json()) as {
        title: string;
        cardUrl: string;
        repositories: unknown[];
      };
      expect(repositories).toEqual([
        { id: '1', name: 'xapi-labs/kanby', private: false },
      ]);
      const approval = {
        title,
        cardUrl,
        repository: 'xapi-labs/kanby',
        repositoryId: '1',
      };
      expect(
        (await send(approval, { ...headers, Origin: 'https://external.test' }))
          .status,
      ).toBe(403);
      expect(
        (await send({ ...approval, title: 'Different title' })).status,
      ).toBe(409);
      expect(
        (await send({ ...approval, repository: 'xapi-labs/unconnected' }))
          .status,
      ).toBe(409);
      expect((await send({ ...approval, repositoryId: '2' })).status).toBe(409);
      database.exec(
        "UPDATE project_members SET role='member' WHERE user_id='user-1'",
      );
      expect((await send(approval)).status).toBe(403);
      database.exec(
        "UPDATE project_members SET role='owner' WHERE user_id='user-1'",
      );
      expect((await send(approval)).status).toBe(202);
      expect(
        database.sqlite
          .prepare(
            'SELECT approved_by, approved_title, approved_card_url FROM github_issue_publications',
          )
          .get(),
      ).toEqual({
        approved_by: 'user-1',
        approved_title: title,
        approved_card_url: cardUrl,
      });
      database.exec(
        "UPDATE tasks SET title='Changed after approval' WHERE id='task-00000001'",
      );
      app.mockReturnValue({
        appId: '77',
        slug: 'kanby',
        privateKey: '',
        webhookSecret: 'test-webhook-secret',
      });
      await runGitHubIssuePublications();
      expect(transport).not.toHaveBeenCalled();
      expect(
        database.sqlite
          .prepare('SELECT status FROM github_issue_publications')
          .get(),
      ).toEqual({ status: 'blocked' });
      database.exec(
        "UPDATE tasks SET title='Approved title' WHERE id='task-00000001'",
      );
      expect((await send(approval)).status).toBe(202);
      await runGitHubIssuePublications();
      expect((await send(approval)).status).toBe(409);
      expect(transport.mock.calls.map(([request]) => request.method)).toEqual([
        'GET',
        'POST',
      ]);
      expect(
        database.sqlite
          .prepare('SELECT status,issue_number FROM github_issue_publications')
          .get(),
      ).toEqual({ status: 'done', issue_number: 23 });
      expect(
        (await getTask('project-1', 'task-00000001'))?.githubLinks,
      ).toContainEqual(
        expect.objectContaining({
          kind: 'issue',
          number: 23,
          primaryIssue: true,
        }),
      );
    } finally {
      vi.unstubAllGlobals();
      token.mockRestore();
      app.mockRestore();
    }
  });

  it.each([
    [404, {}],
    [200, { id: 1, full_name: 'xapi-labs/kanby', private: true }],
    [
      200,
      {
        id: 2,
        full_name: 'xapi-labs/kanby',
        private: true,
        visibility: 'private',
      },
    ],
  ])(
    'cannot create an Issue when GitHub metadata is unavailable or mismatched: %s %j',
    async (status, body) => {
      const task = seedTask(database);
      database.exec(
        "INSERT INTO github_agent_issue_routing VALUES ('project-1')",
      );
      const token = vi
        .spyOn(github, 'createInstallationToken')
        .mockResolvedValue('test-token');
      const transport = vi.fn((_request: Request) =>
        Response.json(body, { status }),
      );
      vi.stubGlobal('fetch', transport);
      try {
        expect((await routeIssue(task.id, issueAgent())).status).toBe(200);
        expect(transport.mock.calls.map(([request]) => request.method)).toEqual(
          ['GET'],
        );
        expect(
          database.sqlite
            .prepare('SELECT status,error FROM github_issue_publications')
            .get(),
        ).toEqual({
          status: 'pending',
          error: 'GitHub repository visibility could not be verified',
        });
      } finally {
        vi.unstubAllGlobals();
        token.mockRestore();
      }
    },
  );

  it('lets a claimed Agent choose among connected repositories and locks the selected route', async () => {
    const task = seedTask(database);
    const agent = issueAgent();
    database.exec(`INSERT INTO github_agent_issue_routing VALUES ('project-1');
      INSERT INTO github_repositories (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at)
      VALUES ('2','77','ui','xapi-labs/ui','https://github.com/xapi-labs/ui','main',1,1,1),
             ('3','77','other','xapi-labs/other','https://github.com/xapi-labs/other','main',1,1,1);
      INSERT INTO github_project_repositories VALUES ('project-1','2',1);`);
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue(null);
    const details = await getAgentTask(
      new Request(`${origin}/api/v1/tasks?id=${task.id}`, {
        headers: { Authorization: `Bearer ${agent}` },
      }),
    );
    expect(await details.json()).toMatchObject({
      data: {
        githubIssue: {
          enabled: true,
          repositories: [
            { repository: 'xapi-labs/kanby' },
            { repository: 'xapi-labs/ui' },
          ],
          publication: null,
        },
      },
    });
    const route = (repository: string) =>
      patchAgentTask(
        agentRequest(
          agent,
          { action: 'issue.route', id: task.id, repository },
          crypto.randomUUID(),
        ),
      );
    try {
      expect((await route('xapi-labs/ui')).status).toBe(409);
      expect((await routeIssue(task.id, agent, 'xapi-labs/other')).status).toBe(
        403,
      );
      expect((await route('xapi-labs/ui')).status).toBe(200);
      expect((await route('xapi-labs/kanby')).status).toBe(409);
      expect(
        database.sqlite
          .prepare(
            'SELECT repository_id, status FROM github_issue_publications',
          )
          .all(),
      ).toEqual([{ repository_id: '2', status: 'pending' }]);
    } finally {
      app.mockRestore();
    }
  });

  it('publishes one Issue after Agent routing, then treats Issue closure as evidence', async () => {
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey: '',
      webhookSecret: 'test-webhook-secret',
    });
    const token = vi
      .spyOn(github, 'createInstallationToken')
      .mockResolvedValue('test-token');
    const fetch = vi.fn(async (request: Request) => {
      expect(request.url).toBe(
        'https://api.github.com/repos/xapi-labs/kanby/issues',
      );
      expect(request.method).toBe('POST');
      const payload = (await request.json()) as { title: string; body: string };
      expect(payload.title).toBe('[KANBY-51] Fix delivery');
      expect(payload.body).toContain('task=KANBY-51');
      expect(payload.body).not.toContain('Private details');
      return Response.json(
        {
          number: 72,
          title: payload.title,
          state: 'open',
          html_url: 'https://github.com/xapi-labs/kanby/issues/72',
        },
        { status: 201 },
      );
    });
    stubPrivateIssueTransport(fetch);
    try {
      const task = seedTask(database, { title: 'Fix delivery' });
      database.exec(`UPDATE tasks SET task_number = 51 WHERE id = '${task.id}';
        INSERT INTO github_agent_issue_routing VALUES ('project-1');`);
      await handoff(task.id, 'awaiting_review');
      expect(fetch).not.toHaveBeenCalled();
      await handoff(task.id, 'developing', 'agent');
      expect(fetch).not.toHaveBeenCalled();
      const routeToken = issueAgent();
      expect((await routeIssue(task.id, routeToken)).status).toBe(200);
      expect((await routeIssue(task.id, routeToken)).status).toBe(200);
      await runGitHubIssuePublications();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(token).toHaveBeenCalledWith(expect.anything(), '77', '1');
      const response = await signedWebhook('issues', 'generated-issue-closed', {
        action: 'closed',
        installation: { id: 77 },
        repository: { id: 1, full_name: 'xapi-labs/kanby' },
        sender: { login: 'alice' },
        issue: {
          number: 72,
          title: 'Fix delivery',
          state: 'closed',
          html_url: 'https://github.com/xapi-labs/kanby/issues/72',
        },
      });
      expect(response.status).toBe(200);
      expect(
        database.sqlite
          .prepare('SELECT status FROM tasks WHERE id = ?')
          .get(task.id),
      ).toEqual({ status: 'ideas' });
      expect(
        database.sqlite
          .prepare(
            'SELECT item_number, state FROM github_task_links WHERE task_id = ?',
          )
          .get(task.id),
      ).toEqual({ item_number: 72, state: 'closed' });
    } finally {
      vi.unstubAllGlobals();
      token.mockRestore();
      app.mockRestore();
    }
  });

  it('never sends another POST after an uncertain create and recovers the marked App Issue', async () => {
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey: '',
      webhookSecret: 'test-webhook-secret',
    });
    const token = vi
      .spyOn(github, 'createInstallationToken')
      .mockResolvedValue('test-token');
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(Response.json([]));
    stubPrivateIssueTransport(fetch);
    try {
      const task = seedTask(database);
      database.exec(
        "INSERT INTO github_agent_issue_routing VALUES ('project-1')",
      );
      const routeToken = issueAgent();
      expect((await routeIssue(task.id, routeToken)).status).toBe(200);
      const row = database.sqlite
        .prepare(
          'SELECT status, marker FROM github_issue_publications WHERE task_id = ?',
        )
        .get(task.id);
      expect(row?.status).toBe('uncertain');
      expect((await routeIssue(task.id, routeToken)).status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(1);
      database.exec('UPDATE github_issue_publications SET next_attempt_at = 0');
      await runGitHubIssuePublications();
      expect(
        fetch.mock.calls.map(([request]) => (request as Request).method),
      ).toEqual(['POST', 'GET']);
      const payload = {
        action: 'opened',
        installation: { id: 77 },
        repository: { id: 1, full_name: 'xapi-labs/kanby' },
        sender: { login: 'kanby[bot]' },
        issue: {
          number: 88,
          title: 'Recovered',
          state: 'open',
          html_url: 'https://github.com/xapi-labs/kanby/issues/88',
          body: `<!-- kanby-issue:${String(row?.marker)} -->`,
          user: { login: 'outsider', type: 'User' },
        },
      };
      await signedWebhook('issues', 'copied-marker', payload);
      expect(
        database.sqlite
          .prepare('SELECT status FROM github_issue_publications')
          .get(),
      ).toEqual({ status: 'uncertain' });
      await signedWebhook('issues', 'owned-marker', {
        ...payload,
        issue: { ...payload.issue, user: { login: 'kanby[bot]', type: 'Bot' } },
      });
      expect(
        database.sqlite
          .prepare('SELECT status,issue_number FROM github_issue_publications')
          .get(),
      ).toEqual({ status: 'done', issue_number: 88 });
      expect((await routeIssue(task.id, routeToken)).status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      token.mockRestore();
      app.mockRestore();
    }
  });

  it('claims a publication once across concurrent workers and retries a definite rejection', async () => {
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey: '',
      webhookSecret: 'test-webhook-secret',
    });
    const token = vi
      .spyOn(github, 'createInstallationToken')
      .mockRejectedValueOnce(new Error('token unavailable'))
      .mockResolvedValue('test-token');
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(
        Response.json(
          {
            number: 91,
            title: 'Created',
            state: 'open',
            html_url: 'https://github.com/xapi-labs/kanby/issues/91',
          },
          { status: 201 },
        ),
      );
    stubPrivateIssueTransport(fetch);
    try {
      const task = seedTask(database);
      database.exec(
        "INSERT INTO github_agent_issue_routing VALUES ('project-1')",
      );
      const routeToken = issueAgent();
      expect((await routeIssue(task.id, routeToken)).status).toBe(200);
      expect(fetch).not.toHaveBeenCalled();
      const state = () =>
        database.sqlite
          .prepare(
            'SELECT status, issue_number FROM github_issue_publications WHERE task_id = ?',
          )
          .get(task.id);
      expect(state()).toEqual({ status: 'pending', issue_number: null });
      database.exec('UPDATE github_issue_publications SET next_attempt_at = 0');
      await Promise.all([
        runGitHubIssuePublications(),
        runGitHubIssuePublications(),
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(state()).toEqual({ status: 'pending', issue_number: null });
      database.exec('UPDATE github_issue_publications SET next_attempt_at = 0');
      await Promise.all([
        runGitHubIssuePublications(),
        runGitHubIssuePublications(),
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(state()).toEqual({ status: 'done', issue_number: 91 });
    } finally {
      vi.unstubAllGlobals();
      token.mockRestore();
      app.mockRestore();
    }
  });

  it('finds a created Issue through GitHub when the worker restarted before saving it', async () => {
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey: '',
      webhookSecret: 'test-webhook-secret',
    });
    const token = vi
      .spyOn(github, 'createInstallationToken')
      .mockResolvedValue('test-token');
    const marker = 'f52771d9-7330-4194-86f8-732be7110c80';
    const fetch = vi.fn(async (request: Request) => {
      expect(request.method).toBe('GET');
      expect(new URL(request.url).searchParams.get('creator')).toBe(
        'kanby[bot]',
      );
      return Response.json([
        {
          number: 92,
          title: 'Found by recovery',
          state: 'open',
          html_url: 'https://github.com/xapi-labs/kanby/issues/92',
          body: `<!-- kanby-issue:${marker} -->`,
          performed_via_github_app: { id: 77 },
        },
      ]);
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const task = seedTask(database);
      database.sqlite
        .prepare(`INSERT INTO github_issue_publications (task_id, project_id, repository_id, marker, status, created_at, next_attempt_at)
        VALUES (?, 'project-1', '1', ?, 'sending', 1000, 0)`)
        .run(task.id, marker);
      await runGitHubIssuePublications();
      expect(
        database.sqlite
          .prepare(
            'SELECT status, issue_number FROM github_issue_publications WHERE task_id = ?',
          )
          .get(task.id),
      ).toEqual({ status: 'done', issue_number: 92 });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      token.mockRestore();
      app.mockRestore();
    }
  });

  it.each([
    ['an ambiguous gateway status', () => Response.json({}, { status: 502 })],
    [
      'an Issue from a different repository',
      () =>
        Response.json(
          {
            number: 91,
            title: 'Wrong repo',
            state: 'open',
            html_url: 'https://github.com/another/repo/issues/91',
          },
          { status: 201 },
        ),
    ],
  ])('keeps publication unresolved after %s', async (_case, response) => {
    const task = seedTask(database);
    database.exec(
      "INSERT INTO github_agent_issue_routing VALUES ('project-1')",
    );
    const app = vi
      .spyOn(github, 'getGitHubAppConfig')
      .mockReturnValueOnce(null)
      .mockReturnValue({
        appId: '77',
        slug: 'kanby',
        privateKey: '',
        webhookSecret: 'test-webhook-secret',
      });
    const token = vi
      .spyOn(github, 'createInstallationToken')
      .mockResolvedValue('test-token');
    const fetch = vi.fn(response);
    stubPrivateIssueTransport(fetch);
    try {
      const routeToken = issueAgent();
      expect((await routeIssue(task.id, routeToken)).status).toBe(200);
      expect(fetch).not.toHaveBeenCalled();
      await runGitHubIssuePublications();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(
        database.sqlite
          .prepare('SELECT status FROM github_issue_publications')
          .get(),
      ).toEqual({ status: 'uncertain' });
      expect(
        database.sqlite
          .prepare('SELECT COUNT(*) AS count FROM github_task_links')
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      vi.unstubAllGlobals();
      token.mockRestore();
      app.mockRestore();
    }
  });

  it('keeps the handoff and durable request when immediate publication cannot read the queue', async () => {
    const task = seedTask(database);
    database.exec(
      "INSERT INTO github_agent_issue_routing VALUES ('project-1')",
    );
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey: '',
      webhookSecret: 'test-webhook-secret',
    });
    const original = database.prepare.bind(database);
    const prepare = vi.spyOn(database, 'prepare').mockImplementation((sql) => {
      if (sql.includes('SELECT outbox.*, gr.full_name'))
        throw new Error('DB read unavailable');
      return original(sql);
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const routeToken = issueAgent();
      const routed = await routeIssue(task.id, routeToken);
      expect(routed.status).toBe(200);
      expect(
        database.sqlite
          .prepare('SELECT status FROM github_issue_publications')
          .get(),
      ).toEqual({ status: 'pending' });
      expect(log).toHaveBeenCalledWith(
        'Kanby GitHub Issue publication failed',
        'Error',
      );
    } finally {
      log.mockRestore();
      prepare.mockRestore();
      app.mockRestore();
    }
  });

  it('keeps a pilot card open when its only PR merges into a feature branch', async () => {
    const task = seedTask(database, { id: 'pilot-nondefault-task' });
    database.sqlite
      .prepare(
        "INSERT INTO github_delivery_repositories VALUES ('project-1', '1')",
      )
      .run();
    database.sqlite
      .prepare(`INSERT INTO github_task_links (task_id,project_id,repository_id,kind,item_number,branch,url,title,state,ci_status,updated_at) VALUES (?, 'project-1', '1', 'pull_request', 42,
      'work', 'https://github.com/xapi-labs/kanby/pull/42', 'Non-default PR', 'open', NULL, 1)`)
      .run(task.id);
    const response = await signedWebhook(
      'pull_request',
      'pilot-nondefault-merge',
      pullRequestPayload({
        action: 'closed',
        merged: true,
        base: 'feature',
        at: '2026-01-01T10:02:00Z',
      }),
    );
    expect(response.status).toBe(200);
    expect(
      database.sqlite
        .prepare('SELECT status, turn_reason FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'ideas', turn_reason: null });
    expect(
      database.sqlite
        .prepare('SELECT state FROM github_task_links WHERE task_id = ?')
        .get(task.id),
    ).toEqual({ state: 'merged' });
  });

  it('adds multiple PRs from enabled repositories and preserves roles on relink', async () => {
    const task = seedTask(database, { id: 'web-role-links' });
    database.exec(`INSERT INTO github_repositories (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at)
      VALUES ('2', '77', 'client', 'xapi-labs/client', 'https://github.com/xapi-labs/client', 'main', 1, 1, 1);
      INSERT INTO github_project_repositories VALUES ('project-1', '2', 1)`);
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey: '',
      webhookSecret: '',
    });
    const item = vi
      .spyOn(github, 'getGitHubLinkedItem')
      .mockImplementation(async (_app, _install, repository, kind, number) => ({
        kind,
        number,
        title: `PR ${number}`,
        state: 'open',
        url: `https://github.com/${repository}/${kind === 'issue' ? 'issues' : 'pull'}/${number}`,
        branch: null,
        merged: false,
        headSha: 'a'.repeat(40),
      }));
    try {
      const owner = await createSessionToken(alice, sessionSecret);
      const link = (url: string, deliveryRole?: string) =>
        linkItem(
          new Request(`${origin}/api/github/task-link`, {
            method: 'POST',
            headers: {
              Cookie: `${SESSION_COOKIE}=${owner}`,
              Origin: origin,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              projectId: 'project-1',
              taskId: task.id,
              url,
              deliveryRole,
            }),
          }),
        );
      const required = 'https://github.com/xapi-labs/kanby/pull/22';
      const reference = 'https://github.com/xapi-labs/client/pull/22';
      expect((await link(required)).status).toBe(201);
      expect((await link(reference, 'reference')).status).toBe(201);
      expect((await link(reference)).status).toBe(201);
      expect(
        (await link('https://github.com/xapi-labs/kanby/issues/3', 'reference'))
          .status,
      ).toBe(400);
      const token = issueAgent();
      const relink = await patchAgentTask(
        agentRequest(
          token,
          {
            id: task.id,
            action: 'link',
            url: required,
            deliveryRole: 'reference',
          },
          'agent-relink-role',
        ),
      );
      expect(relink.status).toBe(200);
      expect(await relink.json()).toMatchObject({
        data: { deliveryRole: 'required' },
      });
      expect((await getTask('project-1', task.id))?.githubLinks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            url: reference,
            deliveryRole: 'reference',
          }),
          expect.objectContaining({ url: required, deliveryRole: 'required' }),
        ]),
      );
      expect((await getTask('project-1', task.id))?.githubLinks).toHaveLength(
        2,
      );
    } finally {
      item.mockRestore();
      app.mockRestore();
    }
  });

  it('submits on the last required merge while an associated reference PR remains open', async () => {
    const task = seedTask(database, { id: '0123abcd-mixed-delivery' });
    const referenceOnly = seedTask(database, { id: 'reference-merge-only' });
    const add = database.sqlite.prepare(`INSERT INTO github_task_links
      (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at, head_sha, delivery_role)
      VALUES (?, 'project-1', '1', 'pull_request', ?, ?, 'PR', 'open', 1, ?, ?)`);
    const url = (number: number) =>
      `https://github.com/xapi-labs/kanby/pull/${number}`;
    add.run(task.id, 42, url(42), 'a'.repeat(40), 'required');
    add.run(task.id, 43, url(43), 'a'.repeat(40), 'required');
    add.run(task.id, 44, url(44), null, 'reference');
    add.run(referenceOnly.id, 45, url(45), 'a'.repeat(40), 'reference');
    const merge = (number: number) =>
      signedWebhook(
        'pull_request',
        `role-merge-${number}`,
        pullRequestPayload({
          action: 'closed',
          number,
          merged: true,
          at: '2026-10-01T10:00:00Z',
        }),
      );
    expect((await merge(45)).status).toBe(200);
    expect(
      (await getTask('project-1', referenceOnly.id))?.submission,
    ).toBeUndefined();
    expect((await merge(42)).status).toBe(200);
    expect((await getTask('project-1', task.id))?.submission).toBeUndefined();
    expect((await merge(43)).status).toBe(200);
    const delivered = await getTask('project-1', task.id);
    expect(delivered?.submission?.state).toBe('pending');
    expect(delivered?.githubLinks).toContainEqual(
      expect.objectContaining({
        number: 44,
        state: 'open',
        deliveryRole: 'reference',
      }),
    );
  });

  it('removes only the selected URL from a card with an Issue and two PRs', async () => {
    const task = seedTask(database, { id: 'delivery-related-links' });
    const add = database.sqlite
      .prepare(`INSERT INTO github_task_links (task_id,project_id,repository_id,kind,item_number,branch,url,title,state,ci_status,updated_at) VALUES
      (?, 'project-1', '1', ?, ?, NULL, ?, 'Related item', 'open', NULL, 1)`);
    const originRepo = 'https://github.com/xapi-labs/kanby';
    add.run(task.id, 'issue', 2, `${originRepo}/issues/2`);
    add.run(task.id, 'pull_request', 9, `${originRepo}/pull/9`);
    add.run(task.id, 'pull_request', 8, `${originRepo}/pull/8`);
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const response = await unlinkItem(
      new Request(`${origin}/api/github/task-link`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          taskId: task.id,
          url: `${originRepo}/pull/9`,
        }),
      }),
    );
    expect(response.status).toBe(200);
    const { links } = (await response.json()) as {
      links: Array<{ number: number }>;
    };
    expect(links.map((link) => link.number)).toEqual([8, 2]);
  });

  it('rejects manual URL-only Issue imports', async () => {
    const app = vi.spyOn(github, 'getGitHubAppConfig').mockReturnValue({
      appId: '77',
      slug: 'kanby',
      privateKey: '',
      webhookSecret: '',
    });
    const get = vi.spyOn(github, 'getGitHubLinkedItem');
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    try {
      const response = await importIssue(
        new Request(`${origin}/api/github/issue-task`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `${SESSION_COOKIE}=${session}`,
            Origin: origin,
          },
          body: JSON.stringify({
            projectId: 'project-1',
            url: 'https://github.com/xapi-labs/kanby/issues/51',
          }),
        }),
      );
      expect(response.status).toBe(400);
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      app.mockRestore();
    }
  });

  it('opts a project into Agent Issue routing without choosing a repository', async () => {
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const request = (settings: Record<string, unknown>) =>
      patchGitHubSettings(
        new Request(`${origin}/api/github`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `${SESSION_COOKIE}=${session}`,
            Origin: origin,
          },
          body: JSON.stringify({ projectId: 'project-1', ...settings }),
        }),
      );
    expect((await request({ issueRepositoryId: '1' })).status).toBe(400);
    const updated = await request({ issueRoutingEnabled: true });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      connection: { issueRoutingEnabled: true },
    });
  });

  it('hands review and changes to the right people and waits for both PRs before acceptance', async () => {
    const task = seedTask(database, { id: '12345678-pilot' });
    database.exec(`
      INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES ('123', 'developer', 'Developer', NULL, 1, 1),
                               ('234', 'reviewer', 'Reviewer', NULL, 1, 1);
      INSERT INTO project_members VALUES ('project-1', '123', 'member', 1),
                                         ('project-1', '234', 'member', 1);
    `);
    const ownerSession = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const settings = await patchGitHubSettings(
      new Request(`${origin}/api/github`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${ownerSession}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          deliveryRepositoryId: '1',
        }),
      }),
    );
    expect(settings.status).toBe(200);
    const getTurn = () =>
      database.sqlite
        .prepare(
          'SELECT status, turn_user_id, turn_reason FROM tasks WHERE id = ?',
        )
        .get(task.id);
    for (const number of [42, 43]) {
      const response = await signedWebhook(
        'pull_request',
        `pilot-open-${number}`,
        pullRequestPayload({
          action: 'opened',
          taskReference: '12345678',
          number,
        }),
      );
      expect(response.status).toBe(200);
    }
    const reviewRequest = {
      ...pullRequestPayload({
        action: 'review_requested',
        at: '2026-01-01T10:00:00Z',
      }),
      requested_reviewer: { id: 234 },
    };
    await signedWebhook('pull_request', 'pilot-unmapped-review', {
      ...reviewRequest,
      requested_reviewer: { id: 999 },
    });
    expect(getTurn()).toEqual({
      status: 'building',
      turn_user_id: null,
      turn_reason: null,
    });
    await signedWebhook('pull_request', 'pilot-review', reviewRequest);
    expect(getTurn()).toEqual({
      status: 'building',
      turn_user_id: '234',
      turn_reason: 'awaiting_review',
    });
    await signedWebhook('pull_request_review', 'pilot-foreign-changes', {
      ...pullRequestPayload({ action: 'submitted' }),
      review: {
        state: 'changes_requested',
        submitted_at: '2026-01-01T10:00:30Z',
        user: { id: 999 },
      },
    });
    expect(getTurn()).toMatchObject({
      turn_user_id: '234',
      turn_reason: 'awaiting_review',
    });
    database.sqlite
      .prepare('UPDATE tasks SET task_number = 96 WHERE id = ?')
      .run(task.id);
    await signedWebhook('pull_request_review', 'pilot-changes', {
      ...pullRequestPayload({ action: 'submitted' }),
      review: {
        state: 'changes_requested',
        submitted_at: '2026-01-01T10:01:00Z',
        user: { id: 234 },
      },
    });
    await signedWebhook('pull_request', 'pilot-old-review', reviewRequest);
    expect(getTurn()).toEqual({
      status: 'building',
      turn_user_id: '123',
      turn_reason: 'developing',
    });
    await signedWebhook(
      'pull_request',
      'pilot-first-merge',
      pullRequestPayload({
        action: 'closed',
        merged: true,
        at: '2026-01-01T10:02:00Z',
      }),
    );
    expect(getTurn()).toEqual({
      status: 'building',
      turn_user_id: '123',
      turn_reason: 'developing',
    });
    await signedWebhook(
      'pull_request',
      'pilot-last-merge',
      pullRequestPayload({
        action: 'closed',
        merged: true,
        number: 43,
        base: 'feature',
        at: '2026-01-01T10:03:00Z',
      }),
    );
    expect(getTurn()).toEqual({
      status: 'building',
      turn_user_id: 'user-1',
      turn_reason: 'awaiting_acceptance',
    });
    await signedWebhook(
      'pull_request',
      'pilot-last-merge',
      pullRequestPayload({
        action: 'closed',
        merged: true,
        number: 43,
        base: 'feature',
        at: '2026-01-01T10:03:00Z',
      }),
    );
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM task_events WHERE task_id = ? AND kind = 'submission.submitted'",
        )
        .get(task.id),
    ).toEqual({ count: 1 });
    const submitted = await getTask('project-1', task.id);
    expect(submitted?.submission).toMatchObject({
      state: 'pending',
      historical: false,
    });
  });

  it('keeps a later manual turn clear when an older GitHub review or merge arrives', async () => {
    const task = seedTask(database, { id: 'abcd1020-manual-clear' });
    database.exec(`INSERT INTO github_delivery_repositories VALUES ('project-1', '1');
      INSERT INTO users (id, login, name, avatar_url, created_at, updated_at) VALUES ('123', 'developer', 'Developer', NULL, 1, 1);
      INSERT INTO project_members VALUES ('project-1', '123', 'member', 1);
      INSERT INTO task_events (id, project_id, task_id, source, kind, actor_name, summary, created_at)
      VALUES ('manual-clear', 'project-1', '${task.id}', 'user', 'turn.changed', 'Alice', 'Cleared', 1767261900000);`);
    const open = pullRequestPayload({
      action: 'opened',
      taskReference: 'abcd1020',
    });
    await signedWebhook('pull_request', 'manual-turn-pr-open', open);
    await signedWebhook('pull_request', 'manual-turn-pr-review', {
      ...pullRequestPayload({
        action: 'review_requested',
        at: '2026-01-01T10:02:00Z',
      }),
      requested_reviewer: { id: 123 },
    });
    await signedWebhook(
      'pull_request',
      'manual-turn-pr-merge',
      pullRequestPayload({
        action: 'closed',
        merged: true,
        at: '2026-01-01T10:03:00Z',
      }),
    );
    expect(await getTask('project-1', task.id)).toMatchObject({
      status: 'building',
      turn: undefined,
    });
    expect((await getTask('project-1', task.id))?.submission).toBeUndefined();
  });

  it('records historical merges without initiating a new acceptance turn', async () => {
    const task = seedTask(database, { id: 'abcd1021-backfill-acceptance' });
    const payload = pullRequestPayload({
      action: 'closed',
      merged: true,
      at: '2026-01-01T10:03:00Z',
      taskReference: 'abcd1021',
    });
    await processGitHubWebhook(
      'pull_request',
      'backfill-completion',
      JSON.stringify(payload),
      'project-1',
    );
    expect((await getTask('project-1', task.id))?.submission).toBeUndefined();
    expect(
      database.sqlite
        .prepare('SELECT state FROM github_task_links WHERE task_id = ?')
        .get(task.id),
    ).toEqual({ state: 'merged' });
  });

  it('leaves GitHub completion pending until every linked PR head is known', async () => {
    const task = seedTask(database, { id: 'abcdf021-unknown-head' });
    const incomplete = pullRequestPayload({
      action: 'closed',
      merged: true,
      taskReference: 'abcdf021',
      headSha: null,
    });
    expect(
      (await signedWebhook('pull_request', 'unknown-head-merge', incomplete))
        .status,
    ).toBe(200);
    expect((await getTask('project-1', task.id))?.submission).toBeUndefined();
    const complete = pullRequestPayload({
      action: 'closed',
      merged: true,
      taskReference: 'abcdf021',
    });
    expect(
      (await signedWebhook('pull_request', 'known-head-merge', complete))
        .status,
    ).toBe(200);
    expect((await getTask('project-1', task.id))?.submission?.state).toBe(
      'pending',
    );
  });

  it('provides defaults and lets only the owner persist adjusted rules', async () => {
    expect(await getProjectGitHubAutomation('project-1')).toEqual(
      DEFAULT_GITHUB_AUTOMATION,
    );
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const automation = {
      issueTaskCreation: false,
      autoLinkPullRequests: false,
      pullRequestOpenStatus: 'ideas',
      completionStatus: null,
      showCiFailures: false,
    } as const;
    const response = await patchGitHubSettings(
      new Request(`${origin}/api/github`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
        },
        body: JSON.stringify({ projectId: 'project-1', automation }),
      }),
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      connection: { automation: typeof automation };
    };
    expect(payload.connection.automation).toEqual(automation);
    expect(await getProjectGitHubAutomation('project-1')).toEqual(automation);

    const now = Date.now();
    database.sqlite
      .prepare(
        `INSERT INTO users (id, login, name, avatar_url, created_at, updated_at)
         VALUES ('user-2', 'bob', 'Bob', NULL, ?, ?)`,
      )
      .run(now, now);
    database.sqlite
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, created_at)
         VALUES ('project-1', 'user-2', 'member', ?)`,
      )
      .run(now);
    const memberSession = await createSessionToken(
      { id: 'user-2', login: 'bob', name: 'Bob', avatarUrl: null },
      sessionSecret,
    );
    const denied = await patchGitHubSettings(
      new Request(`${origin}/api/github`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${memberSession}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          automation: DEFAULT_GITHUB_AUTOMATION,
        }),
      }),
    );
    expect(denied.status).toBe(403);
    expect(await getProjectGitHubAutomation('project-1')).toEqual(automation);
  });

  it('extracts only explicit full/ref trailers or kanby branches', () => {
    expect(
      extractKanbyTaskReference({
        body: 'Summary\n\nKanby-Task: ABCDEF12',
        branch: 'feature/no-match',
      }),
    ).toBe('abcdef12');
    expect(
      extractKanbyTaskReference({
        body: '',
        branch: 'kanby/12345678-ci-warning',
      }),
    ).toBe('12345678');
    expect(
      extractKanbyTaskReference({
        body: 'Fixes issue 12345678',
        branch: 'feature/12345678',
      }),
    ).toBeNull();
    expect(
      extractKanbyTaskReference({ body: 'Kanby-Task: short', branch: '' }),
    ).toBeNull();
  });

  it('imports one selected Issue exactly once and links the created task', async () => {
    database.sqlite
      .prepare(
        `INSERT INTO github_events
         (id, project_id, repository_id, kind, action, item_number, title, summary, url, actor_login, actor_avatar_url, created_at)
         VALUES ('issue-event', 'project-1', '1', 'issues', 'opened', 17, 'Fix mobile drag', 'xapi-labs/kanby #17 · opened', 'https://github.com/xapi-labs/kanby/issues/17', 'alice', NULL, ?)`,
      )
      .run(Date.now());
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const request = () =>
      new Request(`${origin}/api/github/issue-task`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          eventId: 'issue-event',
        }),
      });
    const responses = await Promise.all([
      importIssue(request()),
      importIssue(request()),
    ]);
    const payloads = (await Promise.all(
      responses.map((response) => response.json()),
    )) as { task: { id: string } }[];
    const firstPayload = payloads[0];

    expect(
      responses.map((response) => response.status).sort((a, b) => a - b),
    ).toEqual([200, 201]);
    expect(payloads[1].task.id).toBe(firstPayload.task.id);
    for (const payload of payloads) {
      expect(payload.task).toMatchObject({
        owner: { id: 'user-1' },
        turn: { kind: 'member', user: { id: 'user-1' }, reason: 'developing' },
      });
    }
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND kind = 'turn.changed'",
        )
        .get(firstPayload.task.id),
    ).toEqual({ n: 1 });
    expect(
      database.sqlite
        .prepare(
          `SELECT title, note, status, owner_login FROM tasks
           WHERE id = ?`,
        )
        .get(firstPayload.task.id),
    ).toEqual({
      title: 'Fix mobile drag',
      note: 'https://github.com/xapi-labs/kanby/issues/17',
      status: 'ideas',
      owner_login: 'alice',
    });
    expect(
      database.sqlite
        .prepare(
          `SELECT kind, item_number FROM github_task_links WHERE task_id = ?`,
        )
        .get(firstPayload.task.id),
    ).toEqual({ kind: 'issue', item_number: 17 });
    expect(
      database.sqlite
        .prepare(
          `SELECT COUNT(*) AS count FROM tasks WHERE project_id = 'project-1' AND title = 'Fix mobile drag'`,
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  it('reuses a task already linked to the Issue instead of duplicating it', async () => {
    const task = seedTask(database, { id: 'task-existing-issue' });
    const now = Date.now();
    database.sqlite
      .prepare(
        `INSERT INTO github_task_links
         (task_id, project_id, repository_id, kind, item_number, branch, url, title, state, ci_status, updated_at)
         VALUES (?, 'project-1', '1', 'issue', 19, NULL, 'https://github.com/xapi-labs/kanby/issues/19', 'Existing issue', 'open', NULL, ?)`,
      )
      .run(task.id, now);
    database.sqlite
      .prepare(
        `INSERT INTO github_events
         (id, project_id, repository_id, kind, action, item_number, title, summary, url, actor_login, actor_avatar_url, created_at)
         VALUES ('existing-issue-event', 'project-1', '1', 'issues', 'opened', 19, 'Existing issue', 'issue', 'https://github.com/xapi-labs/kanby/issues/19', 'alice', NULL, ?)`,
      )
      .run(now);

    const result = await importGitHubIssueTask(
      'project-1',
      'existing-issue-event',
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    );
    expect(result && result !== 'disabled' ? result.task.id : null).toBe(
      task.id,
    );
    expect(result && result !== 'disabled' ? result.created : null).toBe(false);
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM tasks WHERE project_id = 'project-1'",
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  it('blocks Issue import when its project rule is disabled', async () => {
    await setProjectGitHubAutomation('project-1', 'user-1', {
      ...DEFAULT_GITHUB_AUTOMATION,
      issueTaskCreation: false,
    });
    database.sqlite
      .prepare(
        `INSERT INTO github_events
         (id, project_id, repository_id, kind, action, item_number, title, summary, url, actor_login, actor_avatar_url, created_at)
         VALUES ('disabled-issue', 'project-1', '1', 'issues', 'opened', 18, 'Do not import', 'issue', 'https://github.com/xapi-labs/kanby/issues/18', 'alice', NULL, ?)`,
      )
      .run(Date.now());
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const response = await importIssue(
      new Request(`${origin}/api/github/issue-task`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          eventId: 'disabled-issue',
        }),
      }),
    );
    expect(response.status).toBe(409);
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM tasks WHERE title = 'Do not import'",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it('rejects hostile settings and cross-origin Issue imports', async () => {
    const session = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const invalidSettings = await patchGitHubSettings(
      new Request(`${origin}/api/github`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: origin,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          automation: {
            ...DEFAULT_GITHUB_AUTOMATION,
            completionStatus: 'deleted',
          },
        }),
      }),
    );
    expect(invalidSettings.status).toBe(400);
    expect(await getProjectGitHubAutomation('project-1')).toEqual(
      DEFAULT_GITHUB_AUTOMATION,
    );

    const forgedImport = await importIssue(
      new Request(`${origin}/api/github/issue-task`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE}=${session}`,
          Origin: 'https://evil.test',
        },
        body: JSON.stringify({
          projectId: 'project-1',
          eventId: 'missing',
        }),
      }),
    );
    expect(forgedImport.status).toBe(403);
  });

  it('auto-links a marked PR and moves only unfinished work to building', async () => {
    const task = seedTask(database, {
      id: 'abcdef12-1234-4234-8234-abcdef123456',
    });
    const opened = await signedWebhook(
      'pull_request',
      'delivery-pr-opened',
      pullRequestPayload({ action: 'opened', taskReference: 'ABCDEF12' }),
    );
    expect(opened.status).toBe(200);
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'building' });
    expect(
      database.sqlite
        .prepare(
          'SELECT kind, item_number, branch FROM github_task_links WHERE task_id = ?',
        )
        .get(task.id),
    ).toEqual({
      kind: 'pull_request',
      item_number: 42,
      branch: 'github-automation',
    });

    const shipped = seedTask(database, {
      id: '12345678-1234-4234-8234-abcdef123456',
    });
    database.sqlite
      .prepare("UPDATE tasks SET status = 'shipped' WHERE id = ?")
      .run(shipped.id);
    await signedWebhook(
      'pull_request',
      'delivery-pr-opened-shipped',
      pullRequestPayload({ action: 'opened', taskReference: '12345678' }),
    );
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(shipped.id),
    ).toEqual({ status: 'shipped' });
  });

  it('does not auto-link an ambiguous short task reference across projects', async () => {
    seedTask(database, { id: 'feedbeef-1111-4111-8111-111111111111' });
    const now = Date.now();
    database.sqlite
      .prepare(
        `INSERT INTO projects (id, name, slug, owner_id, created_at, updated_at)
         VALUES ('project-2', 'Project Two', 'project-two', 'user-1', ?, ?)`,
      )
      .run(now, now);
    database.sqlite
      .prepare(
        `INSERT INTO github_project_repositories (project_id, repository_id, created_at)
         VALUES ('project-2', '1', ?)`,
      )
      .run(now);
    database.sqlite
      .prepare(
        `INSERT INTO tasks
         (id, project_id, title, note, tag, owner_id, owner_login, owner_name,
          owner_avatar_url, due, status, position, created_at, updated_at, archived_at, created_by)
         VALUES ('feedbeef-2222-4222-8222-222222222222', 'project-2', 'Collision', '', '代码',
                 'user-1', 'alice', 'Alice', NULL, NULL, 'ideas', 0, ?, ?, NULL, 'user-1')`,
      )
      .run(now, now);

    database.exec(`INSERT INTO github_project_installations (project_id, installation_id, connected_by, created_at)
      VALUES ('project-2', '77', 'user-1', 1)`);
    await signedWebhook(
      'pull_request',
      'delivery-ambiguous-pr',
      pullRequestPayload({ action: 'opened', taskReference: 'feedbeef' }),
    );
    expect(
      database.sqlite
        .prepare(
          `SELECT COUNT(*) AS count FROM github_task_links WHERE item_number = 42`,
        )
        .get(),
    ).toEqual({ count: 0 });
    database.exec(
      `UPDATE tasks SET task_number = 7 WHERE project_id IN ('project-1', 'project-2');`,
    );
    await signedWebhook(
      'pull_request',
      'delivery-ambiguous-number',
      pullRequestPayload({ action: 'opened', taskReference: 'KANBY-7' }),
    );
    expect(
      database.sqlite
        .prepare('SELECT COUNT(*) AS count FROM github_task_links')
        .get(),
    ).toEqual({ count: 0 });
    await signedWebhook(
      'pull_request',
      'delivery-qualified-number',
      pullRequestPayload({
        action: 'opened',
        taskReference: 'project-two/KANBY-7',
      }),
    );
    expect(
      database.sqlite
        .prepare('SELECT project_id, task_id FROM github_task_links')
        .all(),
    ).toEqual([
      {
        project_id: 'project-2',
        task_id: 'feedbeef-2222-4222-8222-222222222222',
      },
    ]);
  });

  it('does not auto-link a marked PR when that project rule is off', async () => {
    const task = seedTask(database, {
      id: 'deadbeef-1234-4234-8234-abcdef123456',
    });
    await setProjectGitHubAutomation('project-1', 'user-1', {
      ...DEFAULT_GITHUB_AUTOMATION,
      autoLinkPullRequests: false,
    });
    await signedWebhook(
      'pull_request',
      'delivery-disabled-pr-link',
      pullRequestPayload({ action: 'opened', taskReference: 'deadbeef' }),
    );
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'ideas' });
    expect(
      database.sqlite
        .prepare(
          'SELECT COUNT(*) AS count FROM github_task_links WHERE task_id = ?',
        )
        .get(task.id),
    ).toEqual({ count: 0 });
  });

  it('does not auto-link a marked Pull Request submitted from a fork', async () => {
    const task = seedTask(database, {
      id: 'badc0ffe-1234-4234-8234-abcdef123456',
    });
    await signedWebhook(
      'pull_request',
      'delivery-fork-pr',
      pullRequestPayload({
        action: 'opened',
        taskReference: 'badc0ffe',
        headRepositoryId: 999,
      }),
    );
    expect(
      database.sqlite
        .prepare(
          'SELECT COUNT(*) AS count FROM github_task_links WHERE task_id = ?',
        )
        .get(task.id),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'ideas' });
  });

  it('ignores a delayed older PR event after a newer close', async () => {
    const task = seedTask(database, { id: '0123abcd-late-event' });
    const opened = pullRequestPayload({
      action: 'opened',
      taskReference: '0123abcd',
      at: '2026-10-01T10:00:00Z',
    });
    const closed = pullRequestPayload({
      action: 'closed',
      taskReference: '0123abcd',
      at: '2026-10-01T11:00:00Z',
    });
    expect((await signedWebhook('pull_request', 'late-1', opened)).status).toBe(
      200,
    );
    expect((await signedWebhook('pull_request', 'late-2', closed)).status).toBe(
      200,
    );
    database.sqlite
      .prepare("UPDATE tasks SET status = 'ideas' WHERE id = ?")
      .run(task.id);
    // A replay of the original "opened" delivery arrives after the close.
    expect((await signedWebhook('pull_request', 'late-3', opened)).status).toBe(
      200,
    );
    expect(
      database.sqlite
        .prepare(
          "SELECT state FROM github_task_links WHERE task_id = ? AND kind = 'pull_request'",
        )
        .get(task.id),
    ).toEqual({ state: 'closed' });
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'ideas' });
  });

  it('submits a merged PR to the card reviewer when it differs from the owner', async () => {
    const task = seedTask(database, { id: '0123abcd-reviewer-merge' });
    database.sqlite
      .prepare(
        'INSERT INTO users (id, login, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)',
      )
      .run('user-2', 'bob', 'Bob');
    database.sqlite
      .prepare(
        "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('project-1', 'user-2', 'member', 1)",
      )
      .run();
    database.sqlite
      .prepare("UPDATE tasks SET reviewer_id = 'user-2' WHERE id = ?")
      .run(task.id);
    const merged = pullRequestPayload({
      action: 'closed',
      taskReference: '0123abcd',
      merged: true,
      at: '2026-10-01T10:00:00Z',
    });
    expect(
      (await signedWebhook('pull_request', 'reviewer-merge-1', merged)).status,
    ).toBe(200);
    expect(
      database.sqlite
        .prepare(
          'SELECT status, acceptor_user_id FROM task_submissions WHERE task_id = ?',
        )
        .get(task.id),
    ).toEqual({ status: 'pending', acceptor_user_id: 'user-2' });
    expect(
      database.sqlite
        .prepare('SELECT turn_user_id, turn_reason FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ turn_user_id: 'user-2', turn_reason: 'awaiting_acceptance' });
  });

  it('submits default GitHub merges for human acceptance exactly once, even after return', async () => {
    const task = seedTask(database, { id: '0123abcd-auto-accept' });
    const tokenId = 'b73c526a-f6ad-4621-96a8-0d12d235ddb3';
    const token = seedAgentToken(
      database,
      tokenId,
      'e'.repeat(48),
      'Delivery Agent',
    );
    expect(
      (
        await patchAgentTask(
          agentRequest(
            token,
            { id: task.id, action: 'claim' },
            'delivery-claim',
          ),
        )
      ).status,
    ).toBe(200);
    const merged = pullRequestPayload({
      action: 'closed',
      taskReference: '0123abcd',
      merged: true,
      at: '2026-10-01T10:00:00Z',
    });
    const merge = (delivery: string) =>
      signedWebhook('pull_request', delivery, merged);
    const state = () =>
      database.sqlite
        .prepare(
          'SELECT status, turn_user_id, turn_token_id, turn_reason, turn_since, updated_at FROM tasks WHERE id = ?',
        )
        .get(task.id);
    const review = () =>
      database.sqlite
        .prepare(
          'SELECT status, acceptor_user_id, submitter_token_id, submitted_at FROM task_submissions WHERE task_id = ?',
        )
        .get(task.id);
    expect((await merge('default-accept-1')).status).toBe(200);
    expect(state()).toMatchObject({
      status: 'building',
      turn_reason: 'awaiting_acceptance',
      turn_user_id: 'user-1',
    });
    expect(review()).toMatchObject({
      status: 'pending',
      acceptor_user_id: 'user-1',
      submitter_token_id: tokenId,
    });
    const originalWait = state()?.turn_since;
    expect((await merge('default-accept-2')).status).toBe(200);
    expect(state()?.turn_since).toBe(originalWait);
    const owner = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const response = await webTask(
      new Request(`${origin}/api/tasks`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          Cookie: `${SESSION_COOKIE}=${owner}`,
        },
        body: JSON.stringify({
          id: task.id,
          projectId: 'project-1',
          action: 'request_changes',
          reason: 'Add verification evidence',
          updatedAt: state()?.updated_at,
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect((await merge('default-accept-3')).status).toBe(200);
    // A redelivery with the timestamp omitted must still deduplicate the PR.
    const retryTime = Number(state()?.updated_at) + 10_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(retryTime);
    try {
      expect(
        (
          await signedWebhook('pull_request', 'default-accept-4', {
            ...merged,
            pull_request: {
              ...merged.pull_request,
              merged_at: undefined,
              updated_at: undefined,
            },
          })
        ).status,
      ).toBe(200);
    } finally {
      clock.mockRestore();
    }
    expect(state()).toMatchObject({
      status: 'building',
      turn_token_id: tokenId,
      turn_reason: 'developing',
    });
    expect(review()).toMatchObject({ status: 'returned' });
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM task_events WHERE task_id = ? AND kind = 'submission.submitted'",
        )
        .get(task.id),
    ).toEqual({ count: 1 });
  });

  it('honors adjusted PR/open and completion targets without completing an unmerged PR', async () => {
    const task = seedTask(database, {
      id: '87654321-1234-4234-8234-abcdef123456',
    });
    await setProjectGitHubAutomation('project-1', 'user-1', {
      ...DEFAULT_GITHUB_AUTOMATION,
      pullRequestOpenStatus: 'ideas',
      completionStatus: 'building',
    });
    await signedWebhook(
      'pull_request',
      'delivery-custom-open',
      pullRequestPayload({ action: 'opened', taskReference: '87654321' }),
    );
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'ideas' });

    await signedWebhook(
      'pull_request',
      'delivery-unmerged-close',
      pullRequestPayload({ action: 'closed', merged: false }),
    );
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'ideas' });

    await signedWebhook(
      'pull_request',
      'delivery-merged-close',
      pullRequestPayload({ action: 'closed', merged: true }),
    );
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'building' });
  });

  it('supports record-only PR and completion rules', async () => {
    const task = seedTask(database, {
      id: 'cafebabe-1234-4234-8234-abcdef123456',
    });
    await setProjectGitHubAutomation('project-1', 'user-1', {
      ...DEFAULT_GITHUB_AUTOMATION,
      pullRequestOpenStatus: null,
      completionStatus: null,
    });
    await signedWebhook(
      'pull_request',
      'delivery-record-only-open',
      pullRequestPayload({ action: 'opened', taskReference: 'cafebabe' }),
    );
    await signedWebhook(
      'pull_request',
      'delivery-record-only-merge',
      pullRequestPayload({ action: 'closed', merged: true }),
    );
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'ideas' });
    expect(
      database.sqlite
        .prepare('SELECT state FROM github_task_links WHERE task_id = ?')
        .get(task.id),
    ).toEqual({ state: 'merged' });
  });

  it('respects completion off even on a configured pilot repository', async () => {
    const task = seedTask(database, { id: 'abca0025-pilot-off' });
    database.exec(
      "INSERT INTO github_delivery_repositories VALUES ('project-1', '1')",
    );
    await setProjectGitHubAutomation('project-1', 'user-1', {
      ...DEFAULT_GITHUB_AUTOMATION,
      completionStatus: null,
    });
    await signedWebhook(
      'pull_request',
      'pilot-off-merge',
      pullRequestPayload({
        action: 'closed',
        merged: true,
        at: '2026-10-01T10:00:00Z',
        taskReference: 'abca0025',
      }),
    );
    expect(await getTask('project-1', task.id)).toMatchObject({
      status: 'ideas',
      turn: undefined,
    });
    expect((await getTask('project-1', task.id))?.submission).toBeUndefined();
  });

  it.each(['not_planned', 'duplicate'])(
    'records an issue closed as %s without submitting the card',
    async (reason) => {
      const task = seedTask(database, { id: 'task-discarded-issue' });
      database.sqlite
        .prepare(
          `INSERT INTO github_task_links
         (task_id, project_id, repository_id, kind, item_number, url, title, state, updated_at)
         VALUES (?, 'project-1', '1', 'issue', 73, 'https://github.com/xapi-labs/kanby/issues/73', 'Discarded issue', 'open', ?)`,
        )
        .run(task.id, Date.now());
      const at = '2026-10-01T10:00:00Z';
      expect(
        (
          await signedWebhook('issues', 'discarded-issue-' + reason, {
            action: 'closed',
            installation: { id: 77 },
            repository: { id: 1, full_name: 'xapi-labs/kanby' },
            issue: {
              number: 73,
              title: 'Discarded issue',
              html_url: 'https://github.com/xapi-labs/kanby/issues/73',
              state: 'closed',
              state_reason: reason,
              updated_at: at,
              closed_at: at,
            },
          })
        ).status,
      ).toBe(200);
      const card = await getTask('project-1', task.id);
      expect(card?.status).toBe('ideas');
      expect(card?.submission).toBeUndefined();
      expect(card?.githubLinks?.[0]?.state).toBe('closed');
    },
  );

  it('submits a closed linked Issue and invalidates its evidence when the Issue reopens', async () => {
    const task = seedTask(database, { id: 'task-closed-issue' });
    database.sqlite
      .prepare(
        `INSERT INTO github_task_links
         (task_id, project_id, repository_id, kind, item_number, branch, url, title, state, ci_status, updated_at)
         VALUES (?, 'project-1', '1', 'issue', 73, NULL, 'https://github.com/xapi-labs/kanby/issues/73', 'Close me', 'open', NULL, ?)`,
      )
      .run(task.id, Date.now());
    const issuePayload = {
      action: 'closed',
      installation: { id: 77 },
      repository: { id: 1, full_name: 'xapi-labs/kanby' },
      sender: { login: 'alice' },
      issue: {
        number: 73,
        title: 'Close me',
        html_url: 'https://github.com/xapi-labs/kanby/issues/73',
        state: 'closed',
        updated_at: '2026-10-01T10:00:00Z',
        closed_at: '2026-10-01T10:00:00Z',
      },
    };
    expect(
      (await signedWebhook('issues', 'delivery-issue-closed', issuePayload))
        .status,
    ).toBe(200);
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(task.id),
    ).toEqual({ status: 'building' });
    expect((await getTask('project-1', task.id))?.submission).toMatchObject({
      state: 'pending',
      evidence: [issuePayload.issue.html_url],
    });
    expect(
      (
        await signedWebhook('issues', 'delivery-issue-reopened', {
          ...issuePayload,
          action: 'reopened',
          issue: {
            ...issuePayload.issue,
            state: 'open',
            updated_at: '2026-10-01T10:01:00Z',
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (await signedWebhook('issues', 'delivery-delayed-close', issuePayload))
        .status,
    ).toBe(200);
    const reopened = await getTask('project-1', task.id);
    expect(reopened?.submission?.state).toBe('stale');
    const owner = await createSessionToken(
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
      sessionSecret,
    );
    const blocked = await webTask(
      new Request(`${origin}/api/tasks`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          Cookie: `${SESSION_COOKIE}=${owner}`,
        },
        body: JSON.stringify({
          projectId: 'project-1',
          id: task.id,
          action: 'approve',
          updatedAt: reopened?.updatedAt,
        }),
      }),
    );
    expect(await blocked.json()).toMatchObject({ code: 'submission_stale' });
  });

  it('keeps the imported Issue and its completion association after linking a PR', async () => {
    database.sqlite
      .prepare(
        `INSERT INTO github_events
         (id, project_id, repository_id, kind, action, item_number, title, summary, url, actor_login, actor_avatar_url, created_at)
         VALUES ('issue-before-pr', 'project-1', '1', 'issues', 'opened', 74, 'Imported issue', 'issue', 'https://github.com/xapi-labs/kanby/issues/74', 'alice', NULL, ?)`,
      )
      .run(Date.now());
    const imported = await importGitHubIssueTask(
      'project-1',
      'issue-before-pr',
      { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    );
    expect(imported && imported !== 'disabled').toBe(true);
    if (!imported || imported === 'disabled') throw new Error('import failed');
    const reference = imported.task.id.slice(0, 8);

    await signedWebhook(
      'pull_request',
      'delivery-pr-after-issue',
      pullRequestPayload({ action: 'opened', taskReference: reference }),
    );
    expect(
      database.sqlite
        .prepare(
          'SELECT kind FROM github_task_links WHERE task_id = ? ORDER BY kind',
        )
        .all(imported.task.id),
    ).toEqual([{ kind: 'issue' }, { kind: 'pull_request' }]);

    await signedWebhook('issues', 'delivery-imported-issue-closed', {
      action: 'closed',
      installation: { id: 77 },
      repository: { id: 1, full_name: 'xapi-labs/kanby' },
      sender: { login: 'alice' },
      issue: {
        number: 74,
        title: 'Imported issue',
        html_url: 'https://github.com/xapi-labs/kanby/issues/74',
        state: 'closed',
      },
    });
    expect(
      database.sqlite
        .prepare('SELECT status FROM tasks WHERE id = ?')
        .get(imported.task.id),
    ).toEqual({ status: 'building' });
    expect(
      (await getTask('project-1', imported.task.id))?.submission,
    ).toBeUndefined();
    expect(
      database.sqlite
        .prepare(
          'SELECT kind, state FROM github_task_links WHERE task_id = ? ORDER BY kind',
        )
        .all(imported.task.id),
    ).toEqual([
      { kind: 'issue', state: 'closed' },
      { kind: 'pull_request', state: 'open' },
    ]);
  });

  it('verifies CI criteria only for the approved workflow and the current selected PR head', async () => {
    const { createAcceptanceCriterion } = await import('@/lib/db');
    const task = seedTask(database, { id: 'c100acce-typed-ci' });
    const created = await createAcceptanceCriterion(
      'project-1',
      task.id,
      'Workflow check',
      task.updatedAt,
      {
        actorId: 'user-1',
        actorName: 'Alice',
        actorLogin: 'alice',
        actorAvatarUrl: null,
      },
      { verifier: 'ci', workflow: '42' },
    );
    expect(created?.acceptanceCriteria[0]?.completed).toBe(false);
    await signedWebhook(
      'pull_request',
      'typed-ci-open',
      pullRequestPayload({
        action: 'opened',
        taskReference: 'c100acce',
        at: '2026-10-01T10:00:00Z',
      }),
    );
    const item = async () =>
      (await getTask('project-1', task.id))?.acceptanceCriteria[0];
    const run = async (
      delivery: string,
      updates: Record<string, unknown> = {},
    ) =>
      signedWebhook('workflow_run', delivery, {
        action: 'completed',
        installation: { id: 77 },
        repository: { id: 1, full_name: 'xapi-labs/kanby' },
        workflow_run: {
          id: 99,
          workflow_id: 42,
          name: 'CI',
          head_branch: 'github-automation',
          head_sha: 'a'.repeat(40),
          head_repository: { id: 1 },
          updated_at: '2026-10-01T10:01:00Z',
          conclusion: 'success',
          ...updates,
        },
      });
    const { verifyGitHubAcceptanceRun } =
      await import('@/lib/github-acceptance');
    const originalBatch = database.batch.bind(database);
    const race = vi
      .spyOn(database, 'batch')
      .mockImplementationOnce(async (statements) => {
        database.sqlite
          .prepare(
            'UPDATE github_task_links SET head_sha = ? WHERE task_id = ?',
          )
          .run('b'.repeat(40), task.id);
        return originalBatch(statements);
      });
    try {
      await verifyGitHubAcceptanceRun({
        repositoryId: '1',
        projectIds: ['project-1'],
        workflow: '42',
        headSha: 'a'.repeat(40),
        runId: 99,
        occurredAt: Date.parse('2026-10-01T10:01:00Z'),
        passed: true,
      });
      expect((await item())?.completed).toBe(false);
    } finally {
      race.mockRestore();
      database.sqlite
        .prepare('UPDATE github_task_links SET head_sha = ? WHERE task_id = ?')
        .run('a'.repeat(40), task.id);
    }
    expect((await run('typed-ci-unrelated', { workflow_id: 17 })).status).toBe(
      200,
    );
    expect(
      (await run('typed-ci-old-head', { head_sha: 'b'.repeat(40) })).status,
    ).toBe(200);
    expect(
      (await run('typed-ci-fork', { head_repository: { id: 99 } })).status,
    ).toBe(200);
    expect((await item())?.completed).toBe(false);
    expect((await run('typed-ci-confirmed')).status).toBe(200);
    expect(await item()).toMatchObject({
      completed: true,
      verifier: 'ci',
      workflow: '42',
      evidence: 'https://github.com/xapi-labs/kanby/actions/runs/99',
      verifiedBy: 'github:1',
    });
    expect(
      (
        await run('typed-ci-older-failure', {
          updated_at: '2026-10-01T10:00:30Z',
          conclusion: 'failure',
        })
      ).status,
    ).toBe(200);
    expect((await item())?.completed).toBe(true);
    expect(
      (
        await signedWebhook(
          'pull_request',
          'typed-ci-new-head',
          pullRequestPayload({
            action: 'synchronize',
            headSha: 'b'.repeat(40),
            at: '2026-10-01T10:02:00Z',
          }),
        )
      ).status,
    ).toBe(200);
    expect((await item())?.completed).toBe(false);
    expect((await item())?.evidence).toBeUndefined();
    expect(
      (
        await run('typed-ci-required-new-head', {
          head_sha: 'b'.repeat(40),
          updated_at: '2026-10-01T10:03:00Z',
        })
      ).status,
    ).toBe(200);
    expect((await item())?.completed).toBe(true);
    database.sqlite
      .prepare(
        "UPDATE github_task_links SET delivery_role = 'reference' WHERE task_id = ?",
      )
      .run(task.id);
    expect((await item())?.completed).toBe(false);
    expect(
      (
        await run('typed-ci-reference-head', {
          head_sha: 'b'.repeat(40),
          updated_at: '2026-10-01T10:04:00Z',
        })
      ).status,
    ).toBe(200);
    expect((await item())?.completed).toBe(false);
    expect((await item())?.evidence).toBeUndefined();
  });

  function seedPrForActivity(input: {
    id: string;
    number: number;
    branch?: string;
    state?: string;
    head?: string;
    ciStatus?: string;
    archived?: boolean;
  }) {
    const task = seedTask(database, { id: input.id });
    database.sqlite
      .prepare(
        `INSERT INTO github_task_links
         (task_id, project_id, repository_id, kind, item_number, branch, url, title, state, ci_status, updated_at, head_sha)
         VALUES (?, 'project-1', '1', 'pull_request', ?, ?, ?, 'CI work', ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        input.number,
        input.branch ?? 'staging',
        `https://github.com/xapi-labs/kanby/pull/${input.number}`,
        input.state ?? 'open',
        input.ciStatus ?? null,
        task.updatedAt,
        input.head ?? 'a'.repeat(40),
      );
    if (input.archived)
      database.sqlite
        .prepare('UPDATE tasks SET archived_at = 1 WHERE id = ?')
        .run(task.id);
    return task;
  }

  function ciStatuses() {
    return database.sqlite
      .prepare(
        'SELECT item_number AS number, ci_status AS status FROM github_task_links ORDER BY item_number',
      )
      .all();
  }

  function ciActivity() {
    return database.sqlite
      .prepare(
        "SELECT task_id AS task, kind, dedupe_key FROM task_events WHERE kind LIKE 'github.ci.%' ORDER BY task_id, dedupe_key",
      )
      .all();
  }

  it('keeps unmatched staging pushes in repository activity and records explicit card references', async () => {
    const released = seedPrForActivity({
      id: 'released-staging',
      number: 931,
      state: 'merged',
    });
    const open = seedPrForActivity({ id: 'active-staging', number: 932 });
    const targeted = seedTask(database, { id: 'c1a005e0-referenced-push' });
    const push = (delivery: string, overrides: Record<string, unknown> = {}) =>
      signedWebhook('push', delivery, {
        installation: { id: 77 },
        repository: { id: 1, full_name: 'xapi-labs/kanby' },
        sender: { login: 'release-backsync[bot]' },
        ref: 'refs/heads/staging',
        commits: [{ message: 'Sync the release branch' }],
        ...overrides,
      });
    expect((await push('staging-release-backsync')).status).toBe(200);
    expect(
      (
        await push('staging-explicit-reference', {
          commits: [{ message: 'Fix a regression\n\nKanby-Task: c1a005e0' }],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await push('tag-explicit-reference', {
          ref: 'refs/tags/v1.0.0',
          commits: [{ message: 'Tag release\n\nKanby-Task: c1a005e0' }],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await push('deleted-branch-explicit-reference', {
          deleted: true,
          commits: [{ message: 'Delete branch\n\nKanby-Task: c1a005e0' }],
        })
      ).status,
    ).toBe(200);

    expect(
      database.sqlite
        .prepare(
          "SELECT task_id AS task, kind FROM task_events WHERE kind LIKE 'github.push%'",
        )
        .all(),
    ).toEqual([{ task: targeted.id, kind: 'github.push.referenced' }]);
    expect(
      database.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM github_events WHERE kind = 'push'",
        )
        .get(),
    ).toEqual({ count: 4 });
    expect((await getTask('project-1', released.id))?.updatedAt).toBe(
      released.updatedAt,
    );
    expect((await getTask('project-1', open.id))?.updatedAt).toBe(
      open.updatedAt,
    );
  });

  it('matches workflows only to open PRs on the exact current head and source repository', async () => {
    const match = seedPrForActivity({ id: 'matching-pr', number: 55 });
    seedPrForActivity({ id: 'old-head', number: 56, head: 'b'.repeat(40) });
    seedPrForActivity({ id: 'already-merged', number: 57, state: 'merged' });
    seedPrForActivity({ id: 'already-closed', number: 58, state: 'closed' });
    seedPrForActivity({ id: 'archived', number: 59, archived: true });
    seedPrForActivity({ id: 'parallel-pr', number: 60 });
    seedPrForActivity({ id: 'other-branch', number: 61, branch: 'other' });
    const run = (delivery: string, updates: Record<string, unknown> = {}) =>
      signedWebhook(
        'workflow_run',
        delivery,
        workflowPayload('staging', 'completed', 'failure', updates),
      );
    expect(
      (await run('fork-workflow', { head_repository: { id: 17 } })).status,
    ).toBe(200);
    expect((await run('unknown-head-workflow', { head_sha: '' })).status).toBe(
      200,
    );
    expect(
      (
        await run('other-target-workflow', {
          pull_requests: [{ number: 55, base: { repo: { id: 17 } } }],
        })
      ).status,
    ).toBe(200);
    expect(ciActivity()).toEqual([]);
    expect(ciStatuses()).toEqual(
      [55, 56, 57, 58, 59, 60, 61].map((number) => ({ number, status: null })),
    );

    expect(
      (
        await run('same-repo-current-head', {
          pull_requests: [55, 56, 57, 58, 59, 61].map((number) => ({
            number,
            base: { repo: { id: 1 } },
          })),
        })
      ).status,
    ).toBe(200);
    expect(ciStatuses()).toEqual(
      [55, 56, 57, 58, 59, 60, 61].map((number) => ({
        number,
        status: number === 55 ? 'failure' : null,
      })),
    );
    expect(ciActivity()).toEqual([
      expect.objectContaining({ task: match.id, kind: 'github.ci.failure' }),
    ]);
  });

  it('updates CI state without touching the task revision and logs each failed workflow attempt once', async () => {
    const task = seedPrForActivity({
      id: 'task-ci-automation',
      number: 55,
      branch: 'ci-branch',
    });
    const run = (
      delivery: string,
      action: string,
      status: string,
      updates?: Record<string, unknown>,
    ) =>
      signedWebhook(
        'workflow_run',
        delivery,
        workflowPayload('ci-branch', action, status, updates),
      );
    for (const [action, status] of [
      ['requested', 'queued'],
      ['in_progress', 'in_progress'],
      ['completed', 'success'],
    ]) {
      expect((await run(`ci-${status}`, action, status)).status).toBe(200);
      expect(ciStatuses()).toEqual([{ number: 55, status }]);
    }
    expect(ciActivity()).toEqual([]);
    for (const [delivery, attempt] of [
      ['ci-failure', 1],
      ['ci-same-failure-new-delivery', 1],
      ['ci-retry-failure', 2],
    ] as const)
      expect(
        (
          await run(delivery, 'completed', 'failure', {
            id: 92,
            run_attempt: attempt,
          })
        ).status,
      ).toBe(200);
    expect(ciActivity()).toEqual(
      Array.from({ length: 2 }, () =>
        expect.objectContaining({
          task: task.id,
          kind: 'github.ci.failure',
        }),
      ),
    );
    expect(ciStatuses()).toEqual([{ number: 55, status: 'failure' }]);
    expect((await getTask('project-1', task.id))?.updatedAt).toBe(
      task.updatedAt,
    );
    expect(isFailingCiStatus('failure')).toBe(true);
    expect(isFailingCiStatus('success')).toBe(false);

    expect(
      (
        await signedWebhook(
          'pull_request',
          'ci-head-changed',
          pullRequestPayload({
            action: 'synchronize',
            number: 55,
            branch: 'ci-branch',
            headSha: 'b'.repeat(40),
            at: '2026-10-01T10:02:00Z',
          }),
        )
      ).status,
    ).toBe(200);
    expect(ciStatuses()).toEqual([{ number: 55, status: null }]);
    expect(
      (await run('ci-late-old-head', 'completed', 'failure', { id: 93 }))
        .status,
    ).toBe(200);
    expect(ciStatuses()).toEqual([{ number: 55, status: null }]);
    expect(ciActivity()).toHaveLength(2);
  });

  it('rechecks the PR head inside the CI write when it changes concurrently', async () => {
    const task = seedPrForActivity({
      id: 'head-changes-during-ci',
      number: 55,
    });
    const batch = database.batch.bind(database);
    const race = vi
      .spyOn(database, 'batch')
      .mockImplementationOnce(async (statements) => {
        database.sqlite
          .prepare(
            'UPDATE github_task_links SET head_sha = ? WHERE task_id = ?',
          )
          .run('b'.repeat(40), task.id);
        return batch(statements);
      });
    expect(
      (
        await signedWebhook(
          'workflow_run',
          'late-ci-race',
          workflowPayload('staging', 'completed', 'failure'),
        )
      ).status,
    ).toBe(200);
    expect(race).toHaveBeenCalledOnce();
    expect(ciStatuses()).toEqual([{ number: 55, status: null }]);
    expect(ciActivity()).toEqual([]);
  });

  it('clears and suppresses task CI state when the project warning rule is off', async () => {
    seedPrForActivity({
      id: 'task-ci-disabled',
      number: 56,
      branch: 'ci-off',
      ciStatus: 'failure',
    });
    await setProjectGitHubAutomation('project-1', 'user-1', {
      ...DEFAULT_GITHUB_AUTOMATION,
      showCiFailures: false,
    });
    expect(ciStatuses()).toEqual([{ number: 56, status: null }]);

    const response = await signedWebhook(
      'workflow_run',
      'delivery-ci-off',
      workflowPayload('ci-off', 'completed', 'failure'),
    );
    expect(response.status).toBe(200);
    expect(ciStatuses()).toEqual([{ number: 56, status: null }]);
    expect(ciActivity()).toEqual([]);
  });
});
