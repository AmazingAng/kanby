# Independent stage acceptance

Spec approval: not obtained (autonomous run); user authorized implementation of parallel stage acceptance. Tier 3: permissions, concurrency, public API. Isolation: feat/stage-reviews branch, clean main baseline. No new dependencies. Add migration 0038, lib/stage-review*.ts, authenticated web/agent endpoints, web/mini review surfaces, CLI and skill documentation, tests/stage-reviews.test.ts, evidence report. Run existing gauntlet, targeted coverage and mutation controls. Commit and fetch/merge/push main per AGENTS.md.

## Behaviors

1. A task can have several independent stage requests. Each has title, scope/environment/version description, reviewer, selected existing checklist IDs and PR URLs, evidence, monotonically increasing revision and history.
2. Creating/submitting/deciding a stage never changes task status, claim, development turn or editor revision. Human reviewer inbox includes stage requests alongside development turns. Stage approval never marks task shipped or silently checks parent checklist items.
3. Snapshot binds only selected PR heads, selected check contracts and agent/CI verification evidence. Other PRs/checks do not invalidate it. Missing selected input, changed head or changed selected contract/evidence invalidates approval. Human check completion is verified at approval. Closed unmerged/unknown-head required selected PRs cannot be approved.
4. Human designated reviewer or project owner can approve/request changes. Agent cannot approve, even if its owner is reviewer. Original submitting actor can resubmit stale/returned request; owner/reviewer can resubmit too. Decisions and resubmissions require request revision; decision rechecks scoped snapshot atomically.
5. Required stage requests block whole-task completion unless accepted and current. Read-time stale status does not reopen previously shipped cards. No implicit stage cancellation or requirement downgrade. All existing whole-task acceptance gates remain.
6. Explicit conversion of pending whole submission into a stage requires original submitting token or human reviewer/owner plus exact submission ID. Atomically preserve old submission in events, mark it returned with conversion reason, return turn to submitting agent (fallback owner if unavailable), create stage. No checklist moves/deletion or inherited approval. All whole-task criteria remain. No implicit conversion of live production cards.
7. State/event/notification outbox commit together. Retries cannot silently duplicate requests (caller-supplied UUID + exact actor/plan replay). Stale request/revision, revoked membership, cross-project inputs, claim conflicts, and races produce no partial writes. Limit scoped arrays and body size. Notifications resolve current stage revision/recipient, not task turn.
8. Web exposes create/list/approve/request-changes/resubmit and conversion; CLI exposes stage plan submission/list/resubmit with actionable errors; mini supports reading/deciding stage requests. Existing clients and whole submit unchanged.

## Failure model

Wrong reviewer/agent acceptance -> actor and atomic membership tests. Changed scope accepted -> scoped snapshot mutation/CAS tests. Lost concurrent edits -> no writes to task for ordinary stages, request CAS tests. Whole completion bypass -> direct/drag guards tests. Duplicate/partial conversion -> D1 batch rollback/replay tests. Misrouted notification -> outbox revision and recipient tests. Migration compatibility -> fresh and incremental SQLite migrations. UI -> production build and browser fixture smoke. Production migration/deploy is separate from code delivery unless requested.

## Implementation clarifications

- Stage approval records its own decision and does not automatically check parent checklist items; selected checks must already be verified through their existing human/agent/CI rules.
- Accepted stages whose selected inputs change return to the review inbox as stale; the original acceptance remains in the audit history. No completed task is reopened automatically.
- Validation runs in /private/tmp/kanby-stage-validation, a detached worktree synced from the branch, using installed pinned dependencies via a node_modules symlink. It intentionally excludes .env and historical ignored outputs; the original workspace's TypeScript run includes old outputs and fails there.
