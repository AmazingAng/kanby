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
