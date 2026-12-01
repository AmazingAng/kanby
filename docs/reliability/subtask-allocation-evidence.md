# Subtask allocation evidence

Tested implementation: `96fa3adbececfa9800bc4338115a0ea8c5c9702c`. This report is the only subsequent change.

Spec: [subtask-allocation-spec.md](subtask-allocation-spec.md).
Spec approval: not obtained (autonomous run). Independent verification: not performed. This is executable regression evidence plus a self-review, not independent assurance.

## Results

`npm run gauntlet` passed **24/24 layers** on Node **22.22.1**, SQLite **3.51.2**. The normal and randomized suites each passed **513/513 tests**. Mutation tests killed **190/190** deliberate faults, including six allocation/claim/reviewer mutations. Types, lint, format, dependency audit, secret scan with negative control, CLI packaging and production Worker build passed. After staging the new files, the secret scan also passed for **452 files** and reachable history.

`npm run test:split` passed **38/38** tests with enforced helper coverage thresholds. Coverage for `lib/task-split*.ts`: **47/48 lines (97.91%)**, **53/55 statements (96.36%)**, **41/43 branches (95.34%)**, **13/13 functions (100%)**. This is helper coverage, not a claim of complete changed-line coverage in the large existing database or UI modules. The unexecuted helper path is deletion of the parent between its initial lookup and source snapshot lookup.

On Node **22.23.0**, SQLite **3.51.3**, the following passed **76/76** tests:

```sh
node node_modules/vitest/vitest.mjs run tests/task-split-allocation.test.ts tests/task-subtasks.test.ts tests/task-submissions.test.ts
```

The CI SQLite job now includes the split allocation and legacy subtask suites.

## Contract coverage

| Behavior                                                                                        | Executable evidence                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Move checks once, preserve verifier/workflow and provenance, reset previous results             | `tests/task-split-allocation.test.ts`, including human and CI cases; `tests/task-split-schema.test.ts` randomized ownership property |
| Share PRs across children with independent roles, preserve parent links                         | Allocation route test uses real SQLite PR rows                                                                                       |
| Copy evidence, configure reviewer, default submit and explicit owner override                   | Allocation and agent route tests                                                                                                     |
| Reject foreign/duplicate source selections and invalid reviewers                                | Allocation negative cases and strict schema tests                                                                                    |
| Pending-review permissions and stale parent submissions, including historical submissions       | Human/agent route tests with actual project membership and submissions                                                               |
| Revision conflict, source change without revision bump, lost reviewer membership and claim race | Injection immediately before the real D1 batch in allocation tests                                                                   |
| Failure rollback and one winning concurrent split                                               | Injected audit failure and concurrent route calls                                                                                    |
| Parent completion waits for children; recheck at write time                                     | Direct update and child-reopen race tests through common review guards                                                               |
| Historical shipped parent remains editable                                                      | Regression reproduced before fixing the transition-only guard                                                                        |
| CLI versioned plan payload; old title arguments                                                 | Real CLI process and loopback HTTP tests in `tests/cli.test.ts`                                                                      |
| Web allocation/preview/submission                                                               | Local Chromium smoke below at 1320px and 390px                                                                                       |

## Browser reproduction

Start the local application with `npm run dev -- --port 4174`. With an available Playwright installation and Chromium, run:

```sh
node tools/check-subtask-planner.mjs http://localhost:4174 /tmp/kanby-split-browser
```

For an existing `playwright-core` installation, set `PLAYWRIGHT_MODULE` to its `index.mjs`; optionally set `CHROME_PATH` to the installed Chrome executable. No new application dependency was installed. The smoke test uses the real rendered application with isolated API fixtures. It verifies checklist assignment, retained parent scope, reviewer choice, PR role, evidence, the posted plan, and no planner horizontal overflow at both widths. The backend is separately exercised through real routes and SQLite. Both screenshots were visually inspected.

## Findings and limits

Initial behavioral RED run: six failing cases exposed missing structured allocation and acceptance protection. A separate CLI RED run showed plan files were unsupported. The full run exposed three historical migration fixtures that stopped before the new reviewer migration; those now apply it before exercising current runtime code, preserving their original assertions. Lint found a deprecated Zod URL helper and a missing numeric sort comparator; both were corrected. The first browser pass found an ambiguous reviewer accessible label; the control now has an explicit per-child label. Self-review found the child gate also blocked edits to already shipped legacy parents; its regression failed before the guard was limited to entering shipped.

Existing positional splitting is retained. Selected PRs remain on the parent. Moving a pending acceptance contract requires its human reviewer or project owner. Splitting resets moved checklist verification and invalidates the parent's pending submission; it does not approve children or automatically finish/reopen the parent.

The worktree did not contain production `.env` files. No production card, GitHub PR or notification was mutated by the tests. Production D1 migration and deployment, real GitHub webhook delivery and WeChat clients were not exercised. Deploy migration **0035_subtask_reviewer.sql** before the new Worker; it adds one nullable column and leaves existing data unchanged. CLI **0.8.0** and the updated skill describe the structured plan, which requires the upgraded server. No npm publication is part of this change.
