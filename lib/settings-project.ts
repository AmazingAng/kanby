export function resolveSettingsProject<T extends { id: string }>(
  projects: T[],
  search: string,
): T | null {
  const requestedId = new URLSearchParams(search).get('project');
  return (
    projects.find((project) => project.id === requestedId) ??
    projects[0] ??
    null
  );
}

export function settingsProjectPath(
  currentHref: string,
  projectId: string,
): string {
  const url = new URL(currentHref);
  url.searchParams.set('project', projectId);
  return `${url.pathname}${url.search}${url.hash}`;
}

export const SETTINGS_TABS = [
  ['project', '项目'],
  ['members', '成员'],
  ['agents', 'Agent'],
  ['github', 'GitHub'],
  ['notifications', '通知'],
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number][0];

/** Section anchors from before the tabs, so old links still land. */
const legacyAnchors: Record<string, SettingsTab> = {
  'project-info': 'project',
  'team-members': 'members',
  'agent-access': 'agents',
  'github-integration': 'github',
  meow: 'notifications',
  weixin: 'notifications',
  'review-reminders': 'notifications',
};

export function settingsTabFromHash(hash: string): SettingsTab {
  const id = hash.replace(/^#/, '');
  return (
    SETTINGS_TABS.find(([tab]) => tab === id)?.[0] ??
    legacyAnchors[id] ??
    'project'
  );
}
