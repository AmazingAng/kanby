import { editDraft } from '@/lib/related-drafts';
import fc from 'fast-check';
import { it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskRelationsPanel } from '@/components/task-relations';
import type { WorkFields } from '@/lib/task-relation-row';
const row = (number: number, fields: WorkFields = {}, parent?: number) => ({
  number,
  id: String(number),
  title: 'Card ' + number,
  status: 'ideas',
  ...fields,
  parent: parent ? { id: String(parent) } : undefined,
});
const parent = row(143);
const child = row(157, { relations: [{ kind: 'fixedBy', id: '196' }] }, 143);
const bug = row(196, {
  priority: 'P1',
  workType: 'bug',
  relations: [
    { id: '157', kind: 'fixes' },
    { id: '159', kind: 'related' },
  ],
});
const cards = [
  parent,
  child,
  row(
    159,
    {
      relations: [
        { kind: 'related', id: '196' },
        { kind: 'related', id: '197' },
      ],
    },
    143,
  ),
  bug,
  { ...row(197, { workType: 'bug', priority: 'P1' }), status: 'shipped' },
  row(200, { workType: 'bug' }),
];
function panel(task: typeof parent) {
  return renderToStaticMarkup(
    <TaskRelationsPanel
      task={task}
      cards={cards}
      onOpen={() => {}}
      onSave={async () => {}}
    />,
  );
}
it('counts a cross-batch bug once and excludes unrelated or shipped bugs from open quality', () => {
  const html = panel(parent);
  expect(html.match(/Card 196/g)).toHaveLength(1);
  expect(html).toContain('待修复 1');
  expect(html).toContain('P1 · 1');
  expect(html).toContain('Card 197');
  expect(html).not.toContain('Card 200');
});
it('shows both directions, the feature and actions even on a shipped subtask', () => {
  const html = panel(bug);
  for (const label of ['修复', '关联', 'Card 143', 'Card 159', '解除'])
    expect(html).toContain(label);
  const source = panel({ ...child, status: 'shipped' });
  for (const label of ['修复卡', '报告 Bug', '创建改进', '关联已有'])
    expect(source).toContain(label);
});

it('retains all originating batches even when the parent is also linked', () => {
  for (const task of [
    parent,
    row(143, { relations: [{ kind: 'related', id: '196' }] }),
  ]) {
    const html = panel(task);
    expect(html).toContain('涉及 KANBY-157、KANBY-159');
    expect(html.match(/Card 196/g)).toHaveLength(1);
  }
});

it('counts unique active bugs regardless of the order and overlap of the linked batches', () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.uniqueArray(fc.integer({ min: 1, max: 12 }), { maxLength: 7 }),
        { minLength: 1, maxLength: 6 },
      ),
      (batches) => {
        const root = row(100);
        const all = new Set(batches.flat());
        const linked = batches.map((numbers, i) =>
          row(
            200 + i,
            {
              relations: numbers.map((n) => ({
                kind: 'fixedBy',
                id: String(n),
              })),
            },
            100,
          ),
        );
        const external = [...all].map((n) => ({
          ...row(n, { workType: 'bug' }),
          status: n % 3 ? 'ideas' : 'shipped',
        }));
        const view = renderToStaticMarkup(
          <TaskRelationsPanel
            task={root}
            cards={[root, ...linked, ...external]}
            onOpen={() => {}}
            onSave={async () => {}}
          />,
        );
        if (!all.size) expect(view).not.toContain('待修复');
        else
          expect(view).toContain(
            '待修复 ' +
              external.filter((t) => t.status !== 'shipped').length +
              '<',
          );
        expect(view.match(/Card [0-9]+</g)?.length ?? 0).toBe(all.size);
      },
    ),
    { numRuns: 40, seed: 196 },
  );
});

it('does not count the external bug fixed by a child unless another child needs it', () => {
  const fixing = row(157, { relations: [{ kind: 'fixes', id: '196' }] }, 143);
  const view = (extra: (typeof parent)[]) =>
    renderToStaticMarkup(
      <TaskRelationsPanel
        task={parent}
        cards={[parent, fixing, bug, ...extra]}
        onOpen={() => {}}
        onSave={async () => {}}
      />,
    );
  expect(view([])).toContain('待修复 0');
  expect(view([])).not.toContain('P1 · 1');
  expect(view([cards[2]])).toContain('P1 · 1');
});

it('preserves edits and submission keys across modes until success or discard', () => {
  const start = {
    title: '',
    note: 'source',
    priority: null,
    idempotencyKey: 'bug-key',
  };
  const empty = editDraft({}, { mode: 'bug', update: { title: 'ignored' } });
  const a = editDraft(empty, { mode: 'bug', start });
  const edits = {
    title: 'Broken text',
    note: 'Repro',
    priority: 'P1' as const,
  };
  const b = editDraft(a, { mode: 'bug', update: edits });
  const c = editDraft(b, {
    mode: 'improvement',
    start: { ...start, title: 'Another draft', idempotencyKey: 'other-key' },
  });
  const d = editDraft(c, {
    mode: 'bug',
    start: { ...start, idempotencyKey: 'new-key' },
  });
  expect(d.bug).toEqual({ ...edits, idempotencyKey: 'bug-key' });
  const after = editDraft(d, { mode: 'bug', clear: true });
  expect(after.bug).toBeUndefined();
  expect(after.improvement).toEqual(c.improvement);
  expect(
    editDraft(after, {
      mode: 'bug',
      start: { ...start, idempotencyKey: 'next-key' },
    }).bug?.idempotencyKey,
  ).toBe('next-key');
});
