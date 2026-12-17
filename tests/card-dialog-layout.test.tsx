import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CardDetails } from '@/components/card-details';
import { handoffTarget, HandoffEditor } from '@/components/handoff-editor';
import { WorkClassifier } from '@/components/task-relations';
import type { ClientTurn } from '@/components/turn-panel';
import { foldActivity } from '@/lib/activity-fold';

const progress = (id: string, name: string, conclusion = 'done') => ({
  id,
  source: 'agent',
  actor: { name },
  metadata: { progress: { conclusion } },
});
const event = (id: string, source = 'user') => ({
  id,
  source,
  actor: { name: 'Alice' },
  metadata: null,
});

describe('folding agent progress in the discussion', () => {
  it('folds a run of reports by one agent and keeps everything else', () => {
    const rows = foldActivity([
      progress('p3', 'claude', 'newest'),
      progress('p2', 'claude'),
      progress('p1', 'claude'),
      event('c1'),
      progress('p0', 'claude'),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(['progress', 'event', 'event']);
    const [first] = rows;
    expect(first.kind === 'progress' && first.latest.id).toBe('p3');
    expect(first.kind === 'progress' && first.items.map((i) => i.id)).toEqual([
      'p3',
      'p2',
      'p1',
    ]);
    // A lone report stays a normal event.
    expect(rows[2].kind === 'event' && rows[2].activity.id).toBe('p0');
  });

  it('does not merge different agents, members or plain agent events', () => {
    const rows = foldActivity([
      progress('a', 'claude'),
      progress('b', 'codex'),
      { ...progress('c', 'Alice'), source: 'user' },
      event('d', 'agent'),
    ]);
    expect(rows.every((row) => row.kind === 'event')).toBe(true);
    expect(rows).toHaveLength(4);
  });
});

describe('card details', () => {
  const sections = [
    { id: 'a', label: '交给谁', present: true, summary: 'Alice', node: 'A' },
    { id: 'b', label: '文件', present: false, node: 'B' },
  ];
  it('starts collapsed with a summary of the sections that have content', () => {
    const html = renderToStaticMarkup(<CardDetails sections={sections} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('交给谁 Alice');
    expect(html).not.toContain('文件');
    // Every section stays mounted, hidden while collapsed.
    expect(html.match(/hidden=""/g)).toHaveLength(2);
  });
  it('shows present sections when open and keeps empty ones hidden', () => {
    const html = renderToStaticMarkup(
      <CardDetails sections={sections} defaultOpen />,
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('可以添加');
    expect(html.match(/hidden=""/g)).toHaveLength(1);
  });
});

const user = { id: 'u2', login: 'bob', name: 'Bob', avatarUrl: null };
const turn = (patch: Partial<ClientTurn>): ClientTurn => ({
  kind: 'member',
  user,
  tokenId: null,
  agentName: null,
  label: 'Bob',
  reason: 'developing',
  reasonLabel: '开发中',
  note: null,
  since: Date.now(),
  ...patch,
});

describe('who has the next step', () => {
  it('names a member, a specific agent or any agent of a member', () => {
    expect(handoffTarget(undefined)).toBe('none');
    expect(handoffTarget(turn({}))).toBe('member:u2');
    expect(handoffTarget(turn({ kind: 'agent', tokenId: 't1' }))).toBe(
      'token:t1',
    );
    expect(handoffTarget(turn({ kind: 'agent' }))).toBe('agent:u2');
  });

  it('offers members and keeps the current agent selectable', () => {
    const html = renderToStaticMarkup(
      <HandoffEditor
        projectId="p"
        taskId="t"
        turn={turn({
          kind: 'agent',
          tokenId: 't1',
          label: 'Bob 的 codex',
          agentName: 'codex',
        })}
        agent={{
          id: 'owner-agent',
          name: 'claude',
          label: 'Alice 的 claude',
          sponsorUserId: 'u1',
          status: 'active',
          available: true,
        }}
        members={[
          { id: 'u1', name: 'Alice' },
          { id: 'u2', name: 'Bob' },
          { id: 'u3', name: 'Carol', pending: true },
        ]}
        shipped={false}
        onChanged={() => {}}
      />,
    );
    expect(html).toContain('交给谁');
    expect(html).toContain('>Alice<');
    expect(html).not.toContain('>Carol<');
    expect(html).toContain('value="token:t1"');
    expect(html).toContain('value="token:owner-agent"');
    // Nothing is marked paused before the agent list has loaded.
    expect(html).not.toContain('已暂停');
    expect(html).toContain('正在加载 Agent…');
    expect(html).toContain('取消负责 agent');
  });

  it('shows the responsible agent when the turn is with a member', () => {
    const html = renderToStaticMarkup(
      <HandoffEditor
        projectId="p"
        taskId="t"
        turn={turn({ reason: 'awaiting_review', reasonLabel: '待复核' })}
        agent={undefined}
        members={[{ id: 'u2', name: 'Bob' }]}
        shipped
        onChanged={() => {}}
      />,
    );
    expect(html).toContain('负责 agent：无（agent 认领后自动负责）');
    expect(html).toContain('value="member:u2" selected=""');
    expect(html).not.toContain('取消负责 agent');
  });
});

it('puts type and priority in the property row', () => {
  const html = renderToStaticMarkup(
    <WorkClassifier
      task={{ workType: 'bug', priority: 'P1' }}
      onSave={async () => {}}
    />,
  );
  expect(html).toContain('aria-label="当前任务优先级"');
  expect(html).toContain('aria-label="当前任务类型"');
});
