# Independent stage acceptance — verification record

Source: `d3e0070cd7ae64f397d13e8bca7872f5917f8c7e` (includes upstream main through `fb78e7c`). Spec: [stage-reviews-spec.md](stage-reviews-spec.md). Spec approval: not obtained (autonomous run). Independent verifier: not performed; this is author-written specification, implementation, tests and adversarial verification, not independent certification.

## Delivered behavior

A card has independent, versioned stage requests with scoped criteria/PRs, reviewer, evidence and a required flag. Development status, lease and turn remain untouched by ordinary stage actions. Web and mini expose human decisions; CLI 0.9.0 supports create/list/resubmit plans. Agent task context/unread conversation and human inbox include stage reviews. Whole-card approval still checks the original requirements and now also requires current approval of every required stage.

An explicit `convertSubmissionId` can convert a pending whole submission into a stage: original token or human reviewer/owner only, one D1 transaction, old submission preserved in audit metadata, development turn restored with membership/token fallback, no checklist movement or automatic approval. The stored whole submission is marked returned to invalidate the old review, but no `submission.changes_requested` event is emitted: the activity is a stage conversion, not a failed quality review.

## Acceptance mapping

| Contract                                        | Executable evidence                                                                                                                                |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parallel development and stage decisions        | `tests/stage-reviews.test.ts`: unchanged task/claim before and after create/approve/return/resubmit; independent queue grouping                    |
| Human-only review, designated reviewer or owner | Agent-owner rejection, peer rejection, membership removal race, owner takeover after reviewer departure                                            |
| Scoped freshness                                | Unrelated PR/check changes remain current; selected PR head/check evidence/deletion changes reject approval; shuffled selection property           |
| Whole-card gate                                 | `prepareTaskReview` and atomic `statusReviewGuard` reject required stages until accepted and current; existing submission/drag tests retained      |
| Concurrency and retries                         | Mid-decision PR mutation; stale revision; duplicate concurrent creates produce one row/event/outbox; revoked membership                            |
| Explicit conversion                             | Original submitter authorization, retained criteria, restored development turn, transaction rollback on outbox failure                             |
| Notification correctness                        | Obsolete stage request suppressed after decision; latest decision delivered to original submitter; existing bounded retry/delivery tests unchanged |
| HTTP boundary                                   | JSON/body limits, cross-origin writes, unauthenticated reads, missing task/project, schema errors, project-scoped token                            |
| CLI actual execution                            | Child CLI process against real local HTTP handlers: create/replay/list/context/next, nonzero exit for rejected revision                            |
| Mini actual API                                 | Real mini login/pairing fixture, list/approve, unsupported operations/stale revisions, failed event transaction rollback                           |
| Migration                                       | Fresh migrations plus populated 0037-to-0038 migration preserves existing task/turn data and has no FK violations                                  |
| Web interaction                                 | `tools/check-stage-reviews.mjs`: 1320px and 390px create, select reviewer/checks/PR/evidence, approve, unchanged card, no overflow                 |

## Final checks

Final source passed `npm run gauntlet`: **26/26 layers**. Normal and randomized full suites each passed **598/598 tests (64 files)**. Existing mutation gate: **198/198 killed**; stage-specific negative controls: **5/5 killed**. TypeScript, lint, formatting, production dependency audit, secret scan, CLI package/exit contracts, Worker build and scheduled-handler verification passed.

Stage-specific coverage (`npm run test:stages`, 29 integration/CLI cases): **128/129 lines (99.22%)**, **131/132 statements (99.24%)**, **157/164 branches (95.73%)**, **7/7 functions (100%)**; enforced thresholds 95/90/85/100. The domain module has 100% line coverage; the uncovered HTTP line rethrows an unexpected infrastructure error. Schema/snapshot constants have no executable lines, and are exercised through the integration/property tests.

Mini API coverage: **199/199 lines, 209/209 statements, 140/140 branches, 29/29 functions**, all 100%, 67 cases. Newer SQLite compatibility on Node **22.23.0**: **86/86 cases** across stages, whole submissions and subtask allocation. Browser smoke passed at **1320px and 390px** on final source; screenshots were visually inspected during implementation and final results retained under `/private/tmp/kanby-stage-screenshots-final`.

Final private logs: `/private/tmp/kanby-stage-gauntlet-final.log`, `/private/tmp/kanby-stage-sqlite-compat-final.log`, `/private/tmp/kanby-stage-browser-final.log`. Logs are supporting evidence, not required to reproduce the checks above.

Reproduce from a clean checkout (Node 22 and dependencies from package-lock):

```sh
npm ci
npm run gauntlet
npx --yes --package=node@22.23.0 node node_modules/vitest/vitest.mjs run tests/stage-reviews.test.ts tests/task-submissions.test.ts tests/task-split-allocation.test.ts
npm run dev -- --port 4174
# In another shell, using an installed Playwright and browser:
node tools/check-stage-reviews.mjs http://localhost:4174 /tmp/kanby-stage-screenshots
```

The browser script accepts `PLAYWRIGHT_MODULE` and `CHROME_PATH` for an existing installation. All browser APIs are synthetic fixtures and never mutate production cards. API/SQL tests use SQLite-backed D1 transactions; they do not mock the stage implementation.

Validation used `/private/tmp/kanby-stage-validation`, a detached worktree with the exact changed source copied from the branch and pinned node_modules linked from the workspace. It excludes the workspace's ignored historical `outputs` and `.env`. Those old outputs caused unrelated TypeScript errors in the original workspace; clean-checkout TypeScript is the release gate. CLI HTTP tests required local socket permission; an initial sandboxed attempt failed with EPERM and was rerun with that permission. No project dependencies were added; only the CLI workspace version changed.

RED evidence: first behavior failed against a deliberate unimplemented stub; concurrent duplicate-create and departed-reviewer tests exposed bugs and failed before fixes. Later hostile-input/property tests also cover behavior implemented earlier; not every new test had an individual preimplementation RED run. Five persisted negative controls verify that tests detect plausible authorization/freshness/whole-completion failures. No assertions or coverage thresholds were weakened.

## Deployment and limits

- Production has NOT been migrated or deployed for this feature. Apply `0038_stage_reviews.sql` before serving this code, then deploy the Worker. Its new table is additive; do not remove stage storage on rollback after real requests exist.
- No production task (including KANBY-143) was converted, edited, approved or notified.
- CLI 0.9.0 is repository source/package metadata, not an npm publication. Repo skill is updated; installed skills and clients should be updated with the server rollout.
- Mini code is updated and API/client regressions pass; no WeChat upload/release or physical-device verification was performed in this task.
- Browser verification uses fixture APIs. Real GitHub webhooks, real D1 concurrency, and live notification delivery were not exercised. Unit/integration tests use the real SQL and route implementations against SQLite; external delivery is mocked.
- Stage scope/reviewer are fixed after creation; resubmit refreshes selected inputs and evidence. Changed scope should not silently rewrite an existing request. Removal of a selected requirement/PR blocks resubmission until that input is restored; cancellation/reassignment UI is not part of this change.
- Accepted stages do not automatically complete or rewrite parent criteria. Generic legacy checklist items retain their existing permissions. Stage requests do not automatically operate deployment systems; a required stage gates whole-card completion, not an external GitHub/Dokploy release job.
