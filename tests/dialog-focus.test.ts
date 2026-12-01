import { describe, expect, it } from 'vitest';

import { dialogEscapeAction } from '@/lib/dialog-focus';

describe('task editor Escape', () => {
  const base = {
    defaultPrevented: false,
    popoverOpen: false,
    inTextField: false,
  };

  it('leaves a field that handled Escape (checklist edit) alone', () => {
    expect(dialogEscapeAction({ ...base, defaultPrevented: true })).toBe(
      'ignore',
    );
    expect(dialogEscapeAction({ ...base, popoverOpen: true })).toBe('ignore');
  });

  it('only leaves a text field, and closes from anywhere else', () => {
    expect(dialogEscapeAction({ ...base, inTextField: true })).toBe(
      'leave-field',
    );
    expect(dialogEscapeAction(base)).toBe('close');
  });
});
