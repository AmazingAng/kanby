import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectIdHint, rememberProjectIds } from '@/lib/project-hint';

function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    },
  });
  return store;
}

describe('project ID hints', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('maps each remembered slug to its project ID', () => {
    stubStorage();
    rememberProjectIds([
      { id: 'p1', slug: 'kanby' },
      { id: 'p2', slug: 'xapi' },
    ]);
    expect(projectIdHint('kanby')).toBe('p1');
    expect(projectIdHint('xapi')).toBe('p2');
    expect(projectIdHint('other')).toBeNull();
    expect(projectIdHint(undefined)).toBeNull();
  });

  it('replaces the previous list so a removed project gives no hint', () => {
    stubStorage();
    rememberProjectIds([{ id: 'p1', slug: 'kanby' }]);
    rememberProjectIds([{ id: 'p2', slug: 'xapi' }]);
    expect(projectIdHint('kanby')).toBeNull();
  });

  it('ignores corrupt or unavailable storage', () => {
    stubStorage({ 'kanby:project-ids': '{"kanby": 7' });
    expect(projectIdHint('kanby')).toBeNull();
    stubStorage({ 'kanby:project-ids': '{"kanby": 7}' });
    expect(projectIdHint('kanby')).toBeNull();
    vi.stubGlobal('window', {});
    expect(projectIdHint('kanby')).toBeNull();
    expect(() =>
      rememberProjectIds([{ id: 'p1', slug: 'kanby' }]),
    ).not.toThrow();
  });
});
