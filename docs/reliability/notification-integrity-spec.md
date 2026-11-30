# Task notification retry integrity

- Notifications stop after eight attempts or 24 hours from event creation, including older queued submissions. Unavailable event history expires the notification. Delivered channel records stay available for diagnosis.
- Retrying a handoff rechecks the current turn and recipients. A later handoff makes the old turn notice obsolete. Mention notifications remain independent of turn changes.
- A successful project webhook does not cover a failed personal WeChat delivery. Existing successful channel deliveries are skipped on retry.
- Record a Meow attempt before sending. A recipient disconnected from Meow after an attempted send is not moved to an alternate personal channel for that event.
- Validate with local D1 fixtures and network-boundary mocks. Provider acknowledgements can still be lost, and neither WeChat nor project webhooks guarantee exactly-once delivery.
