'use client';

import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { useState, type ReactNode } from 'react';

export type DetailSection = {
  id: string;
  label: string;
  /** Has content worth showing; otherwise it waits under 「可以添加」. */
  present: boolean;
  /** Short state for the collapsed summary, such as "2" or "Alice". */
  summary?: string;
  node: ReactNode;
};

/**
 * Everything on a card that people rarely need, collapsed by default.
 * Empty sections are hidden but stay mounted, so their own loading and
 * checks keep running; 「可以添加」 reveals one.
 */
export function CardDetails({
  sections,
  defaultOpen = false,
}: {
  sections: DetailSection[];
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [revealed, setRevealed] = useState<string[]>([]);
  const shown = (section: DetailSection) =>
    section.present || revealed.includes(section.id);
  const addable = sections.filter((section) => !shown(section));
  const summary = sections
    .filter((section) => section.present)
    .map((section) =>
      section.summary ? `${section.label} ${section.summary}` : section.label,
    )
    .join(' · ');
  return (
    <section
      className="space-y-3 border-t border-ink/10 pt-4"
      aria-label="详细信息"
    >
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-sm font-semibold"
        >
          {open ? (
            <ChevronDown className="size-4 shrink-0" />
          ) : (
            <ChevronRight className="size-4 shrink-0" />
          )}
          详细信息
          {!open && summary && (
            <span className="ml-2 truncate text-xs font-normal text-ink-faint">
              {summary}
            </span>
          )}
        </button>
      </div>
      {sections.map((section) => (
        <div key={section.id} hidden={!open || !shown(section)}>
          {section.node}
        </div>
      ))}
      {open && addable.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5 rounded-2xl border border-dashed border-ink/15 px-3.5 py-2.5"
          aria-label="可以添加"
        >
          <span className="mr-1 text-xs text-ink-faint">可以添加</span>
          {addable.map((section) => (
            <button
              key={section.id}
              type="button"
              onClick={() => setRevealed((current) => [...current, section.id])}
              className="inline-flex items-center gap-1 rounded-full border border-ink/15 bg-card px-2.5 py-1 text-xs font-medium hover:bg-ink/5"
            >
              <Plus className="size-3" /> {section.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
