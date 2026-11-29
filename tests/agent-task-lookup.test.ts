import { expect, it, vi } from 'vitest';
import { GET } from '@/app/api/v1/tasks/route';
import { createMigratedDatabase } from './support/d1';
import {
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
} from './support/fixtures';

it('hydrates one resolved Agent card without reading unrelated tasks or their relationships', async () => {
  const db = createMigratedDatabase();
  configureEnvironment(db);
  try {
    seedProject(db);
    const token = seedAgentToken(
      db,
      '212a52eb-f680-4372-b9a8-7a0f4e81a4be',
      'e'.repeat(48),
      'Agent',
    );
    const t = seedTask(db);
    db.sqlite.prepare('UPDATE tasks SET task_number=51 WHERE id=?').run(t.id);
    const prepare = db.sqlite.prepare.bind(db.sqlite);
    const reads: Array<{ query: string; rows: number }> = [];
    const spy = vi.spyOn(db.sqlite, 'prepare').mockImplementation((query) => {
      const statement = prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const all = statement.all.bind(statement);
        const get = statement.get.bind(statement);
        vi.spyOn(statement, 'all').mockImplementation((...values) => {
          const rows = all(...values);
          reads.push({ query, rows: rows.length });
          return rows;
        });
        vi.spyOn(statement, 'get').mockImplementation((...values) => {
          const row = get(...values);
          reads.push({ query, rows: row ? 1 : 0 });
          return row;
        });
      }
      return statement;
    });

    async function read(ref: string) {
      reads.length = 0;
      const response = await GET(
        new Request(`${origin}/api/v1/tasks?id=${ref}&markRead=0`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: { id: t.id, ref: 'KANBY-51' },
      });
      return reads.reduce((sum, entry) => sum + entry.rows, 0);
    }

    const baseline = await read('KANBY-51');
    for (let index = 0; index < 150; index++) {
      const id = seedTask(db, { id: `unrelated-${index}` }).id;
      db.sqlite
        .prepare('INSERT INTO task_assignees VALUES (?,?,?,?,?)')
        .run('project-1', id, 'user-1', 0, 1);
      db.sqlite
        .prepare(
          'INSERT INTO task_acceptance_items (id, project_id, task_id, body, completed, position, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(
          `check-${index}`,
          'project-1',
          id,
          'Other card criterion',
          0,
          0,
          'user-1',
          1,
          1,
        );
    }
    expect(await read('KANBY-51')).toBe(baseline);
    expect(await read(t.id.slice(0, 8))).toBe(baseline);
    expect(
      reads.filter(
        (entry) =>
          entry.query.includes('FROM tasks t') &&
          entry.query.includes('t.id = ?'),
      ),
    ).toHaveLength(1);
    spy.mockRestore();
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});
