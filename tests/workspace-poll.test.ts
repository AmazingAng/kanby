import { afterEach, expect, it, vi } from 'vitest';
import { pollResponse } from '@/lib/poll-response';
import { workspacePoll } from '@/lib/workspace-poll';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('backs off on unchanged data, detects changes and refreshes on foreground', async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', new EventTarget());
  let tasks = ['a'];
  const statuses: number[] = [];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const res = await pollResponse(
      new Request('https://kanby.test/api/tasks', init),
      { tasks },
    );
    statuses.push(res.status);
    if (res.status === 304) expect(await res.text()).toBe('');
    return res;
  });
  vi.stubGlobal('fetch', fetcher);
  const apply = vi.fn();
  const stop = workspacePoll('/api/tasks', apply, () => {}, {
    minMs: 3000,
    maxMs: 15000,
    conditional: true,
  });
  // The digest completes on the native crypto thread, independently of fake time.
  async function calls(n: number) {
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(n), {
      interval: 1,
    });
  }
  try {
    await calls(1);
    await vi.advanceTimersByTimeAsync(3000);
    await calls(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    tasks = ['b'];
    await vi.advanceTimersByTimeAsync(3000);
    await calls(3);
    expect(apply).toHaveBeenLastCalledWith({ tasks: ['b'] });
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(30000);
    expect(fetcher).toHaveBeenCalledTimes(3);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await calls(4);
    expect(statuses).toEqual([200, 304, 200, 304]);
  } finally {
    stop();
  }
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetcher).toHaveBeenCalledTimes(4);
});
