import { isArchiveReason, type ArchiveReason } from '@/lib/task-archive';

export type ArchiveLink = { reason?: ArchiveReason };

export function archiveLinkFromParams(
  params: URLSearchParams,
): ArchiveLink | null {
  if (params.get('archive') !== '1') return null;
  const reason = params.get('reason');
  return isArchiveReason(reason) ? { reason } : {};
}

/** Local board destination used by the GitHub sign-in link. */
export function taskLoginReturnTo(
  projectSlug: string | undefined,
  reference: string | null,
  archive?: ArchiveLink | null,
) {
  const board = projectSlug ? `/${encodeURIComponent(projectSlug)}/board` : '/';
  if (!reference) return board;
  const params = new URLSearchParams({ task: reference });
  if (archive) {
    params.set('archive', '1');
    if (archive.reason) params.set('reason', archive.reason);
  }
  return `${board}?${params}`;
}
