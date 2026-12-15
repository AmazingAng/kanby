import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  mergeLiveFields,
  mergePolledTasks,
  rebaseDraft,
  reconcileReviewedDraft,
  resolveConflict,
  shouldCloseTaskEditor,
  syncOpenCard,
} from '@/lib/task-sync';

describe('task editor synchronization', () => {
  it('keeps the local card while that card is being edited', () => {
    const current = [
      { id: 'editing', title: 'local draft backing row' },
      { id: 'other', title: 'old other' },
    ];
    const incoming = [
      { id: 'editing', title: 'remote polling copy' },
      { id: 'other', title: 'new other' },
    ];

    expect(mergePolledTasks(current, incoming, 'editing')).toEqual([
      current[0],
      incoming[1],
    ]);
    expect(mergePolledTasks(current, incoming, null)).toEqual(incoming);
  });

  it('refreshes live fields only for the same revision', () => {
    const local = {
      title: 'Shown title',
      updatedAt: 35,
      submission: { id: 'submission-1' } as { id: string } | undefined,
      reopenRequiresSubmission: undefined as boolean | undefined,
    };
    const remote = {
      title: 'Server title',
      updatedAt: 35,
      submission: undefined,
      reopenRequiresSubmission: true,
    };
    expect(mergeLiveFields(local, remote)).toMatchObject({
      title: 'Shown title',
      updatedAt: 35,
      submission: undefined,
      reopenRequiresSubmission: true,
    });
    expect(mergeLiveFields(local, { ...remote, updatedAt: 43 })).toBe(local);
    expect(mergeLiveFields(local, { ...remote, updatedAt: 34 })).toBe(local);
  });

  it('shows current PR checks in an open editor at the same task revision', () => {
    const local = {
      updatedAt: 35,
      note: 'Displayed note',
      githubLink: { ciStatus: 'queued' },
      githubLinks: [{ ciStatus: 'queued' }],
    };
    const remote = {
      ...local,
      note: 'A note outside this check update',
      githubLink: { ciStatus: 'failure' },
      githubLinks: [{ ciStatus: 'failure' }],
    };
    expect(mergeLiveFields(local, remote)).toEqual({
      ...local,
      githubLink: remote.githubLink,
      githubLinks: remote.githubLinks,
    });
  });

  const base = {
    id: 'task-1',
    title: 'Title',
    note: 'Note',
    tag: '产品',
    ownerIds: ['alice'],
    due: '',
    status: 'building',
    updatedAt: 35,
  };

  it('moves untouched fields and the revision together while keeping local edits', () => {
    const current = { ...base, title: 'My title ' };
    const remote = {
      ...base,
      note: 'Agent note',
      ownerIds: ['alice', 'bob'],
      updatedAt: 43,
    };
    expect(rebaseDraft(base, current, remote)).toEqual({
      draft: { ...remote, title: 'My title ' },
      conflicts: [],
      updated: ['note', 'ownerIds'],
    });
    expect(syncOpenCard({ base, current, remote, revision: 35 })).toEqual({
      kind: 'rebased',
      updated: ['note', 'ownerIds'],
    });
    for (const revision of [43, 44])
      expect(syncOpenCard({ base, current, remote, revision })).toEqual({
        kind: 'unchanged',
      });
  });

  it('keeps the old revision when both sides edit the same field', () => {
    const current = { ...base, note: 'My note' };
    const remote = { ...base, note: 'Agent note', updatedAt: 43 };
    expect(syncOpenCard({ base, current, remote, revision: 35 })).toEqual({
      kind: 'conflict',
      conflicts: ['note'],
    });
    expect(
      syncOpenCard({
        base,
        current: { ...base, note: 'Agent note' },
        remote,
        revision: 35,
      }),
    ).toEqual({ kind: 'rebased', updated: [] });
  });

  it('resolves only conflicts the person was shown', () => {
    const remote = {
      ...base,
      title: 'Agent title',
      note: 'Agent note',
      updatedAt: 43,
    };
    const current = { ...base, note: 'My note', due: '2026-12-01' };
    const input = { base, current, remote, shown: ['note' as const] };
    expect(resolveConflict({ ...input, keep: 'mine' })).toEqual({
      draft: { ...remote, note: 'My note', due: '2026-12-01' },
      updated: ['title'],
    });
    expect(resolveConflict({ ...input, keep: 'remote' })).toEqual({
      draft: { ...remote, due: '2026-12-01' },
      updated: ['title'],
    });
    for (const keep of ['mine', 'remote'] as const)
      expect(
        resolveConflict({
          ...input,
          current: { ...current, title: 'My later title' },
          keep,
        }),
      ).toBeNull();
  });

  it('keeps edits made during review while adopting the returned status and revision', () => {
    const submitted = {
      id: 'task-1',
      title: 'Old title',
      note: 'Old note',
      tag: '产品',
      ownerIds: ['alice'],
      due: '2026-11-30',
      status: 'building',
      updatedAt: 35,
    };
    const returned = {
      ...submitted,
      title: 'Server title',
      note: 'Saved note',
      ownerIds: ['bob'],
      status: 'shipped',
      updatedAt: 44,
    };
    expect(
      reconcileReviewedDraft(
        { ...submitted, note: 'In-flight edit', ownerIds: ['alice'] },
        submitted,
        returned,
      ),
    ).toEqual({
      ...returned,
      note: 'In-flight edit',
    });
    expect(
      reconcileReviewedDraft(
        { ...submitted, id: 'other' },
        submitted,
        returned,
      ),
    ).toMatchObject({ id: 'other', updatedAt: 35 });
    expect(reconcileReviewedDraft(null, submitted, returned)).toBeNull();
  });

  it('closes only after the exact visible draft saves successfully', () => {
    const base = {
      savedTaskId: 'task-1',
      savedFingerprint: 'revision-a',
      currentTaskId: 'task-1',
      currentFingerprint: 'revision-a',
    };

    expect(shouldCloseTaskEditor({ ...base, saveSucceeded: true })).toBe(true);
    expect(shouldCloseTaskEditor({ ...base, saveSucceeded: false })).toBe(
      false,
    );
    expect(
      shouldCloseTaskEditor({
        ...base,
        saveSucceeded: true,
        currentFingerprint: 'revision-b',
      }),
    ).toBe(false);
    expect(
      shouldCloseTaskEditor({
        ...base,
        saveSucceeded: true,
        currentTaskId: 'task-2',
      }),
    ).toBe(false);
  });

  it('preserves the edited item for generated unique task collections', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({
            id: fc.string({ minLength: 1, maxLength: 16 }),
            value: fc.integer(),
          }),
          { minLength: 1, maxLength: 30, selector: (item) => item.id },
        ),
        fc.integer(),
        (incoming, localValue) => {
          const editing = incoming[0];
          const local = { ...editing, value: localValue };
          const merged = mergePolledTasks(
            [local, ...incoming.slice(1)],
            incoming,
            editing.id,
          );
          expect(merged.find((item) => item.id === editing.id)).toEqual(local);
          expect(new Set(merged.map((item) => item.id)).size).toBe(
            merged.length,
          );
        },
      ),
      { numRuns: 200, seed: 20260908 },
    );
  });
});

it('syncs live classification and links while preserving draft text', () => {
  const a = {
    updatedAt: 42,
    note: 'draft',
    priority: null as string | null,
    workType: 'task',
    relations: [] as string[],
  };
  const b = {
    ...a,
    note: 'remote',
    priority: 'P1',
    workType: 'bug',
    relations: ['196'],
  };
  expect(mergeLiveFields(a, b)).toMatchObject({ ...b, note: 'draft' });
});
