# Acceptance integrity

Autonomous review follow-up. The supplied findings define the target. Git work is isolated and uses the repository's existing test tooling and dependencies.

- The dragged card is the sole status change in a board reorder. Its client revision is checked before a cross-column move. Dragging another card with an older board snapshot cannot reopen an accepted card.
- Agents cannot reopen a shipped task or edit, downgrade or delete existing human or CI requirements. Project owners authorize CI workflow selection directly. A pending review freezes checklist structure including untyped legacy entries.
- A returned delivery and a previously accepted card reopened by a human require a new submission before shipping. Tasks without a submission history retain manual completion.
- Delivery snapshot collections remain arrays across supported SQLite builds. The additive migration preserves the contents of snapshots previously stored as quoted arrays without copying newer delivery inputs into them.
- The legacy acceptance handoff's owner remains the token's member. For submit, the owner is the card owner.

Failure model includes a stale browser snapshot, concurrent approval, contract weakening, lost provenance after a return, and a SQLite upgrade changing JSON subtype propagation. Regressions use the Agent and Web routes and the migration chain. Production data and external delivery providers are outside the test environment.

Compatibility clarification. Pending review freezes edits and removals of existing criteria, including untyped criteria. Adding a required untyped criterion remains supported. It cannot weaken any prior requirement.
