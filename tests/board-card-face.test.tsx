import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { WorkBadges } from '@/components/task-relations';
import {
  needsMeCount,
  turnIsException,
  TurnQueue,
  type ClientTurn,
  type TurnQueueEntry,
} from '@/components/turn-panel';
import { groupTurnQueue, turnStateLabel } from '@/miniprogram/utils/turn-queue';

const user = { id: 'alice', login: 'alice', name: 'Alice', avatarUrl: null };
const turn = (overrides: Partial<ClientTurn> = {}): ClientTurn => ({
  kind: 'member',
  user,
  tokenId: null,
  agentName: null,
  label: 'Alice',
  reason: 'developing',
  reasonLabel: '开发中',
  note: null,
  since: 1,
  ...overrides,
});
const entry = (
  taskId: string,
  overrides: Partial<TurnQueueEntry> = {},
): TurnQueueEntry => ({
  type: 'turn',
  taskId,
  ref: taskId,
  title: `Card ${taskId}`,
  status: 'building',
  since: 1,
  turn: turn(),
  mention: null,
  ...overrides,
});

describe('board card face', () => {
  it('shows a turn only when it needs attention', () => {
    expect(turnIsException(turn(), false)).toBe(false);
    for (const reason of [
      'awaiting_acceptance',
      'awaiting_decision',
      'blocked',
      'awaiting_review',
    ] as const)
      expect(turnIsException(turn({ reason }), false)).toBe(true);
    // An agent that has not picked up its card is worth a chip …
    const agentTurn = turn({ kind: 'agent', tokenId: 'token-1' });
    expect(turnIsException(agentTurn, false)).toBe(true);
    // … until it claims the card.
    expect(turnIsException(agentTurn, true)).toBe(false);
  });

  it('badges only urgent priorities and bugs', () => {
    const face = (task: Parameters<typeof WorkBadges>[0]['task']) =>
      renderToStaticMarkup(<WorkBadges task={task} exceptionsOnly />);
    expect(face({ priority: 'P2', workType: 'feature' })).toBe('');
    expect(face({ priority: 'P1', workType: 'bug' })).toContain('P1');
    expect(face({ priority: 'P1', workType: 'bug' })).toContain('Bug');
    // The dialog and relation lists still show everything.
    expect(
      renderToStaticMarkup(
        <WorkBadges task={{ priority: 'P3', workType: 'feature' }} />,
      ),
    ).toContain('P3');
  });
});

describe('needs-me queue', () => {
  it('says what a developing turn means right now', () => {
    expect(turnStateLabel(entry('a'))).toBe('开发中');
    expect(turnStateLabel(entry('a', { status: 'ideas' }))).toBe('待开始');
    expect(
      turnStateLabel(entry('a', { claimedBy: 'Alice 的 claude-code' })),
    ).toBe('Alice 的 claude-code 在做');
    // Other reasons keep their own label even while an agent works.
    expect(
      turnStateLabel(
        entry('a', {
          claimedBy: 'Alice 的 claude-code',
          turn: turn({ reason: 'awaiting_acceptance', reasonLabel: '待验收' }),
        }),
      ),
    ).toBe('待验收');
  });

  it('lists a claimed card with agent work and leaves it out of the count', () => {
    const items = [
      entry('mine'),
      entry('claimed', { claimedBy: 'Alice 的 claude-code' }),
      entry('review', {
        turn: turn({ reason: 'awaiting_acceptance', reasonLabel: '待验收' }),
        claimedBy: 'Alice 的 claude-code',
      }),
    ];
    const groups = groupTurnQueue(items);
    expect(
      groups.map((group) => [group.id, group.items.map((item) => item.taskId)]),
    ).toEqual([
      ['acceptance', ['review']],
      ['personal', ['mine']],
      ['agent', ['claimed']],
    ]);
    expect(needsMeCount(items)).toBe(2);
    const html = renderToStaticMarkup(
      <TurnQueue items={items} currentUserId="alice" onOpen={() => {}} />,
    );
    expect(html).toContain('Alice 的 claude-code 在做');
    expect(html).not.toContain('轮到你 · Alice 的 claude-code');
    expect(html).toContain('轮到你 · 开发中');
  });

  it('lists a claimed card someone mentioned you on as that mention', () => {
    const groups = groupTurnQueue([
      entry('claimed', { claimedBy: 'Alice 的 claude-code' }),
      entry('claimed', {
        type: 'mention',
        turn: null,
        since: 2,
        mention: { id: 'm1', targetKind: 'member', by: 'Bob', body: 'hi' },
      }),
    ]);
    expect(groups.map((group) => group.id)).toEqual(['mentions']);
    expect(groups[0].items[0].type).toBe('mention');
  });
});
