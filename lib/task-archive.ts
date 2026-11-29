export const archiveReasons = ['accepted', 'cancelled', 'duplicate'] as const;

export type ArchiveReason = (typeof archiveReasons)[number];
export type StoredArchiveReason = ArchiveReason | 'unknown';

export const archiveReasonLabels: Record<StoredArchiveReason, string> = {
  accepted: '已验收',
  cancelled: '已取消',
  duplicate: '重复任务',
  unknown: '历史原因未知',
};

export function isArchiveReason(value: unknown): value is ArchiveReason {
  return archiveReasons.some((reason) => reason === value);
}

export class TaskArchiveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TaskArchiveError';
  }
}
