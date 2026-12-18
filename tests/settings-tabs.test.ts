import { expect, it } from 'vitest';

import { settingsTabFromHash } from '@/lib/settings-project';

it('opens the tab a link names, including the old section anchors', () => {
  expect(settingsTabFromHash('')).toBe('project');
  expect(settingsTabFromHash('#notifications')).toBe('notifications');
  expect(settingsTabFromHash('#github')).toBe('github');
  expect(settingsTabFromHash('#github-integration')).toBe('github');
  expect(settingsTabFromHash('#agent-access')).toBe('agents');
  expect(settingsTabFromHash('#team-members')).toBe('members');
  expect(settingsTabFromHash('#meow')).toBe('notifications');
  expect(settingsTabFromHash('#nope')).toBe('project');
});
