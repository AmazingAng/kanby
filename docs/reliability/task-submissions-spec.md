# Task submission and acceptance

The P0 plan fixes the meaning of `shipped` as human acceptance. The technical
specification was elaborated autonomously from that plan.

| Scenario                                                                             | Expected result                                                                                                                                                                       |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An Agent creates or edits a card into `shipped`                                      | HTTP 403 with `requires_human_acceptance`.                                                                                                                                            |
| An old CLI calls `complete`                                                          | HTTP 410 with `complete_removed` and a migration command. The CLI exits nonzero.                                                                                                      |
| An Agent submits with delivery evidence or uses the legacy acceptance handoff        | The card stays in or enters `building`, a human is assigned to acceptance, and the submission and notification intent share one D1 batch.                                             |
| The same Agent retries the unchanged submission or resubmits after a delivery change | The original wait starts at the same time. An unchanged retry creates no second submission or notification.                                                                           |
| A reviewer or project owner approves                                                 | A fresh delivery and checked criteria are required. The task enters `shipped`, and acceptance or owner takeover appears in the event history.                                         |
| Another member tries to approve through direct edit, drag or the old mini client     | The action returns a permission error. Manual human completion remains available for cards without a submission.                                                                      |
| The reviewer returns the delivery                                                    | A reason is required. The submitting Agent receives the development turn and the return is recorded.                                                                                  |
| A collaborator adds evidence or a linked PR head changes                             | The card stays in the reviewer's queue and approval rejects the old version. The submitting Agent receives a reminder to resubmit. Subsequent changes do not reopen an accepted card. |
| The database is upgraded                                                             | Active historical acceptances retain their original wait and can be reviewed with an unknown delivery version. Shipped and archived tasks are excluded.                               |
| A notification provider fails                                                        | The card change and activity stay committed. Recoverable notifications are retried by the existing Worker schedule.                                                                   |

An explicit evidence entry can be an artifact link or a description of the
verification. An attachment or verified merged PR also qualifies. A PR with an
unknown head must be linked again so the exact revision can be recorded.
Supporting evidence and PR heads are captured when the Agent submits. Existing
Agent/CI versus human verifier roles remain part of the subsequent checklist
work. GitHub's previous automatic status configuration is addressed separately.

The implementation uses the existing CLI, Web and mini endpoints, current
notification providers, and one D1 migration. No dependencies are added.
Validation runs on a feature branch with the existing Node toolchain, local
SQLite fixtures, and the repository gauntlet.
