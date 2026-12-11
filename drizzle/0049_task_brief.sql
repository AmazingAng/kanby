-- A card's brief: one rewritable "current state" paragraph shown above its
-- description. Like the turn, writing it does not bump updated_at, so it
-- never conflicts with someone editing the card.
ALTER TABLE tasks ADD COLUMN brief TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN brief_updated_at INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN brief_updated_by TEXT;
