// Remembers each project's ID by slug so a board can start loading its cards
// before /api/projects answers. The server still checks membership; a stale
// hint only costs one refused request before the project list corrects it.
const key = 'kanby:project-ids';

export function rememberProjectIds(
  projects: readonly { id: string; slug: string }[],
) {
  try {
    window.localStorage.setItem(
      key,
      JSON.stringify(
        Object.fromEntries(
          projects.map((project) => [project.slug, project.id]),
        ),
      ),
    );
  } catch {
    // A hint only; ignore unavailable storage.
  }
}

export function projectIdHint(slug: string | undefined): string | null {
  if (!slug) return null;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? '{}');
    if (!value || typeof value !== 'object') return null;
    const id = (value as Record<string, unknown>)[slug];
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}
