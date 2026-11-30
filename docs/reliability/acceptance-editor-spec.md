# Acceptance in an open card editor

An open card never uses a revision whose content it has not shown. Its editable fields, checklist, submission and write revision advance together. When a poll returns a newer revision, fields the person has not edited take the server value and their own edits stay in the draft. Saving, checking criteria and reviewing then all use that revision. At an unchanged revision, polling refreshes only live fields such as the submission, turn and checklist.

If both sides edited the same field, the card keeps its old content and revision, so the server still rejects its writes. The editor shows the latest value of each conflicting field and asks which version to keep. If the draft has since conflicted in another field, the editor shows that conflict before applying the choice. Task polling does not replace board data while a save, move or review is in progress.

If other editable fields changed after the card was opened, the review panel lists them. The reviewer must confirm they have seen them before approving. Returning the card needs no confirmation. Status changes are not listed, because submitting a card changes its status.

After a review request succeeds, the response supplies the saved revision, status and other persisted values. Title, note and other form changes entered while the request was pending remain in the draft and are still considered unsaved.

The regression checks use the same state transitions consumed by the card editor. Database approval remains revision-checked. An independent browser or live service is outside this patch's test environment.

The Web review action supplies the displayed submission ID. A later submission must be reviewed separately, even if a concurrent save supplied the latest task revision. The field is optional for older clients.

If the original submitter no longer belongs to the project, returned work goes to the current card owner, then the project owner, then the reviewer if needed. The write rechecks recipient membership and the event records the selected member.

## Board moves

A successful cross-column move returns the card's new revision. The browser sends moves one at a time. A later move uses a newer revision only if this browser's own moves produced it, so another person's edit still causes a conflict. If a move fails, moves already queued behind it are not sent. The board restores the column and position of cards that have not changed since. Cards saved in the meantime stay as they are.

Reopening a shipped card that has a submission history means it needs a new submission and acceptance. The board, the card's status menu and the subtask toggle ask for confirmation first. Shipped cards without a submission history reopen without a prompt. This is a Web prompt. The server rules for reopening are unchanged.
