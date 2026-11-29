# GitHub completion submission evidence

Spec approval: not obtained (autonomous run). The user had agreed to the P0 roadmap. The [technical specification](github-completion-submission-spec.md) translates P0.4 into executable scenarios without a separate spec approval.

| Behavior                           | Evidence                                                                                                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Human approval records completion  | The signed merge webhook leaves the task building and creates a versioned submission. The metrics test verifies the journal before and after approval, following both Agent and GitHub submissions.                          |
| Duplicate merge and delayed events | Signed redeliveries keep the wait and create one submission, including redelivery after return and with the original merge time missing. A separate test preserves a newer manual turn.                                      |
| GitHub Issue closure and reopening | A closed linked Issue supplies evidence. A newer reopening invalidates the pending submission and late closure cannot undo it. An open linked PR delays submission.                                                          |
| Pilot rules and project settings   | Existing review and changes-requested routing remains under its coverage gate. Tests cover multiple PRs, the pilot default branch, disabled completion, explicit column targets, and the old settings payload.               |
| D1 upgrade and legacy data         | A database migrated through 0028 accepts 0029 and retains off and explicit targets. The new default applies to new rows. Backfill records history, and an unknown PR head holds the card until a complete event supplies it. |
| Existing clients and notifications | The shared D1 submission batch appends the event and outbox row. Existing Mini detail query and dispatch-provider regression tests pass.                                                                                     |

All 22 release checks passed, including 414 tests, 147 detected mutations, full coverage of both GitHub delivery modules, the production dependency audit, and the xAPI Worker build and scheduler checks.

The test environment uses local SQLite, synthetic signed GitHub payloads, and mocked notification providers. Production GitHub delivery, external notifications, and D1 migration were outside this run.
