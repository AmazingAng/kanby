// Browser smoke against a local server. All API calls are isolated fixtures.
// PLAYWRIGHT_MODULE may point to an already installed playwright-core index.mjs.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || 'playwright'
);
const base = new URL(process.argv[2] || 'http://localhost:4174');
if (!['localhost', '127.0.0.1'].includes(base.hostname))
  throw new Error('Use a local test server');
const directory = process.argv[3] || '/tmp/kanby-stage-browser';
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : {}),
});
try {
  for (const width of [1320, 390]) {
    const owner = {
      id: 'owner',
      login: 'owner',
      name: '项目负责人',
      avatarUrl: null,
    };
    const reviewer = {
      id: 'reviewer',
      login: 'reviewer',
      name: '洛冰河',
      avatarUrl: null,
    };
    let reviews = [];
    const revision = 1790000000000;
    let task = {
      id: 'test-parent',
      number: 901,
      title: '子账户功能总卡',
      note: 'C / D 分批验收',
      status: 'building',
      tag: '代码',
      owner,
      owners: [owner],
      position: 0,
      updatedAt: revision,
      deliveryEvidence: ['C tests passed'],
      githubLinks: [
        {
          repository: 'acme/service',
          kind: 'pull_request',
          number: 42,
          url: 'https://github.com/acme/service/pull/42',
          title: 'Release C',
          state: 'merged',
          ciStatus: 'success',
          deliveryRole: 'required',
        },
      ],
      acceptanceCriteria: [
        {
          id: 'check-c',
          body: 'Review C',
          verifier: 'human',
          completed: true,
          position: 0,
          createdAt: revision,
          updatedAt: revision,
        },
        {
          id: 'check-d',
          body: 'Review D',
          verifier: 'ci',
          workflow: '42',
          completed: false,
          position: 1,
          createdAt: revision,
          updatedAt: revision,
        },
        {
          id: 'integration',
          body: 'Integration check',
          verifier: 'human',
          completed: false,
          position: 2,
          createdAt: revision,
          updatedAt: revision,
        },
      ],
      submission: {
        id: 'pending-review',
        acceptorId: 'owner',
        state: 'pending',
        historical: false,
        evidence: ['C tests passed'],
        submittedAt: revision,
      },
    };
    const project = {
      id: 'split-project',
      name: '拆分测试',
      slug: 'split-test',
      role: 'owner',
      memberCount: 2,
      taskCount: 1,
      shippedCount: 0,
      updatedAt: revision,
    };
    let children = [];
    const writes = [];
    const errors = [];
    const context = await browser.newContext({
      viewport: { width, height: 1000 },
      serviceWorkers: 'block',
    });
    await context.route('**/api/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      let result;
      if (request.method() === 'GET') {
        result = {
          '/api/auth/session': { configured: true, user: owner },
          '/api/projects': { projects: [project] },
          '/api/members': {
            members: [
              { ...owner, role: 'owner' },
              { ...reviewer, role: 'member' },
            ],
          },
          '/api/turns': { items: [] },
          '/api/github': { connection: null },
          '/api/task-reviews': reviews,
          '/api/task-events': { events: [], nextCursor: null },
          '/api/tasks': { tasks: [task, ...children] },
        }[path];
      } else if (path === '/api/task-reviews' && request.method() === 'POST') {
        const body = request.postDataJSON();
        writes.push(body);
        if (body.action === 'create') {
          result = {
            ...body,
            revision: 1,
            state: 'pending',
            status: 'pending',
            submittedAt: Date.now(),
            submitterKind: 'human',
            submitterId: owner.id,
            submitterUserId: owner.id,
          };
          reviews = [result];
        } else {
          result = {
            ...reviews[0],
            state: 'accepted',
            status: 'accepted',
            revision: 2,
            note: body.note,
          };
          reviews = [result];
        }
      } else if (path === '/api/tasks/split' && request.method() === 'POST') {
        const body = request.postDataJSON();
        writes.push(body);
        assert.equal(body.parentUpdatedAt, task.updatedAt);
        children = body.children.map((child, index) => ({
          ...task,
          id: `child-${index}`,
          number: 902 + index,
          title: child.title,
          note: child.note,
          reviewerId: child.reviewerId,
          submission: undefined,
          status: 'ideas',
          updatedAt: task.updatedAt + 1,
          parent: { id: task.id, title: task.title, archived: false },
          acceptanceCriteria: task.acceptanceCriteria
            .filter((c) => child.acceptanceIds.includes(c.id))
            .map((c) => ({ ...c, completed: false })),
          githubLinks: [],
        }));
        task = {
          ...task,
          updatedAt: task.updatedAt + 1,
          submission: { ...task.submission, state: 'stale' },
          acceptanceCriteria: task.acceptanceCriteria.filter(
            (c) =>
              !body.children.some((child) =>
                child.acceptanceIds.includes(c.id),
              ),
          ),
        };
        result = {
          parent: task,
          parentUpdatedAt: task.updatedAt,
          tasks: children,
        };
      } else if (request.method() !== 'GET') {
        errors.push(`${request.method()} ${path}`);
      }
      if (result)
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(result),
        });
      else await route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base.origin}/split-test/board?task=KANBY-901`);
    const editor = page.locator('form[aria-labelledby="task-editor-title"]');
    const panel = editor.getByRole('region', { name: '阶段验收', exact: true });
    await panel
      .getByRole('button', { name: '发起阶段验收', exact: true })
      .click();
    await panel
      .getByLabel('阶段名称', { exact: true })
      .fill('批次 C · dev 验收');
    await panel
      .getByLabel('范围、环境和版本', { exact: true })
      .fill('dev SHA abc; C API checks only');
    await panel
      .getByLabel('阶段验收人', { exact: true })
      .selectOption('reviewer');
    await panel.getByLabel('Review C', { exact: true }).check();
    await panel
      .getByLabel('https://github.com/acme/service/pull/42', { exact: true })
      .check();
    await panel
      .getByLabel('交付证据（每行一条）', { exact: true })
      .fill('dev C tests passed');
    await panel
      .getByRole('button', { name: '提交阶段验收', exact: true })
      .click();
    await panel
      .getByRole('button', { name: '通过本阶段', exact: true })
      .waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].acceptanceIds, ['check-c']);
    assert.deepEqual(writes[0].pullRequests, [
      'https://github.com/acme/service/pull/42',
    ]);
    assert.equal(writes[0].reviewerId, 'reviewer');
    assert.equal(task.status, 'building');
    assert.equal(task.updatedAt, revision);
    assert.equal(
      await panel
        .getByRole('button', { name: '通过本阶段', exact: true })
        .isDisabled(),
      true,
    );
    await panel
      .getByLabel('批次 C · dev 验收 验收记录', { exact: true })
      .fill('C dev verified');
    await panel.scrollIntoViewIfNeeded();
    assert.equal(
      await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 1),
      false,
    );
    await page.screenshot({ path: `${directory}/stage-${width}.png` });
    await panel
      .getByRole('button', { name: '通过本阶段', exact: true })
      .click();
    await panel.getByText('已通过', { exact: true }).waitFor();
    assert.equal(writes.length, 2);
    assert.equal(writes[1].revision, 1);
    assert.equal(writes[1].action, 'approve');
    assert.deepEqual(errors, []);
    await context.close();
    console.log(
      `PASS stage review ${width}px: scoped create, reviewer, checklist, PR, evidence, approve, unchanged task and no overflow`,
    );
  }
} finally {
  await browser.close();
}
