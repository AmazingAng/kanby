import { beforeEach, afterEach, it, expect } from 'vitest';
import { GET, POST, PATCH } from '@/app/api/v1/tasks/route';
import { POST as web } from '@/app/api/task-relations/route';
import { POST as createWeb } from '@/app/api/tasks/route';
import { getTaskById, listTasks } from '@/lib/db';
import { createSessionToken, SESSION_COOKIE } from '@/lib/auth';
import {
  TestD1Database,
  applyMigrations,
  applyMigrationFile,
} from './support/d1';
import {
  agentRequest,
  seedProject,
  seedAgentToken,
  seedTask,
  configureEnvironment,
  origin,
  sessionSecret,
} from './support/fixtures';

const project = 'project-1';
let db: TestD1Database;
let token: string;
beforeEach(() => {
  db = new TestD1Database();
  applyMigrations(db, 50);
  configureEnvironment(db);
  seedProject(db);
  token = seedAgentToken(
    db,
    '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
    'e'.repeat(48),
    'Codex',
  );
  for (const n of [143, 157, 159, 172, 196]) {
    seedTask(db, { id: 'task-' + n, title: '[P1] Card ' + n });
    db.sqlite
      .prepare(
        'UPDATE tasks SET task_number=?,parent_task_id=?,status=?,note=? WHERE id=?',
      )
      .run(
        n,
        [157, 159, 172].includes(n) ? 'task-143' : null,
        n === 157 ? 'shipped' : 'building',
        'summary ' + n,
        'task-' + n,
      );
  }
  applyMigrationFile(db, '0051_task_relations.sql');
});
afterEach(() => db.close());
const read = (n: number) => getTaskById(project, 'task-' + n);
const patch = (body: object, id = 'KANBY-196') =>
  PATCH(agentRequest(token, { id, ...body }, crypto.randomUUID()));
const fixes = { kind: 'fixes', target: 'KANBY-157' };
const link = (
  target: string,
  kind = 'related',
  remove = false,
  id = 'KANBY-196',
) => patch({ action: 'relate', relation: { target, kind }, remove }, id);
const classify = {
  action: 'classify',
  expected: { workType: 'task', priority: null },
  workType: 'bug',
  priority: 'P1',
};
const create = (target: string, key: string = crypto.randomUUID()) =>
  POST(
    agentRequest(
      token,
      {
        title: 'CLI guidance',
        status: 'ideas',
        workType: 'bug',
        priority: 'P1',
        relation: { ...fixes, target },
      },
      key,
    ),
  );
const detail = async (n: number) =>
  (
    (await (
      await GET(
        new Request(origin + '/api/v1/tasks?id=KANBY-' + n + '&markRead=0', {
          headers: { Authorization: 'Bearer ' + token },
        }),
      )
    ).json()) as { data: { relatedContext: { ref: string }[] } }
  ).data;
