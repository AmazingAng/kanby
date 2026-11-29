# Task events and durable notifications

Turn changes, mentioned comments, GitHub review signals, submissions, returns and stale-submission notices enqueue in the same D1 transaction as their task event. The scheduler retries failed deliveries and rechecks project membership. Task submission notices also require the original submission to remain relevant. A shared channel succeeding does not remove a row with a failing channel, and recorded successful recipients are skipped on retry.

Activity readers share a versioned envelope with a correlation ID. Submission events share the delivery ID, GitHub review signals carry the webhook delivery ID, and standalone events use their own ID. Interaction sessions still have their own state machine, journal and reported coverage.

The scheduled reconciliation advances through the legacy Agent activity journal in bounded D1 batches, records each disposition, and backfills missing activity. Coalesced heartbeats stay coalesced. Deleted cards and removed history are skipped. Backfill emits no notifications and does not change the team's completion or waiting statistics. The old submission queue remains readable so that pending notifications survive a rolling upgrade.

Task completion and team membership use the existing metric baseline. Submission-to-acceptance coverage has its own start time, seeded from the earliest recorded submission when present. It describes paired observations and does not alter historical sample counts.

Delivery is at least once. A provider without idempotency support may receive a duplicate if the worker loses its response before recording a successful delivery.
