# Acceptance in an open card editor

An open card uses the observed submission revision and current checklist for its review controls. A newer observed review revision does not authorize overwriting the editable task fields. After a review request succeeds, the response supplies the saved revision, status and other persisted values. Title, note and other form changes entered while the request was pending remain in the draft and are still considered unsaved.

The regression checks use the same state transitions consumed by the card editor. Database approval remains revision-checked. An independent browser or live service is outside this patch's test environment.

The Web review action supplies the displayed submission ID. A later submission must be reviewed separately, even if a concurrent save supplied the latest task revision. The field is optional for older clients.

If the original submitter no longer belongs to the project, returned work goes to the current card owner, then the project owner, then the reviewer if needed. The write rechecks recipient membership and the event records the selected member.
