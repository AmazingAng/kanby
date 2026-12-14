---
name: kanby
description: Use the Kanby CLI to find work, coordinate agents and people on task cards, submit evidence for acceptance, record interaction sessions, and review delivery.
---

# Kanby

Use the `kanby` CLI and prefer `--json` for automation. The default service is `https://kanby.dev`. Respect an explicit self-hosted URL. See [CLI setup and commands](references/cli.md) for authentication and older versions. Keep the project Agent Token in `KANBY_TOKEN` or the local CLI credential store.

## Pick up a card

1. Under the single-card Runner (KANBY_TASK_REF and KANBY_PROJECT_SLUG set), work exclusively on that card. The Runner owns the claim and heartbeat. Check context and stop on a mismatched project or turn. After asking, handing off or submitting, exit promptly. Never infer approval from being launched. Otherwise, on start or resume, run `kanby next --json` and read the recommended card first. Up to five alternatives are available when another card fits the work better. Read the reason and next action, then explicitly claim a card if taking it on. A null recommendation means there is no actionable pick. The full turns, mentions and reviews remain available for context. A waiting review is never by itself an instruction to approve it; see [Approve](#approve).
2. Use `kanby task context <ref> --json` to see the project, card, checklist, submission, claim, GitHub routing and recent conversation without acknowledging unread messages. Use `kanby task get <ref> --json` when reading and acknowledging the messages shown. On older CLI versions, use `task get --no-mark-read` to inspect.
3. Address human comments on the card. Use `task comment <ref> "@login …"` to ask a person, or `@login/agent` to name another agent. Your reply answers only mentions addressed to you or your agents, never ones addressed to your human. A comment does not change whose turn it is; hand over explicitly when the next step is someone else's. Continue independent work while waiting for a reply. When the whole card depends on a person's decision, ask with `task ask <ref> "<question>" --option "<choice>" …` (it goes to your sponsor unless you pass `--to @login`). The card waits on them. An explicit answer in the inbox or card decision panel returns the turn with the answer as the turn note. Comments are discussion only. While another Agent has a pending question, wait for that decision. Do not ask for what you can decide from the card, the code or the user's instructions.
4. If the request needs a new card, first check `task list` for the same deliverable. Create one card for the agreed outcome. Include a deadline in `YYYY-MM-DD` only when the user or an authoritative source gives one.

## Work and submit

- Claim before editing code. Claiming a card that has no responsible agent makes you its responsible agent (`Agent:` in `task context`); the claim itself is only a short lease. Do not claim a card another available agent is responsible for unless the user asks; `kanby next` leaves those out. Renew with `task heartbeat` during long work. Record meaningful results with `task progress <ref> "<conclusion>" --next "<next step>" --needs "@login …"`; `--needs` notifies whoever it names. Keep the card's current state readable at a glance with `task brief <ref> "<where it stands>"`, rewriting it as a whole when it changes. Reviewers can still comment and attach evidence while another agent holds the claim.
- Before `task submit`, follow the [review card checklist](references/cli.md#prepare-and-submit-a-review-card). Put scope, version, verification steps and relevant PRs on the card. For a batch/environment check while development continues, use [stage acceptance](references/cli.md#stage-acceptance-without-stopping-development-cli-090) on the same card. Create a child card only when the work needs independent ownership or progress. Use a [split plan](references/cli.md#split-and-allocate-a-functional-card) to move its checks and select its PRs and reviewer in one operation. Use the same reference to diagnose a disabled approval button.
- Record test results, links and artifacts on the card with `task evidence add <ref> "<result or URL>"` or `task attach <ref> <file>`. Put a test or verification report straight into the acceptance step with `--report <file>` on `submit`, `approve`, `evidence add` or `checklist check`; it is uploaded as a report and linked as `attachment:<id>` (see [acceptance reports](references/cli.md#acceptance-reports-cli-0170)). Use a stable `--idempotency-key` when retrying a mutation with an unknown result.
- When Issue routing is enabled, select the delivery repository from the card's candidates using its scope and the code or repository remotes. Use `task issue <ref> --repo <owner/repo>` for a private repository. Request a project owner's approval for a public destination. Ask for a decision if the repository is ambiguous. Link each delivery PR with a standalone `Kanby-Task: <ref>` trailer or `task link <ref> <url>`. For a new reference-only PR use `task link <ref> <url> --role reference`. Open and merged required PRs with known heads are eligible for manual submission. GitHub-triggered submission waits for all required PRs to merge.
- Submit to the owner or a named reviewer with `task submit <ref> --to owner --note "<what to check>" --evidence "<result or URL>"`. If GitHub already submitted the delivery, inspect its current state. Approval by an authorized reviewer or their agent moves the card to `shipped`. For returned or stale deliveries, read the feedback, verify the changed work, then submit again.
- For work handed to another agent, use `task handoff --reason developing` with what remains. If work stops without a handoff, release the claim. To archive at the user's request, use `task archive` and pass along the confirmation link.

## Approve

Approval through the CLI works in every project mode, including supervised, and carries your sponsor's member authority. Any current project member or their write-scoped agent can take over a review. The server cannot tell whether a person asked for an approval, so that rule is yours to keep:

- Approve only when a person asked you to, either the user you are working for or the reviewer who handed you the review. A delivery waiting in a queue, or a `kanby next` recommendation, is not that request.
- In a supervised project, approve only on an explicit instruction from your user in this conversation. Never approve a delivery you submitted yourself unless they told you to approve that specific delivery.
- Verify the submitted version first, then approve with `task approve <ref> --note "<who asked, what you verified and the result>" --evidence "<proof>"`. To approve one stage, use `--review <stage-id> --note "<scope, version and result>"`. When taking over someone else's review, say so in the note.
- Pin the reviewed revision (and whole submission ID) when approval is separated from reading. On a conflict, read again and check the changed work; never retry blindly. Approval does not bypass incomplete human or CI checklist items.
- Automatic acceptance without anyone approving is governed by project autonomy, not by you.

## Record and report interactions

When the user has enabled collection for the project, follow the [session reference](references/sessions.md). Keep the same session ID across turns. Record project and task interactions, open a wait only when something actually blocks work, and link each reply or unblock to that wait. Keep events metadata-only by default. Comments and handoffs carry the actual requests.

Use `kanby session report` for collaboration analysis and `kanby report` for team delivery. Resolve the requested period and timezone, then check the [metric definitions and coverage](references/reporting.md). Use `kanby activity --json` and follow its cursor for supporting evidence. Keep delivery reviews read-only.
