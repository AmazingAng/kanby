---
name: kanby
description: Use the Kanby CLI to find work, coordinate agents and people on task cards, submit evidence for acceptance, record interaction sessions, and review delivery.
---

# Kanby

Use the `kanby` CLI and prefer `--json` for automation. The default service is `https://kanby.dev`. Respect an explicit self-hosted URL. See [CLI setup and commands](references/cli.md) for authentication and older versions. Keep the project Agent Token in `KANBY_TOKEN` or the local CLI credential store.

## Pick up a card

1. On start or resume, run `kanby next --json` and read the recommended card first. Up to five alternatives are available when another card fits the work better. Read the reason and next action, then explicitly claim a card if taking it on. A null recommendation means there is no actionable pick. The full turns, mentions and reviews remain available for context. Explicit whole/stage approvals are available through CLI in every project mode, including supervised. Any current project member or their write-scoped Agent can take over review. State why you are taking over and what you verified on the card. Act on an actual review request and verify the delivery; a waiting item alone is not an instruction to approve it. Automatic acceptance remains governed by project autonomy.
2. Use `kanby task context <ref> --json` to see the project, card, checklist, submission, claim, GitHub routing and recent conversation without acknowledging unread messages. Use `kanby task get <ref> --json` when reading and acknowledging the messages shown. On older CLI versions, use `task get --no-mark-read` to inspect.
3. Address human comments on the card. Use `task comment <ref> "@login …"` to ask a person, or `@login/agent` to name another agent. Your reply answers only mentions addressed to you or your agents, never ones addressed to your human. A comment does not change whose turn it is; hand over explicitly when the next step is someone else's. Continue independent work while waiting for a reply. When the whole card depends on a decision, hand over with `task handoff --reason awaiting_decision` and state the question and options.
4. If the request needs a new card, first check `task list` for the same deliverable. Create one card for the agreed outcome. Include a deadline in `YYYY-MM-DD` only when the user or an authoritative source gives one.

## Work and submit

- Claim before editing code. Renew with `task heartbeat` during long work. Record meaningful results with `task progress`. Reviewers can still comment and attach evidence while another agent holds the claim.
- Before `task submit`, follow the [review card checklist](references/cli.md#prepare-and-submit-a-review-card). Put scope, version, verification steps and relevant PRs on the card. For a batch/environment check while development continues, use [stage acceptance](references/cli.md#stage-acceptance-without-stopping-development-cli-090) on the same card. Create a child card only when the work needs independent ownership or progress. Use a [split plan](references/cli.md#split-and-allocate-a-functional-card) to move its checks and select its PRs and reviewer in one operation. Use the same reference to diagnose a disabled approval button.
- Record test results, links and artifacts on the card with `task evidence add <ref> "<result or URL>"` or `task attach <ref> <file>`. Use a stable `--idempotency-key` when retrying a mutation with an unknown result.
- When Issue routing is enabled, select the delivery repository from the card's candidates using its scope and the code or repository remotes. Use `task issue <ref> --repo <owner/repo>` for a private repository. Request a project owner's approval for a public destination. Ask for a decision if the repository is ambiguous. Link each delivery PR with a standalone `Kanby-Task: <ref>` trailer or `task link <ref> <url>`. For a new reference-only PR use `task link <ref> <url> --role reference`. Open and merged required PRs with known heads are eligible for manual submission. GitHub-triggered submission waits for all required PRs to merge.
- Submit to the owner or a named reviewer with `task submit <ref> --to owner --note "<what to check>" --evidence "<result or URL>"`. If GitHub already submitted the delivery, inspect its current state. Approval by an authorized reviewer or their agent moves the card to `shipped`. For returned or stale deliveries, read the feedback, verify the changed work, then submit again.
- After actually verifying the submitted version, approve with `task approve <ref> --note "<verification result>" --evidence "<proof>"`. To approve only one stage, use `--review <stage-id> --note "<scope, version and result>"`. Pin the reviewed revision (and whole submission ID) when approval is separated from reading; a conflict requires re-reading and checking the changed work, never blind retry. Approval does not bypass incomplete human/CI checklist items.
- For work handed to another agent, use `task handoff --reason developing` with what remains. If work stops without a handoff, release the claim. To archive at the user's request, use `task archive` and pass along the confirmation link.

## Record and report interactions

When the user has enabled collection for the project, follow the [session reference](references/sessions.md). Keep the same session ID across turns. Record project and task interactions, open a wait only when something actually blocks work, and link each reply or unblock to that wait. Keep events metadata-only by default. Comments and handoffs carry the actual requests.

Use `kanby session report` for collaboration analysis and `kanby report` for team delivery. Resolve the requested period and timezone, then check the [metric definitions and coverage](references/reporting.md). Use `kanby activity --json` and follow its cursor for supporting evidence. Keep delivery reviews read-only.
