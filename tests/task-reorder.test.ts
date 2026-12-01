import { describe, expect, it } from 'vitest';

import { ReorderQueue } from '@/lib/task-reorder';

describe('board reorder queue', () => {
  it('sends moves in order and follows only its own revisions', async () => {
    const queue = new ReorderQueue();
    const sent: number[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = queue.enqueue([{ id: 'a', updatedAt: 1 }], async (items) => {
      sent.push(items[0].updatedAt);
      await gate;
      return { id: 'a', updatedAt: 5 };
    });
    const second = queue.enqueue([{ id: 'a', updatedAt: 1 }], async (items) => {
      sent.push(items[0].updatedAt);
      return { id: 'a', updatedAt: 9 };
    });
    await Promise.resolve();
    expect(sent).toEqual([1]);
    expect(queue.pending).toBe(2);
    release();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(sent).toEqual([1, 5]);
    expect(queue.pending).toBe(0);

    expect(queue.latestRevision({ id: 'a', updatedAt: 1 })).toBe(9);
    expect(queue.latestRevision({ id: 'a', updatedAt: 5 })).toBe(9);
    // Any other revision did not come from this client's moves.
    expect(queue.latestRevision({ id: 'a', updatedAt: 4 })).toBe(4);
    expect(queue.latestRevision({ id: 'b', updatedAt: 1 })).toBe(1);
  });

  it('drops moves built on a failed move, then accepts new ones', async () => {
    const queue = new ReorderQueue();
    const items = [{ id: 'a', updatedAt: 1 }];
    let sends = 0;
    const failed = queue.enqueue(items, async () => {
      throw new Error('conflict');
    });
    const dependent = queue.enqueue(items, async () => {
      sends += 1;
      return null;
    });
    await expect(failed).rejects.toThrow('conflict');
    expect(await dependent).toBe(false);
    expect(sends).toBe(0);
    expect(queue.pending).toBe(0);
    expect(
      await queue.enqueue(items, async () => {
        sends += 1;
        return null;
      }),
    ).toBe(true);
    expect(sends).toBe(1);
    expect(queue.latestRevision(items[0])).toBe(1);
  });

  it('undoes a failed move without reverting cards saved since', async () => {
    const queue = new ReorderQueue();
    const card = (id: string, status: string, updatedAt: number) => ({
      id,
      status,
      position: 0,
      updatedAt,
      title: `${id}@${updatedAt}`,
    });
    await queue.enqueue([card('moved', 'building', 1)], async () => ({
      id: 'moved',
      updatedAt: 5,
    }));
    const snapshot = [card('moved', 'building', 1), card('edited', 'ideas', 2)];
    const current = [
      card('moved', 'shipped', 5),
      card('edited', 'building', 7),
      card('created', 'ideas', 8),
    ];
    expect(queue.restoreOrder(current, snapshot)).toEqual([
      { ...current[0], status: 'building' },
      current[1],
      current[2],
    ]);
  });
});
