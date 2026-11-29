# Task submission and acceptance evidence

The user approved the P0 plan. The [technical specification](task-submissions-spec.md) was elaborated autonomously. The work was tested on the feature branch against the upstream Meow changes.

| Behavior                                                    | Executable evidence                                                                                                                                                                                                          |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent completion is retired and write paths require a human | Agent API tests cover create, edit and old complete. The real CLI test checks its nonzero exit and runs the new evidence and submit commands against the API.                                                                |
| Acceptance preserves waiting and delivery metrics           | Submission tests verify reviewer queue membership and stable `turn_since` across retries and changed versions. The metrics store test records completion only after the human state transition.                              |
| Approvals are bound to the reviewer and delivery revision   | Web edit and drag reject another member. A project owner can accept with an auditable takeover. A concurrent evidence update inside the approval batch prevents `shipped`.                                                   |
| The old mini client works                                   | Its existing `accept` action approves a fresh submission, rejects a stale delivery, and still requires the complete checklist. Mini route coverage includes the old manual flow.                                             |
| Review can be returned and evidence can evolve              | Tests cover return to the submitting token, author-attributed comments, new evidence while waiting, stale PR and evidence versions, one reminder, and no reopening after acceptance.                                         |
| Notifications survive provider failures                     | Return commits despite a failed webhook and records a retry. A Meow retry reuses the event key and skips previously accepted delivery.                                                                                       |
| Existing D1 data remains readable                           | SQLite replays both the existing schema and the new migration. Historical active acceptance retains its wait, shipped and archived cards stay outside the backfill, and case-specific task reads retain indexed query plans. |

The release gauntlet passed all 22 layers, including 408 tests, 145 rejected mutants, the production dependency audit, and the xAPI Worker build and scheduler checks.

Validation used local SQLite and mocked notification providers. A physical WeChat device, production D1, and production notification delivery are outside the evidence for this change.
