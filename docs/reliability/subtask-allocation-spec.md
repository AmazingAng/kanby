# Subtask allocation

Spec approval: not obtained (autonomous run, user requested implementation).
Tier 3: scope transfer, public API and concurrent acceptance.
Isolation: feat/subtask-allocation in /private/tmp/kanby-subtask-allocation; no new dependencies.

## Contract

- Preserve title-only splitting. A structured plan creates 1–20 children with title, note, acceptance item IDs, PR URLs/roles, optional evidence, and a project-member reviewer.
- Selected checklist items move once (same ID, body, verifier, workflow, creator), preserving history in split events. Reset completion and verification on the new scope. Unselected items remain on parent. Duplicate, foreign or missing selections reject the whole operation.
- PRs are copied from the parent's existing links to any selected children; parent keeps its links. Required/reference roles may differ per child. No network calls or arbitrary new PR URLs in the transaction.
- Evidence copied into children is supporting context, not an accepted submission. No existing submission or approval is copied.
- Reviewer defaults to the parent's pending reviewer, planned reviewer, then owner. Validate current membership. Default submit uses this configured reviewer; explicit submit --to remains supported.
- For pending submissions, only designated reviewer or project owner may move acceptance requirements. Agents may split before submission without weakening requirements. Shipped parents cannot be split. All active children must be shipped before the parent can be approved, including direct status writes/reorder.
- A successful split invalidates any pending parent submission, including legacy submissions. Keep its reviewer/turn and history; require resubmission.
- All writes and audit events commit in one D1 batch. CAS checks parent revision and source contents; concurrent mutation cannot create partial children or lose checklist items. Agent claim and human membership/acceptor checks are repeated in the write guard.
- Web offers an editable assignment preview with retained-parent checklist summary and reset/resubmit warning. Parent shows child status, reviewer and acceptance progress. Avoid overwriting unsaved edits or acknowledging unseen versions.
- CLI accepts a JSON plan file with parent revision; old positional titles keep working. Skill documents scope allocation and independent acceptance.

## Failure model and checks

- Lost criteria/partial creation: transaction rollback injection, concurrent identical revisions, foreign and duplicate source IDs.
- Permission bypass: agent moving a pending human contract, foreign reviewer, active claim race, child-incomplete approval through direct and submit paths.
- Stale approval: split invalidates legacy and new submissions; children reset results; reviewer default tested.
- UI/CLI mismatch: rendered assignment controls and CLI HTTP payload tests; production build plus local rendered UI inspection.
- Regression: full gauntlet, targeted SQLite migration tests, typed API validation and bounded input; mutation checks for allocation guards.

Files: lib/task-split*.ts, existing task APIs/domain/types, components/task-split-planner.tsx and kanban-app.tsx, CLI and packaged skill, drizzle/0035_subtask_reviewer.sql plus schema/journal, tests, this spec/evidence. No production card edits or deployment in this update.

## Compatibility clarification

The child completion gate applies to entering shipped. Already accepted historical parents remain editable even if legacy children are incomplete. No parent is automatically reopened. A regression test reproduced this case before correcting the guard.
