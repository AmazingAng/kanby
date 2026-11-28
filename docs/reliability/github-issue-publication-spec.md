# GitHub Issues from Kanby

The user selected the first handoff to a developer or Agent as the publication trigger. The handoff must be persisted as `developing`. A project owner explicitly selects an already connected repository. The repository receives a single Issue with the card number, title, and link. Existing linked Issues are reused. Merely moving a card or asking for review does not publish.

Persist the publication request in the same batch as the handoff and limit the GitHub token to the selected repository and the Issues permission. Each task has one publication record. Replays and concurrent recovery cannot create duplicates. On an ambiguous GitHub response, recover the exact app-authored Issue or leave the job pending reconciliation. GitHub Issue closure is recorded as evidence and cannot complete the Kanby card.

Remove manual URL-based Issue import. The existing activity import remains available. Verify authorization, replay, recording the GitHub association, and uncertain outcomes with a test database and GitHub transport doubles. Reuse the repository release gate. No new dependencies. The trigger and product direction were approved in chat. This file records the autonomous specification.
