// Leaf module: lib/db.ts reads the brief without importing lib/turns.ts.

/** Longest brief: a few sentences on where the card stands. */
export const MAX_TASK_BRIEF_LENGTH = 1000;
/** Structured progress: what comes next, and who is needed. */
export const MAX_PROGRESS_NEXT_LENGTH = 500;
export const MAX_PROGRESS_NEEDS_LENGTH = 300;

export type TaskBrief = {
  text: string;
  updatedAt: number;
  /** Who last wrote it, such as "Alice" or "Alice 的 codex". */
  updatedBy: string;
};

/** Brief of card `t`, for `mapTaskBrief`. */
export const briefColumns = 't.brief, t.brief_updated_at, t.brief_updated_by';

export type BriefRow = {
  brief?: string | null;
  brief_updated_at?: number | null;
  brief_updated_by?: string | null;
};

export function mapTaskBrief(row: BriefRow): TaskBrief | undefined {
  return row.brief
    ? {
        text: row.brief,
        updatedAt: Number(row.brief_updated_at ?? 0),
        updatedBy: row.brief_updated_by ?? '',
      }
    : undefined;
}
