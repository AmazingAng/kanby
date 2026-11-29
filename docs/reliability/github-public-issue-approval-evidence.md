# Public GitHub Issue approval verification

The user approved the P0 plan. The [technical specification](github-public-issue-approval-spec.md) was developed autonomously. Checks ran in the initial clean checkout with the existing dependency tree.

| Behavior                                                                                 | Evidence                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Agent requests to public repositories are refused, and existing pending jobs are covered | Two tests first failed on the previous implementation. They now verify rejection before queueing and prevention of external writes for both cached and live visibility changes.      |
| Owner consent is scoped to a repository ID and visible Issue content                     | API integration tests exercise unauthenticated and non-owner requests, cross-origin writes, changed previews, mismatched repository identities, and approved dispatch.               |
| GitHub metadata failures pause creation                                                  | Transport doubles simulate an unavailable repository, missing visibility, and a different repository identity. Existing concurrent dispatch and uncertain reconciliation tests pass. |
| Data remains usable after migration                                                      | A standalone SQLite rehearsal applied 0026 to pending, sending, uncertain, and completed rows from the old schema, then verified the old values and null approvals.                  |

The xAPI gauntlet passed 21 layers, 382 tests, and 138 mutation checks. The production dependency audit reported zero vulnerabilities. Source fingerprint `f4758f57f8ea06348fdcc67d625c6c187bee8310161f3570efdd103ba27b28d6` excludes this evidence file. Provider calls in these tests used a transport double. GitHub's separate metadata read and Issue creation calls leave a window for changes in live visibility.
