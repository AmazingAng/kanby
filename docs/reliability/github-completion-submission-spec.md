# GitHub completion submits for human acceptance

| Scenario                                                                                   | Expected result                                                                                                                                                  |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The default rule handles a live merge for a linked PR                                      | The card stays in or enters building, has a versioned submission, and appears in the card owner's acceptance queue. The human approval records shipped.          |
| The same merge is delivered again or recovered after a partial webhook                     | The same delivery evidence creates one submission. Replaying a merge after the reviewer returns it does not restore the acceptance turn.                         |
| The project disables completion or still uses an explicit Ideas or Building rule           | Its chosen setting is respected. A completion-configured PR-open rule cannot ship a card.                                                                        |
| GitHub closes an ordinary linked Issue                                                     | The closed Issue can supply delivery evidence. An open linked PR delays the submission. Kanby-published Issues keep recording closure as activity.               |
| The GitHub delivery pilot has several linked PRs                                           | Submission waits for all linked PRs to merge and keeps the pilot's default-branch requirement. Review and changes-requested routing keeps its existing behavior. |
| A submission is already waiting, a reviewed card is shipped, or a newer manual turn exists | GitHub activity is recorded and leaves that human or Agent decision in place.                                                                                    |
| A merge refers to an unknown PR head or runs as a repository backfill                      | Historical activity can be recorded. Automatic acceptance needs a live completion signal and known linked PR heads.                                              |
| A GitHub Issue used as delivery evidence reopens                                           | Approval of that GitHub submission is rejected while the Issue is open.                                                                                          |

The migration maps the old `shipped` completion setting to `submit`. Older
clients that send the same value receive the new setting in the saved result.
An old PR-open rule that targeted `shipped` becomes `building`. The existing
off, Ideas, and Building values keep their intended meanings.

Implementation uses an isolated feature branch, the existing dependencies,
signed webhook fixtures, the D1 batch for submission and notifications, and the
project's release gauntlet. The deployment and migration are verified locally.
