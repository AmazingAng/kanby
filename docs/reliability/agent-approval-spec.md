# CLI / Agent approval

User decision: allow CLI approval; agents are first-class Kanby actors. This explicitly supersedes the earlier human-only approval rule, not task assignment, version, evidence or checklist rules. Spec approval: not obtained (autonomous run). Tier 3 permissions/concurrency/API. Work on feat/agent-approval from current main, verify in a clean temporary worktree without historical ignored outputs. No new dependencies or database migration. Update CLI, shared reviewer authorization, v1 route, stage route, skill and tests; automatically commit, fetch/merge main and push after checks per AGENTS.md.

## Contract

- `kanby task approve <ref> --note ... [--evidence ...]` approves the displayed whole submission using its explicit task revision and submission ID. `--review <stage-id>` selects a stage and sends its explicit revision. Optional `--revision` / `--submission` allow scripts to pin what they reviewed. No auto retry after version conflicts. Stage plans also accept `action: approve`.
- Agent needs an active, unexpired project token with task:write. Its owner must be the designated reviewer or a current project owner. Read-only/foreign/revoked tokens and unauthorized member tokens fail. Same-member self approval is allowed by this explicit product decision; no hidden human confirmation step.
- The approving actor remains source=agent, actor_id=token ID, with member principal recorded in audit metadata. Never impersonate the owner's human session.
- Whole approval requires a pending submission, valid matching submission/task revision, current delivery, complete checklist, required PRs, children and required stages. Stage approval only accepts its scope and never moves the whole card. Existing manual human/CI verification of checklist items remains unchanged.
- Concurrent token revocation/expiry, principal membership removal or reviewer changes are rechecked in the write batch. Approval needs no development claim. No blanket status=shipped bypass; legacy complete remains removed. Agent archive/reopen/waive/request_changes permissions do not change.
- Approval notes are required on the CLI and Agent approval API. Whole evidence uses existing approval details schema; stage decisions use the stage note. State, event and relevant existing notification records remain atomic. Whole retries retain existing idempotency; stale stage retries return conflict without duplicate decisions.
- Existing human web and mini approval stays compatible. No production card acceptance, deployment, key rotation or notification test is part of development.

## Evidence plan

Real token-authenticated route tests for full/stage approval, principal/audit, scope failures, incomplete/stale delivery and races. CLI process against actual local HTTP handlers. Full gauntlet, new authorization coverage gate, negative controls, randomized suite, Node 22.23 SQLite compatibility, package and Worker build. Earlier tests asserting blanket Agent rejection will be explicitly replaced with authorization/bypass assertions to reflect the user's changed rule.

## Integration update: first-class Agent identities

Remote main advanced to 541dac8 while this task was in progress. Its Agent ID is now independent of a credential ID. Approval resolves the active Agent's sponsor and checks the **exact credential used by the request**, its scope/expiry/revocation, Agent active state and project membership in the write batch. Audit actor_id is the stable Agent ID; metadata also records credentialId. Rotated-key whole/stage approval, credential-revocation with another live credential, sponsor changes and Agent pause are regression cases. This task adds no migration of its own; deploying the combined main requires upstream migration 0040.

The existing notification mutation gate exposed redundant suppression in its test: current completions clear turns, so removing the status filter was not detected. Add a legacy retained-turn completion case to keep that gate meaningful without changing notification behavior or weakening the original assertions.