async function member(body: object, route = web, from = origin) {
  const cookie = await createSessionToken(
    { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    sessionSecret,
  );
  return route(
    new Request(origin + '/api/task-relations', {
      method: 'POST',
      headers: {
        Cookie: SESSION_COOKIE + '=' + cookie,
        Origin: from,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ projectId: project, taskId: 'task-196', ...body }),
    }),
  );
}
it('migrates titles literally and rejects concurrent stale classification without changing delivery', async () => {
  const before = await read(196);
  expect(before).toMatchObject({
    workType: 'task',
    priority: null,
    relations: [],
  });
  const results = await Promise.all([patch(classify), patch(classify)]);
  expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  expect(await read(196)).toMatchObject({
    workType: 'bug',
    priority: 'P1',
    updatedAt: before!.updatedAt,
  });
  expect(
    (
      await patch({
        ...classify,
        expected: { workType: 'bug', priority: 'P1' },
        priority: null,
      })
    ).status,
  ).toBe(200);
  expect((await read(196))?.priority).toBeNull();
});
it('creates exactly one independent fix of a shipped child with replay and no new wait', async () => {
  const original = await read(157);
  const key = crypto.randomUUID();
  const response = await create('KANBY-157', key);
  expect(response.status).toBe(201);
  const { data } = (await response.json()) as {
    data: { id: string; parent?: unknown };
  };
  expect(data).toMatchObject({
    workType: 'bug',
    priority: 'P1',
    relations: [{ kind: 'fixes', id: 'task-157' }],
  });
  expect(data.parent).toBeUndefined();
  expect(
    (
      (await (await create('KANBY-157', key)).json()) as {
        data: { id: string };
      }
    ).data.id,
  ).toBe(data.id);
  expect(await listTasks(project)).toHaveLength(6);
  expect(await read(157)).toEqual({
    ...original,
    relations: [expect.objectContaining({ kind: 'fixedBy', id: data.id })],
  });
  expect((await read(143))?.blockedBy).toEqual([]);
});
it('rejects cross-project, missing, archived and self targets without an orphan', async () => {
  db.exec(
    "INSERT INTO projects(id,name,slug,owner_id,created_at,updated_at) VALUES ('other','Other','other','user-1',1,1); UPDATE tasks SET project_id='other' WHERE task_number=172; UPDATE tasks SET archived_at=1 WHERE task_number=159",
  );
  for (const target of ['task-172', 'KANBY-159', 'KANBY-999']) {
    expect((await create(target)).status).toBe(404);
    expect((await link(target)).status).toBe(404);
  }
  expect((await link('KANBY-196')).status).toBe(400);
  expect(db.sqlite.prepare('SELECT count(*) n FROM tasks').get()).toEqual({
    n: 5,
  });
});
it('deduplicates symmetric relations, fences inverse fixes and removes from either side', async () => {
  expect((await link('KANBY-157', 'fixes')).status).toBe(200);
  const inverse = await link('KANBY-196', 'fixes', false, 'KANBY-157');
  expect(inverse.status).toBe(409);
  expect(await inverse.json()).toMatchObject({
    error: { code: 'relation_direction' },
  });
  // Removing a fix from the fixed card names the fixing card; nothing changes.
  const fromTarget = await link('KANBY-196', 'fixes', true, 'KANBY-157');
  expect(fromTarget.status).toBe(400);
  expect(await fromTarget.json()).toMatchObject({
    error: {
      code: 'relation_direction',
      message: expect.stringContaining('只能在 KANBY-196 上解除'),
    },
  });
  expect((await read(157))?.relations).toHaveLength(1);
  expect((await link('KANBY-157')).status).toBe(409);
  const pair = await Promise.all([
    link('KANBY-159'),
    link('KANBY-196', 'related', false, 'KANBY-159'),
  ]);
  expect(pair.map((r) => r.status)).toEqual([200, 200]);
  expect((await read(159))?.relations).toHaveLength(1);
  expect((await link('KANBY-196', 'related', true, 'KANBY-159')).status).toBe(
    200,
  );
  expect((await read(196))?.relations).toMatchObject([
    { kind: 'fixes', id: 'task-157' },
  ]);
  expect((await link('KANBY-157', 'fixes', true)).status).toBe(200);
  expect((await read(157))?.relations).toEqual([]);
  expect(
    db.sqlite
      .prepare(
        "SELECT count(*) n FROM task_events WHERE kind LIKE 'relation.%'",
      )
      .get(),
  ).toEqual({ n: 4 });
});
it('limits context to direct cards and feature parents and hides archived cards', async () => {
  await link('KANBY-157', 'fixes');
  await link('KANBY-159');
  await link('KANBY-172', 'related', false, 'KANBY-159');
  const d = await detail(196);
  expect(d.relatedContext).toHaveLength(3);
  expect(d.relatedContext).toContainEqual(
    expect.objectContaining({
      ref: 'KANBY-143',
      summary: 'summary 143',
      kind: 'feature',
    }),
  );
  expect(d.relatedContext).toContainEqual(
    expect.objectContaining({
      ref: 'KANBY-157',
      kind: 'fixes',
      status: 'shipped',
    }),
  );
  db.exec('UPDATE tasks SET archived_at=1 WHERE task_number=157');
  expect((await read(196))?.relations).toHaveLength(1);
  expect(
    (await detail(196)).relatedContext.map((t: { ref: string }) => t.ref),
  ).not.toContain('KANBY-157');
  db.exec('UPDATE tasks SET archived_at=NULL WHERE task_number=157');
  expect((await read(196))?.relations).toHaveLength(2);
  db.exec('DELETE FROM tasks WHERE task_number=157');
  expect(
    db.sqlite
      .prepare(
        "SELECT count(*) n FROM task_relations WHERE target_id='task-157'",
      )
      .get(),
  ).toEqual({ n: 0 });
});
it('guards human changes and creates a linked improvement through the web', async () => {
  expect((await member(classify, web, 'https://foreign.test')).status).toBe(
    403,
  );
  expect((await member(classify)).status).toBe(200);
  expect((await member({ action: 'relate', relation: fixes })).status).toBe(
    200,
  );
  expect((await member({ ...classify, projectId: 'other' })).status).toBe(403);
  const result = await member(
    {
      title: 'A follow-up',
      status: 'ideas',
      note: 'scope',
      workType: 'improvement',
      relation: { kind: 'related', target: 'task-157' },
    },
    createWeb,
  );
  expect(result.status).toBe(201);
  expect(((await result.json()) as { task: unknown }).task).toMatchObject({
    workType: 'improvement',
    note: 'scope',
    relations: [{ kind: 'related', id: 'task-157' }],
  });
});
it('rejects invalid classification, malformed links and read-only credentials', async () => {
  for (const input of [
    { ...classify, priority: 'P7' },
    { ...classify, workType: 'other' },
    { action: 'relate', relation: { ...fixes, kind: 'blocks' } },
    { action: 'relate', relation: fixes, remove: 'true' },
  ])
    expect((await patch(input)).status).toBe(400);
  expect(
    (
      await POST(
        agentRequest(
          token,
          { title: 'bad', status: 'ideas', priority: 'P7' },
          crypto.randomUUID(),
        ),
      )
    ).status,
  ).toBe(400);
  db.exec("UPDATE agent_tokens SET scopes='task:read'");
  expect((await link('KANBY-157')).status).toBe(401);
});
it('rolls back a failed relation write with its new task', async () => {
  db.exec(
    "CREATE TRIGGER refuse BEFORE INSERT ON task_relations BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;",
  );
  await expect(create('KANBY-157')).rejects.toThrow(/simulated write failure/);
  expect(db.sqlite.prepare('SELECT count(*) n FROM tasks').get()).toEqual({
    n: 5,
  });
});

