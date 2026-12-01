import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  TurnChip,
  TurnQueue,
  waitingLabel,
  type ClientTurn,
  type TurnQueueEntry,
} from '@/components/turn-panel';

const now = Date.now();
const turn: ClientTurn = {
  kind: 'agent',
  user: { id: 'user-2', login: 'bob', name: 'Bob', avatarUrl: null },
  tokenId: null,
  agentName: 'claude',
  label: 'Bob 的 claude',
  reason: 'awaiting_review',
  reasonLabel: '待复核',
  note: '复核迁移',
  since: now - 3 * 24 * 3_600_000,
};

describe('turn panel', () => {
  it('labels waiting time in minutes, hours and days', () => {
    expect(waitingLabel(now - 5 * 60_000, now)).toBe('5 分钟');
    expect(waitingLabel(now - 5 * 3_600_000, now)).toBe('5 小时');
    expect(waitingLabel(now - 3 * 24 * 3_600_000, now)).toBe('3 天');
  });

  it('shows whose turn a card is', () => {
    const html = renderToStaticMarkup(<TurnChip turn={turn} />);
    expect(html).toContain('轮到 Bob 的 claude · 待复核');
    expect(html).toContain('3 天');
  });

  it('renders priority sections, deduplicates mentions, and folds agent cards', () => {
    const task = (
      taskId: string,
      reason: ClientTurn['reason'],
      kind: ClientTurn['kind'],
      since: number,
    ): TurnQueueEntry => ({
      type: 'turn',
      taskId,
      ref: taskId,
      title: taskId,
      status: 'building',
      since,
      turn: { ...turn, kind, reason },
      mention: null,
    });
    const review = task(
      'Newest-review',
      'awaiting_review',
      'member',
      now - 1_000,
    );
    const mention: TurnQueueEntry = {
      ...review,
      type: 'mention',
      turn: null,
      mention: {
        id: 'mention-1',
        targetKind: 'member',
        by: 'Alice',
        body: '看看预览',
      },
    };
    const html = renderToStaticMarkup(
      <TurnQueue
        currentUserId="user-2"
        onOpen={() => undefined}
        items={[
          review,
          mention,
          task('Agent-turn', 'developing', 'agent', now - 90_000),
          task(
            'Older-acceptance',
            'awaiting_acceptance',
            'member',
            now - 15_000,
          ),
          task('Decide', 'awaiting_decision', 'member', now - 3_000),
        ]}
      />,
    );
    expect(html.indexOf('等我决策或解阻')).toBeLessThan(
      html.indexOf('等我验收'),
    );
    expect(html.indexOf('Older-acceptance')).toBeLessThan(
      html.indexOf('Newest-review'),
    );
    expect(html.split('Newest-review')).toHaveLength(3); // one card, ref and title
    expect(html).toContain('1 条提及');
    expect(html).not.toContain('@ 我的');
    expect(html).toContain('轮到我的 Agent');
    expect(html).not.toMatch(/<details[^>]*\sopen(?:[\s=>])/);
  });

  it('renders my turns and mentions, and an empty state', () => {
    const html = renderToStaticMarkup(
      <TurnQueue
        currentUserId="user-1"
        onOpen={() => undefined}
        items={[
          {
            type: 'turn',
            taskId: 't1',
            ref: 'KANBY-3',
            title: '验收登录',
            status: 'building',
            since: now - 60_000,
            turn: {
              ...turn,
              kind: 'member',
              user: { ...turn.user, id: 'user-1' },
              label: 'Alice',
              reason: 'awaiting_acceptance',
              reasonLabel: '待验收',
            },
            mention: null,
          },
          {
            type: 'mention',
            taskId: 't2',
            ref: 'KANBY-4',
            title: '导出格式',
            status: 'building',
            since: now - 120_000,
            turn: null,
            mention: {
              id: 'm1',
              targetKind: 'member',
              by: 'Bob 的 claude',
              body: '@alice 选 A 还是 B？',
            },
          },
        ]}
      />,
    );
    expect(html).toContain('轮到你 · 待验收');
    expect(html).toContain('Bob 的 claude @ 了你');
    expect(html).toContain('选 A 还是 B');
    expect(
      renderToStaticMarkup(
        <TurnQueue items={[]} currentUserId={null} onOpen={() => undefined} />,
      ),
    ).toContain('现在没有在等你的卡');
  });
});
