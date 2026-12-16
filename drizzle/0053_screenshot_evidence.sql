-- A human check can require a screenshot: checking it needs evidence that
-- references at least one image attached to the card.
ALTER TABLE task_acceptance_items ADD COLUMN requires_screenshot INTEGER NOT NULL DEFAULT 0
  CHECK (requires_screenshot IN (0, 1));
