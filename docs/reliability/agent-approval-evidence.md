# Explicit CLI / Agent approval — verification record

Source: `94c511215d851c5ed2cb0d8a7db8af9d9adddbda`, incorporating upstream Agent identities (`541dac8`) and project autonomy (`d8d6bfc`). Contract and recorded policy corrections: [agent-approval-spec.md](agent-approval-spec.md).

Spec approval: not obtained (autonomous run). The user explicitly confirmed the final product policy: all project modes support explicit CLI approval, including a person directing their Agent in a supervised project. This is not an independent review of the executable specification. Independent verifier: not performed. Tier 3; evidence is author-written tests, adversarial checks and execution, not independent certification.

## Final behavior

CLI 0.10.0 adds `task approve <ref> --note ... [--evidence ...]`, with `--review <id>` for a stage. Whole approval pins the submission ID and task revision; stage approval pins the stage revision. Optional version arguments preserve a previously reviewed version. Conflicts are not automatically retried against a newer version.

Explicit approval works in supervised, peer and autonomous projects. An active Agent's sponsor must be the designated reviewer or project owner. An authorized member may explicitly direct the same Agent that submitted work. Audit records the stable Agent ID, exact credential ID, member principal, note and supplied evidence. Automatic system acceptance and review-routing settings remain governed by project autonomy. A queue item alone is not an instruction to approve it.

Whole approval still requires a current pending submission and complete delivery requirements. Stage approval changes only that stage, leaving development unchanged. Direct `status=shipped` shortcuts and retired `complete` remain rejected. Human/CI checklist requirements are not automatically checked or bypassed. Existing explicit whole `accept`/`return` paths share member authorization; other archive/withdraw/reopening/stage-return/waiver rules are preserved.

## Executable mapping

| Requirement                                                    | Evidence                                                                                                                                                                           |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approval in all three modes; supervised CLI execution          | `tests/agent-approval.test.ts` mode cases and supervised stage approval; child CLI processes in `tests/cli-turns.test.ts` against actual local HTTP handlers                       |
| Reviewer authority, owner takeover and unrelated-member denial | `tests/agent-approval.test.ts`; updated `tests/agent-autonomy.test.ts` retains rejection of an unrelated member's Agent                                                            |
| Stable identity and exact credential                           | Rotated-key whole/stage approval; stable actor ID plus credential/principal audit assertions                                                                                       |
| Concurrent authorization changes                               | Revocation, expiry, scope reduction, sponsor change, Agent pause and membership removal during writes; another live credential cannot rescue the revoked request credential        |
| Version and delivery requirements                              | Wrong submission/revision, stale evidence, incomplete checklist; existing PR, child and required-stage tests in `tests/task-submissions.test.ts` and `tests/stage-reviews.test.ts` |
| Atomic effects and idempotency                                 | Rejected writes produce no acceptance event; approved request replay produces one event; existing stage transaction tests remain intact                                            |
| Parallel development                                           | Stage approval leaves the complete task row unchanged; whole approval does not require the developer's claim                                                                       |
| CLI failure contract                                           | Missing note, invalid/missing pins, ambiguous stage arguments, stale revisions and unauthenticated execution return nonzero status                                                 |
| Existing autonomous and human paths                            | `tests/agent-autonomy.test.ts`, whole submission, shared-command and stage suites; automatic system acceptance remains restricted to autonomous projects                           |

## Final verification

All **27 manifest layers** in `tools/gauntlet.sh` were completed on the final executable source. The serial `npm run gauntlet` invocation stopped at the external npm audit service (HTTP 400). The unchanged audit command succeeded on retry, and the remaining manifest layers were executed explicitly. This was not a single uninterrupted `GAUNTLET PASS` run; no failing check was suppressed.

- Normal and randomized suites: **655/655 tests, 67 files**, including seed `9082026`.
- Manual mutation gate: **203/203 killed**; stage negative controls: **5/5 killed**.
- New authorization module: **5/5 lines, 6/6 statements, 10/10 branches, 2/2 functions**, enforced at 100% by `npm run test:agent-approval` (98 cases).
- CLI/shared-command contract continuation: **12/12 tests**; unauthenticated exit status **2**; CLI package dry run passed.
- Node **22.23.0** SQLite compatibility: **105/105 tests** across approval, autonomy, submissions and stages.
- TypeScript, lint, formatting, existing coverage gates, secret scan with its negative control, Worker build and scheduled-handler check passed. Secret scan included **492 files and reachable Git history** before this evidence file was added.
- `npm audit --omit=dev --audit-level=high` passed on retry. It reported one existing **moderate** Terser advisory, `GHSA-6jpm-p5cq-9q44`; there were no high/critical findings. No dependency versions changed; the lockfile change is the CLI workspace version.

Reproduce with the lockfile and Node 22 (local main run: Node 22.22.1, npm 10.9.4, Vitest 5.0.0):

```sh
npm ci
npm run gauntlet
npx --yes --package=node@22.23.0 node node_modules/vitest/vitest.mjs run tests/agent-approval.test.ts tests/agent-autonomy.test.ts tests/task-submissions.test.ts tests/stage-reviews.test.ts
```

The continuation used the same manifest commands: dependency audit, `node tools/check-secrets.mjs`, the unauthenticated CLI exit contract, CLI/shared-command tests, package dry run, randomized suite, Worker build and `node tools/check-worker-schedule.mjs`. Supporting private logs are `/private/tmp/kanby-agent-approval-final.log`, `/private/tmp/kanby-agent-approval-node22-final.log`, `/private/tmp/kanby-approval-audit-retry.log`, `/private/tmp/kanby-approval-cli-contract-final.log`, `/private/tmp/kanby-approval-random-final.log`, `/private/tmp/kanby-approval-package.log` and `/private/tmp/kanby-approval-build.log`.

## Failures addressed and limits

Behavioral RED runs exposed the missing whole/stage approval endpoints, rotated-credential failures and the temporary supervised-mode restriction. Tests were updated for the user's explicit policy corrections, not to retain the obsolete human-only contract. Not every regression had an independent preimplementation RED run. Mutation controls validate selected faults, not every possible bug or the property suite in isolation.

Upstream merges changed several existing mutation anchors and made two old controls redundant. Anchors were updated to current trailer/reviewer/quota code. A legacy completed-card fixture now preserves its old turn to test notification suppression independently of the new cleanup trigger. Claim cleanup's mutation targets the authoritative trigger and existing completion test. Archive's control tests the upstream project-autonomy behavior. No production notification behavior or assertion/coverage threshold was weakened.

Validation ran in `/private/tmp/kanby-agent-approval-validation`, with final source copied from the branch and existing pinned dependencies linked in. The clean checkout excludes the workspace's ignored historical outputs and `.env`; those old outputs previously caused unrelated type errors. CLI tests use real subprocesses, HTTP handlers and migrated SQLite-backed D1 fixtures. They do not exercise production D1 scheduling, live WeChat/GitHub or real notification delivery.

No production card was approved or modified. This task adds no migration of its own; a deployment of the combined main must include the upstream pending migrations, including 0040 and 0041. No Worker deployment, npm publication, installed-skill update or mini-program upload was performed. CLI 0.10.0 and skill changes are repository source ready for rollout. Browser verification was not repeated because this change adds CLI/API behavior and no browser interaction.
