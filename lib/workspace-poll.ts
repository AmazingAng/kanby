// Each feed keeps its own timer so a slow settings request cannot block turns.
export function workspacePoll<T>(
  url: string,
  apply: (value: T) => void,
  onError: () => void,
  options: { minMs: number; maxMs: number; conditional?: boolean },
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let busy = false;
  let delay = options.minMs;
  let tag: string | null = null;
  let previous: T;
  async function refresh() {
    if (busy || document.hidden || controller.signal.aborted) return;
    clearTimeout(timer);
    busy = true;
    try {
      const headers = new Headers();
      if (options.conditional) headers.set('X-Kanby-Poll', '1');
      if (tag) headers.set('If-None-Match', tag);
      const response = await fetch(url, {
        cache: 'no-store',
        headers,
        signal: controller.signal,
      });
      if (response.status === 304 && tag) {
        delay = Math.min(options.maxMs, delay * 2);
      } else {
        if (!response.ok) throw new Error('workspace');
        previous = (await response.json()) as T;
        tag = response.headers.get('ETag');
        delay = options.minMs;
      }
      // Also reconcile cached data after a drag or autosave skipped the last poll.
      if (!controller.signal.aborted) apply(previous);
    } catch {
      if (!controller.signal.aborted) onError();
      delay = Math.min(options.maxMs, delay * 2);
    } finally {
      busy = false;
      if (!controller.signal.aborted) timer = setTimeout(refresh, delay);
    }
  }
  void refresh();
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  return () => {
    controller.abort();
    clearTimeout(timer);
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', refresh);
  };
}