it('shows the parent, bounded PR history, current head and delivery roles without recursive context', async () => {
  db.exec(`INSERT INTO github_repositories (id, installation_id, name, full_name, html_url, default_branch, private, active, updated_at)
 VALUES ('repo','install','repo','team/repo','https://github.com/team/repo','main',0,1,1);`);
  for (let i = 0; i < 4; i++)
    db.sqlite
      .prepare(
        "INSERT INTO github_task_links(task_id,project_id,repository_id,kind,item_number,url,title,state,ci_status,updated_at,delivery_role,head_sha) VALUES('task-157','project-1','repo','pull_request',?,?,'fix','merged','success',?,'required','ab12cd')",
      )
      .run(i, 'https://github.com/team/repo/pull/' + i, i);
  await link('KANBY-157', 'fixes');
  for (const original of [
    await read(157),
    (await listTasks(project)).find((c) => c.number === 157),
  ]) {
    expect(original?.githubLinks?.[0]).toMatchObject({ headSha: 'ab12cd' });
  }
  const source = (await detail(196)).relatedContext.find(
    (c) => c.ref === 'KANBY-157',
  );
  expect(source).toMatchObject({
    pullRequests: [3, 2, 1].map((i) => ({
      url: 'https://github.com/team/repo/pull/' + i,
      state: 'merged',
      head: 'ab12cd',
      role: 'required',
    })),
  });
  expect((await detail(157)).relatedContext).toContainEqual(
    expect.objectContaining({ ref: 'KANBY-143' }),
  );
});

it('rejects invalid web requests before writing', async () => {
  const cookie = await createSessionToken(
    { id: 'user-1', login: 'alice', name: 'Alice', avatarUrl: null },
    sessionSecret,
  );
  const send = (body: string, type = 'application/json') =>
    web(
      new Request(origin + '/api/task-relations', {
        method: 'POST',
        headers: {
          Cookie: SESSION_COOKIE + '=' + cookie,
          Origin: origin,
          'Content-Type': type,
        },
        body,
      }),
    );
  expect((await send('x', 'text/plain')).status).toBe(415);
  expect((await send('{')).status).toBe(400);
  expect((await send('x'.repeat(4100))).status).toBe(413);
  expect((await send('{}')).status).toBe(400);
  expect(
    (
      await member({
        action: 'relate',
        relation: { kind: 'fixedBy', target: 'task-157' },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await member({
        action: 'relate',
        relation: { kind: 'fixes', target: 'task-196' },
      })
    ).status,
  ).toBe(400);
  expect((await detail(196)).relatedContext).toEqual([]);
});
it('rechecks the destination at creation when it is archived mid-request', async () => {
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    if (statements[0].query.includes('INSERT INTO tasks'))
      db.exec('UPDATE tasks SET archived_at=1 WHERE task_number=157');
    return batch(statements);
  };
  expect((await create('KANBY-157')).status).toBe(409);
  expect(db.sqlite.prepare('SELECT count(*) n FROM tasks').get()).toEqual({
    n: 5,
  });
});
it('rechecks a competing claim before a relation can be saved', async () => {
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    if (statements[0].query.includes('INSERT INTO task_relations'))
      db.exec(
        "INSERT INTO task_agent_claims(task_id,project_id,token_id,agent_name,lease_expires_at,created_at,updated_at) VALUES ('task-196','project-1','other','Other',4102444800000,1,1)",
      );
    return batch(statements);
  };
  expect((await link('KANBY-157')).status).toBe(409);
  expect((await read(196))?.relations).toEqual([]);
  expect((await patch(classify)).status).toBe(409);
});
it('retains valid defaults when creating a fix with no explicit type', async () => {
  const created = await member(
    { title: 'Fix', status: 'ideas', relation: fixes },
    createWeb,
  );
  expect(await created.json()).toMatchObject({
    task: {
      workType: 'bug',
      priority: null,
      relations: [{ kind: 'fixes', id: 'task-157' }],
    },
  });
  expect(
    (
      await member(
        {
          title: 'Fix',
          status: 'ideas',
          relation: { kind: 'related', target: 'unknown' },
        },
        createWeb,
      )
    ).status,
  ).toBe(404);
});
