# Shared task commands

Web, Mini and Agent adapters supply the same typed task commands. They keep HTTP authentication, normalization and response formats at their boundaries. The dispatcher validates the command, checks the actor's project and permissions, and delegates durable rules to the task mutations.

Agent credentials may submit work and check Agent criteria. They may not approve a submission, archive a card or enter shipped. A claim constrains Agent edits, checklist changes and submission. Comments, delivery evidence and ordinary handoffs still work from a collaborating Agent.

Human credentials require current project membership. Existing approval, claim, revision and checklist race guards apply in storage. The old Mini acceptance button still works for eligible cards without a submission and must enforce its complete checklist rule. Web approval explicitly requires a submission. Existing plain human board moves continue through the shared policy.
