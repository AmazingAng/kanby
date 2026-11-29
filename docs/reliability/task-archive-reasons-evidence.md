# Task archive reasons evidence

Spec approval: not obtained (autonomous run). The technical scenarios follow the agreed P0 roadmap. See the [archive specification](task-archive-reasons-spec.md).

| Scenario                                             | Evidence                                                                                                                                                                                                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A human authorizes the archive                       | The Web API requires the signed-in member and a same-origin request. The old Agent PATCH returns 403 even for the project owner's token, leaves the claim intact, and writes no archive activity. The existing owner-only permanent deletion checks still pass. |
| The CLI prepares confirmation                        | The spawned CLI makes two authenticated GET requests and produces the browser URL and proposed reason. The OAuth route round-trip preserves the exact task ID and reason.                                                                                       |
| Reasons reflect task state                           | Browser API tests cover missing and invalid reasons, rejection of accepted on unfinished work, and persistence of duplicate. Accepted cards default to accepted in a database-backed test.                                                                      |
| Concurrent requests preserve both state and activity | The same-revision race with a fixed clock produces one archive event for the winner and releases the active claim. The corresponding mutations are detected.                                                                                                    |
| Restore and historical data                          | Restoring clears the current reason and preserves the original reason in activity. The migration assigns unknown only to previously archived cards and creates no synthetic archive actions.                                                                    |

All 22 release checks passed, including 417 tests, 148 detected mutations, the production dependency audit, and the xAPI Worker build and scheduler checks.

Validation uses local SQLite and the existing CLI and OAuth test harnesses. Production D1 and notification delivery are outside this run.
