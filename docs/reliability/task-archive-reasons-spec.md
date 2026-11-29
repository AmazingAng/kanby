# Human archive and archive reasons

| Scenario                                              | Expected result                                                                                                                                                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A signed-in project member archives an accepted card  | Omission defaults to `accepted`. An explicit `cancelled` or `duplicate` is also recorded without changing completion status.                                                                                 |
| A signed-in member archives unfinished work           | They must choose `cancelled` or `duplicate`. Invalid and historical reasons are rejected before writing.                                                                                                     |
| An Agent Token calls the old write action             | The API returns `requires_human_archive`. The card, activity, and claim are untouched.                                                                                                                       |
| A CLI caller supplies a reason                        | The CLI resolves the card and project, then prints a link that opens a prefilled Web confirmation. Opening the link leaves the card active. The signed-in member can edit the reason and explicitly confirm. |
| Two authenticated requests use the same task revision | Exactly one wins. The archive reason, task activity, project update, and release of any active claim are committed together.                                                                                 |
| An archived card is restored and archived again       | Restore clears the current reason. The activity history preserves both archive decisions and the restore.                                                                                                    |
| Stored archived cards predate this migration          | They show `unknown`. Active cards have no current archive reason.                                                                                                                                            |
| A member tries permanent deletion                     | The existing project-owner restriction and archived-state requirement apply.                                                                                                                                 |

Implementation uses a feature branch, the current CLI and Web authentication
flows, a D1 migration, and the existing checks. No new dependency or human
credential type is required. The CLI uses its existing read access to
prepare the link. Production data and settings are outside the verification.
