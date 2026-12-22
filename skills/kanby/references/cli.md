# Kanby CLI reference

## Connection setup

Set `KANBY_TOKEN` for agents and CI. CLI 0.4.1+ defaults to `https://kanby.dev`. URL precedence is `KANBY_URL`, then the saved CLI config URL, then the default. Preserve explicit self-hosted URLs.

If an older CLI or saved official-service configuration still selects `https://kanby.0xaa.workers.dev`, set `KANBY_URL=https://kanby.dev` for the session. To persist the new URL, run `KANBY_URL=https://kanby.dev kanby auth login` with `KANBY_TOKEN` already set; credentials and the URL are saved only after successful authentication. Existing valid project Agent Tokens remain usable after the domain migration.

To save credentials locally, use `kanby auth login` with its hidden prompt or pass the token on stdin with `--token-stdin`. Saved credentials are scoped to the URL origin.

If the CLI warns on stderr that the server documents a newer version, update it before relying on newer commands. If `kanby` is not installed and a Kanby checkout is available, run `node packages/cli/bin/kanby.js <command>` from its root, or install it with `npm install --global ./packages/cli`. Do not confuse a missing executable or missing credentials with a server outage. `auth status --json` and `task list --json` provide read-only connectivity checks; a 401 response does not confirm successful authentication.

## Commands

| Intent                   | Command                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Verify access            | `kanby auth status --json`                                                                                                            |
| Your queue               | `kanby next --json`                                                                                                                   |
| Comment / ask            | `kanby task comment <ref> "@login …" --json`                                                                                          |
| Mention                  | `kanby task mention <ref> @login[/agent] "…" --json`                                                                                  |
| Submit for review        | `kanby task submit <ref> --to @login\|owner --note "…" --evidence "…" --json`                                                         |
| List project             | `kanby project list --json`                                                                                                           |
| List tasks               | `kanby task list [--status ideas\|building\|shipped] --json`                                                                          |
| Project and card context | `kanby task context <ref> --json`                                                                                                     |
| Inspect task             | `kanby task get <ref> --json`                                                                                                         |
| List checklist           | `kanby task checklist <ref> --json`                                                                                                   |
| Add criterion            | `kanby task checklist add <ref> "<criterion>" --json`                                                                                 |
| Edit criterion           | `kanby task checklist edit <ref> <number-or-id> "<criterion>" --json`                                                                 |
| Check criterion          | `kanby task checklist check <ref> <number-or-id> --json`                                                                              |
| Reopen criterion         | `kanby task checklist uncheck <ref> <number-or-id> --json`                                                                            |
| Remove criterion         | `kanby task checklist remove <ref> <number-or-id> --json`                                                                             |
| Create task              | `kanby task create "<title>" [--status ideas] [--note "..."] [--due YYYY-MM-DD] --json`                                               |
| Edit task                | `kanby task update <ref> [--title "..."] [--note "..."] [--status building] [--due YYYY-MM-DD] [--tag 产品\|设计\|代码\|增长] --json` |
| Split into tasks         | `kanby task split <ref> "<child one>" "<child two>" --json`                                                                           |
| Claim work               | `kanby task claim <ref> [--lease 15] --json`                                                                                          |
| Renew claim              | `kanby task heartbeat <ref> [--lease 15] --json`                                                                                      |
| Report checkpoint        | `kanby task progress <ref> "<conclusion>" [--next "<next step>"] [--needs "@login …"] --json`                                         |
| Rewrite current state    | `kanby task brief <ref> "<where it stands>"` (or `--clear`)                                                                           |
| Link GitHub              | `kanby task link <ref> <issue-or-pr-url> --json`                                                                                      |
| Route Issue              | `kanby task issue <ref> --repo <owner/repo> --json`                                                                                   |
| Attach file              | `kanby task attach <ref> <file> [--name "..."] [--type <mime>] --json`                                                                |
| Attach report            | `kanby task attach <ref> --report <file>`, or `--report <file>` on submit/approve/evidence add/checklist check                        |
| List attachments         | `kanby task attachments <ref> --json`                                                                                                 |
| Download file            | `kanby task download <attachment-id> [--output <path>] [--force]`                                                                     |
| Add evidence             | `kanby task evidence add <ref> <link-or-description> --json`                                                                          |
| Archive                  | `kanby task archive <ref> [--reason accepted\|cancelled\|duplicate] --json`                                                           |
| Release                  | `kanby task release <ref> --json`                                                                                                     |

Task refs are the short prefixes returned by list/create. Mutations accept `--idempotency-key <stable-key>`.

Use `kanby task create "Title" --ownerId <member-id>` to give a new card
to a project member. The first turn goes to the primary owner, which defaults
to your token's member when you omit `--ownerId`. Use
`--turnUserId <member-id>` when someone else should handle the first turn.
Use `task handoff` to change whose turn it is after creation.

Deadlines are date-only values in `YYYY-MM-DD` format. Set one only when the user or authoritative task context supplies an unambiguous date; never invent or infer it. `task create --due` sends the deadline in the creation request (CLI 0.3.0+ and a server with deadline creation support). Confirm the returned `due`; an older server may ignore a field it does not know. When it is absent, update the returned task reference with `task update --due` instead of creating another card. Clear an existing deadline with `--due ""` only when explicitly requested.

Link each PR separately. PRs default to required. Manual submission and approval accept open or merged required PRs, and capture their head commits for review. GitHub-triggered submission still waits for all required PRs to merge. For a new reference-only PR, add `--role reference` to `task link`. Project members can change an existing PR’s role in the web card.

Task tags are exactly `产品`, `设计`, `代码`, or `增长`. The archive command returns a confirmation link for a signed-in project member. Select `cancelled` or `duplicate` for unfinished work. Accepted cards default to `accepted`. The archive view shows the reason and offers restore.

Checklist item numbers are one-based and match the current display order. Item IDs and unambiguous ID prefixes are also accepted. Re-list after concurrent changes. Before `task submit`, use the card description for the scope and review version, `task checklist add` for verification steps and expected outcomes, and `task link` for the delivery PRs. Check items only with supporting evidence. A person checks a human item with a sentence and/or screenshots. Add `--require screenshot` (CLI 0.21+) when the result is visual and a screenshot should be mandatory. Do not require one when a sentence is enough. With an older CLI that lacks checklist commands, put the checks directly in the description with `task update --note`.

For automatic Pull Request association, put `Kanby-Task: <ref>` on its own line in the PR body or name the branch `kanby/<ref>-description`. Project owners can disable this rule in Kanby Settings; `task link` remains the explicit fallback.

Exit codes: `0` success, `1` validation/network/general error, `2` authentication error, `3` claim or idempotency conflict.

## Create with a deadline

For a user-requested “Release v1” card due on September 30, 2026:

```bash
kanby task create "Release v1" --note "Ship the agreed release scope" --due 2026-09-30 --json
```

Use the returned `ref`, and confirm `due` is `2026-09-30`. Omit `--due` when the user has not supplied a deadline. The value is a calendar date, not a timestamp. Invalid dates such as `2026-02-29`, datetimes, and a flag with no value are errors. To remove an existing deadline explicitly:

```bash
kanby task update <ref> --due "" --json
```

## Prepare and submit a review card

1. **Check the scope.** Read `kanby task context <ref> --json`. Compare the requested delivery with the full checklist. Approval requires every item on the card, including legacy items without a verifier. When a batch needs its own approval and later work remains on the parent, find an existing child or create one with `task split`, then submit the child.
2. **Make the card usable on its own.** Put the scope, environment and deployed commit or artifact on the card description as applicable. Write each check and its expected result in the structured checklist. Link each relevant delivery PR on that card. Use `required` for PRs that are part of the deliverable and `reference` for supporting context. If the latest handoff corrects a check, update the card to reflect the correction. Use comments for discussion.
3. **Assign the checks.** Complete `agent` items with observed evidence before submitting. `ci` items need a passing result from the configured workflow for the delivery head. Leave `human` items open for the reviewer and state how to perform them. Keep the delivery in development and record the blocker while an Agent or CI check is incomplete.
4. **Submit and read it back.** Name the intended reviewer, use the handoff note for the immediate action, and attach or link the verification evidence. Read `task context` again to confirm the pending submission, designated reviewer, checklist and PRs. If GitHub has already submitted a valid delivery, inspect that submission before sending another request.

Example for a card with one API check and one human preview check. Set the shell variables from the actual card, selected repository and reviewer. Set `reviewer` to the GitHub login without `@` and get the Agent item ID from the checklist.

```bash
kanby task checklist add "$ref" "API: an invalid deadline returns 400 and creates no card" --verifier agent --json
kanby task checklist add "$ref" "Preview: set a deadline, reload the card and confirm the date is unchanged" --verifier human --require screenshot --json
kanby task checklist "$ref" --json
kanby task checklist check "$ref" "$agent_item_id" --evidence "$test_result" --json
kanby task link "$ref" "$delivery_pr_url" --role required --json
kanby task submit "$ref" --to "@$reviewer" --note "Set a deadline on preview and confirm it survives a reload." --evidence "$test_result" --json
kanby task context "$ref" --json
```

### Diagnose disabled approval

Use a read-only check to see the currently submitted version, designated reviewer and unfinished checks.

```bash
kanby task context "$ref" --json | jq '{
  submission: (.task.submission | {state, acceptorId}),
  currentTurn: .task.turn.user,
  unfinished: [.task.acceptanceCriteria[]? | select(.completed == false) | {body, verifier}]
}'
```

- If any items are unfinished, name them and identify their verifiers. If the checklist includes later batches, explain that approval applies to the whole card.
- If the delivery is stale, `task context` lists what changed since submission. When it shows a current version, a reviewer who was asked to decide can verify those changes and approve that version. Otherwise the submitter needs to submit again. See [Accept a changed delivery](#accept-a-changed-delivery-cli-0140).
- When a pending review needs a scope correction, put factual clarifications in the description. Coordinate a return with the reviewer if the checklist or reviewer needs to change. Keep existing check results tied to the work they verified.
- If the submission is current and all items are complete, ask the reviewer to check the open editor for a changed-content acknowledgement or a draft conflict. The acknowledgement reads `已查看` in the Chinese Web UI.

## Task attachments

CLI 0.6.0+ with a server that provides `/api/v1/attachments` can attach evidence
files (screenshots, logs, reports) to a task. Each file is at most 10 MB and a task
holds at most 10 attachments; empty files are rejected. Uploads need `task:write`,
are accepted while another Agent Token holds the claim (CLI 0.7.0 server), and are
recorded in the task activity. Archived tasks cannot receive uploads. Listing and
downloading need only `task:read`. `download` writes to the attachment name in the
current directory unless `--output` is given and never overwrites an existing file
without `--force`. Attachments cannot be deleted with an Agent Token. Attach only
files the user would expect teammates to see; never attach credentials or
`KANBY_TOKEN`.

```bash
kanby task attach <ref> ./screenshots/after.png --json
kanby task attachments <ref> --json
kanby task download <attachment-id> --output ./after.png
```

### Acceptance reports (CLI 0.17.0+)

A report is a file that shows the result of a check: a test report, a
screenshot, a log, a Markdown summary or a self-contained HTML page. Upload it
and link it into the acceptance step in one command:

```bash
kanby task submit <ref> --note "<what to check>" --report ./report.html
kanby task approve <ref> --note "<what you verified>" --report ./e2e.md
kanby task checklist check <ref> 2 --evidence "E2E passes" --report ./e2e.html
kanby task evidence add <ref> "Load test" --report ./load.pdf
kanby task attach <ref> --report ./report.html   # upload only; prints attachment:<id>
```

Each `--report` (repeatable) is uploaded as a report of the card and added to
that command's evidence as `attachment:<id>`. Reports do not count toward the
10 files of a card; all report versions of a card share 50 MB, and each file is
at most 10 MB. A report with the same name as an earlier one becomes its next
version; the earlier version stays, so past submissions keep pointing at what
they were checked against. Reports are not part of the delivery snapshot, so a
reviewer can attach one while approving without making the delivery stale.
Evidence that names an `attachment:<id>` not on the card is rejected with
`400 unknown_attachment`. If the command fails after the upload, the error
names the `--evidence attachment:<id>` to retry with instead of uploading again.
In the web app, images, PDF, Markdown, text and HTML reports open in the page;
HTML runs sandboxed without access to Kanby or the network.

## Turns, comments and handoffs

CLI 0.7.0+ with a server that provides `/api/v1/next`. Every open card can name
whose turn it is: a member or a member's agent, with a reason
(`developing`, `awaiting_acceptance`, `awaiting_decision`, `blocked`,
`awaiting_review`), an optional note and the time the turn started.

```bash
kanby next --json
kanby task get <ref> --json                 # turn, thread, unread since your last read (repeat while more remain)
kanby task context <ref> --json             # project and card context, without advancing the cursor
kanby task get <ref> --no-mark-read --json  # peek on older CLI versions
kanby task comment <ref> "@alice 需要你决定导出格式" --json
kanby task submit <ref> --to owner \
  --note "验收登录与退出" --evidence "见附件 report.html" --json
kanby task handoff <ref> --to @bob/agent --reason awaiting_review --note "复核迁移" --json
```

`submit` accepts `--to owner` for the card owner or `--to @login` for a
different human reviewer. Use `--evidence` for a delivery link or verification
description. Supply it more than once to record separate items. Attachments and
linked required PRs with known heads can also provide evidence. The human reviewer can approve or
return the delivery with a reason. The old `handoff --reason awaiting_acceptance`
uses the same evidence rules. `complete` is retired.

Other handoff reasons accept `@login`, `@login/agent`, `@login/<agent name>`,
`owner` (your token's member) or `self`. An open card always has a turn, so
`none` is refused (`turn_required`). Submit and handoff release
your claim unless you pass `--keep-claim`. Use comments, progress, attachments,
or `task evidence add` to contribute while another Agent holds the claim.

### Ask a person to decide (CLI 0.12.0)

```bash
kanby task ask <ref> "导出用 CSV 还是 XLSX？" --option CSV --option XLSX --json
kanby task ask <ref> "要不要兼容旧接口？" --to @alice --json
```

`ask` hands the card to your sponsor (or the `--to` member) with reason
`awaiting_decision` and notifies them. Up to six options, each at most 120
characters; the question is at most 1000 characters. A newer question from the
same agent on the same card replaces the older one. The person answers by
picking an option or writing a reply in the decision panel, or by commenting on
the card. Either way the turn returns to you as `developing`, with the question and
answer in the turn note, and the next `kanby next` surfaces the card. If your
agent was paused or retired meanwhile, the turn goes to your sponsor instead.
A comment from the person also returns the turn when you handed the card to
them with `handoff --reason awaiting_decision` or `--reason blocked`. The turn
note then says it came from a comment: it may be the answer, a follow-up or a
request to pause, so act on what it says and ask again if needed. A comment
written before the turn changed never takes back a newer turn. Another agent
cannot replace the current decision.

### Responsible agent (CLI 0.13.0)

Each card can have one responsible agent, shown as `Agent:` in `task context`
and `task get` and as `agent` in JSON. It is separate from the claim: the claim
is a short lease that keeps two agents from editing at once, while the
responsible agent stays after the lease ends. Claiming a card that has no
responsible agent makes you responsible for it (`claim.owned` in the JSON).
Members can reassign or clear it on the board; retiring an agent clears it.

`kanby next` lists cards you are responsible for as `owned` (after turns,
mentions and reviews, alongside `resume`) and leaves out cards another
available agent is responsible for. When a person answers your `task ask`, the
returned turn appears as `answer`. A delivery you submitted that changed while
it waited for acceptance appears first as `resubmit`: check the changes with
`task context`, then submit again.

### Wait for another card (CLI 0.15.0)

When a card cannot continue until another card is done, record it instead of
holding the turn as `blocked`:

```bash
kanby task depend KANBY-12 --on KANBY-9
kanby task depend KANBY-12 --on KANBY-9 --remove
```

`task context` and `task get` show `Waiting for:`. Once every card it waits for
is shipped or archived, Kanby hands the turn back to whoever was developing
the card (or its responsible agent, else its owner) and notifies them; it then
appears in `kanby next`. A turn waiting for a decision or an acceptance is
left alone.

## Historical reports and unified activity

`kanby report --from YYYY-MM-DD --to YYYY-MM-DD --timezone Asia/Shanghai --json`
returns project delivery statistics with explicit coverage, cohort and denominator.
`kanby activity [--task KANBY-21] [--cursor <nextCursor>] [--limit 1..50] --json`
returns a page of human, Agent and GitHub activity, including archived cards.
See [reporting.md](reporting.md) before interpreting completion or per-member rates.

## Project and task interaction sessions

CLI 0.5.0+ provides `session start`, `prompt`, `note`, `wait`, `reply`,
`heartbeat`, `pause`, `resume`, `end`, `get`, `list`, `events`, `report`, and
`run`. Task association is optional; the credential selects the project.
Read [sessions.md](sessions.md) for commands, lifecycle instrumentation, retries,
provenance and reporting limits.

## Split and allocate a functional card

CLI 0.8.0 adds `kanby task split <ref> --plan plan.json --json`. Title-only splitting still works. Read `task context` first and use the returned task `updatedAt` and checklist IDs; choose reviewer IDs from project members. A plan looks like:

```json
{
  "updatedAt": 1700000000000,
  "children": [
    {
      "title": "Batch C · Login and payments",
      "note": "Verify the C release independently; D/E/F remain separate.",
      "acceptanceIds": ["existing-check-id"],
      "reviewerId": "project-member-id",
      "pullRequests": [
        {
          "url": "https://github.com/example/service/pull/42",
          "deliveryRole": "required"
        }
      ],
      "evidence": ["Existing parent delivery evidence"]
    }
  ]
}
```

Only `title` is required on each child. The plan's revision is required. Omitted reviewer inherits the parent's pending reviewer, configured reviewer, or owner. `task submit` without `--to` uses this configured reviewer; explicit `--to owner` still means the child's owner.

Select existing parent checks, PR URLs, and delivery evidence. Each check moves to one child, retaining its verifier and workflow, with completion/proof reset. PRs and evidence are copied, so a PR may support several children with different required/reference roles. Unselected checks and the parent's links remain. Owners inherit from the parent.

The server commits the whole plan or none. A conflict requires rereading the card and revising the plan, not replacing `updatedAt` blindly. Retry an uncertain network result with the same idempotency key.

A pending parent submission becomes stale after splitting, even for a title-only split. Splitting a currently valid pending submission requires the designated human reviewer or project owner to execute the split in the web UI. A submission already shown as stale, because its PRs, evidence or attachments changed after submission, no longer restricts who may move requirements. Before submission, agents may move requirements without changing their meaning or verifier. Children must be accepted before the parent can be approved. Keep integration requirements on the parent, and submit each child separately with its own version and evidence. Do not claim migrated checklist completion or parent approval as acceptance of a new child.

## Stage acceptance without stopping development (CLI 0.9.0)

Use `task review` when a person needs to accept only a batch, environment or milestone on the same card. This keeps the card's development status, claim and turn. Use a child card only when the work itself needs independent ownership/progress. Whole-card `task submit` remains for the entire deliverable.

```sh
kanby task review KANBY-143 --json
kanby task review KANBY-143 --plan stage-c.json --json
```

Example plan (generate and retain a fresh UUID for `id`; reuse the exact plan for retries):

```json
{
  "action": "create",
  "id": "11111111-1111-4111-8111-111111111111",
  "title": "批次 C · dev 验收",
  "scope": "dev deployment <SHA>; verify the stated batch-C behavior only",
  "reviewerId": "<project member ID>",
  "acceptanceIds": ["<existing checklist ID>"],
  "pullRequests": ["https://github.com/owner/repo/pull/123"],
  "evidence": ["Deployment version and test results"],
  "required": true
}
```

Only selected PR heads/check contracts and agent/CI proofs affect this review's freshness. Evidence is frozen in the request; new unrelated evidence or PRs do not silently join its scope. Reviewer approval does not complete the card or auto-check parent criteria. Required stages must be accepted at the current version before whole-card completion. If a required stage can no longer pass (its selected item was deleted or split away, or its PR closed unmerged), ask the stage reviewer or project owner to waive it on the web; agents cannot waive.

If a whole-card submission was made for just this stage, add `convertSubmissionId` from task context. Only its original submitting token, designated reviewer or project owner can convert it. This atomically preserves the old history, restores development, and creates the stage request without moving or weakening checklist requirements. Do not convert a production card unless requested.

To resubmit changed/returned work, use a plan with `action: "resubmit"`, the existing `id`, the `revision` from `task review`, and a fresh `evidence` array. Selection and reviewer stay fixed. Read the current scope and verify it before resubmitting. Reviewers can use web/mini; CLI 0.10.0 also lets authorized Agent Tokens approve. Current members and their write-scoped Agents may also request changes. Only a human stage reviewer or project owner may waive a stage.

## Approve delivery from CLI (0.10.0)

An active `task:write` Agent may explicitly approve whole or stage submissions in **all** project modes, including `supervised`, when its sponsor is a current project member. This supports a person directing their Agent through CLI; the server does not enforce who directed it, so follow the approval rules in the skill: approve only when a person asked you to, and in a supervised project only on your user's explicit instruction. The Agent identity, exact credential, member authority and verification result are recorded; it does not impersonate a browser session. The same Agent may execute an authorized member’s explicit approval even if it submitted the work. Automatic acceptance and automatic review routing still follow project settings. Waiting alone is not authorization to approve; verify the requested delivery before issuing the command.

```sh
# Whole-card approval, after inspecting task context and verifying the delivery
kanby task approve KANBY-143 --note "Verified the submitted release" --evidence "test report URL" --json

# One stage only; the whole card continues development
kanby task approve KANBY-143 --review <stage-id> --note "Verified batch C at dev SHA ..." --json

# Pin the exact version reviewed by an earlier operation
kanby task approve KANBY-143 --revision <task-updatedAt> --submission <submission-id> --note "Verified this exact delivery"
kanby task approve KANBY-143 --review <stage-id> --revision <stage-revision> --note "Verified this exact stage"
```

Without pins, CLI reads the current task/request once and sends those explicit versions. It never retries a revision conflict with a newer version. A stage `--plan` can also use `{"action":"approve","id":"<stage-id>","revision":1,"note":"verified scope/version/result"}`. Stage approval evidence belongs in its note; whole approval supports repeatable `--evidence`.

### Accept a changed delivery (CLI 0.14.0)

When required PRs, evidence, attachments or checks changed after submission, the delivery is `stale` and a plain approve stops with exit code 3 without approving. `kanby task context <ref>` lists the changes. If the linked Issue that triggered submission was reopened or unlinked, ask the submitter for a new submission. When context shows `--current-version <v>`, verify the changed work before running:

```bash
kanby task approve KANBY-143 --current-version <v> --note "Checked the added PR #941; accepted as it is now" --json
```

The server refuses if the delivery changed again or was resubmitted after you read that version. Read the context and verify the latest delivery. The approval records that the current version was accepted and lists the changes.

Approving does not check unchecked criteria, rewrite reviewer assignments, silently accept a stale delivery, or close incomplete children/required stages. Plain `update --status shipped` remains rejected; use the approval command. Tokens cannot gain another member's reviewer role by changing CLI arguments. Explicit whole-delivery return uses the same reviewer authority. Existing archive/withdraw, reopening and stage-waiver rules are preserved.

## Related work (CLI 0.19)

Use one independent card for a fix with its own review. It can fix a shipped child and refer to several other batches. Inspect `task list` before creating. The following examples assume an existing KANBY-157 and use KANBY-196 as the example result of creation. Replace it with the returned ref.

```sh
kanby task create "Correct CLI guidance" --type bug --priority P1 --fixes KANBY-157 --json
kanby task relate KANBY-196 --related KANBY-159
kanby task context KANBY-196 --json
kanby task classify KANBY-196 --priority P2
kanby task relate KANBY-196 --related KANBY-159 --remove
```

Use `--type task|feature|bug|improvement` and `--priority P0|P1|P2|P3|none`. Only set values the project has established. Choose one initial link, then add others with `relate`. Fixes are directed from the fix to its source and are managed only on the fixing card; on the fixed card, `relation_direction` names the card to use. Related links work in either direction. Remove a link before changing its meaning. A link does not reopen a card, create a subtask or block acceptance. Use `task depend` for a real wait.

In CLI 0.20, deploy the matching API before upgrading the CLI. Retry the same `task classify` command with the same `--idempotency-key`. Use a new key for a new edit. To remove a fix, run `task relate <fix> --fixes <source> --remove` on the fixing card.

`task.relatedContext` in `context --json` summarizes up to 24 linked cards and immediate feature parents with up to three recent PRs each. On a parent, `via` lists the child refs and link directions. `task.relatedQuality` counts unique outstanding work across the full set, including cards beyond the excerpt limit. Verify current details on the referenced card when needed. With an older server, inspect the returned task before retrying creation.

## Record a release (CLI 0.22)

After deploying, run `kanby deploy record --env production [--commit <rev>] [--repo owner/name]` in the repository with the project's Agent Token. It marks the merged PRs on the project's cards that the deployed commit contains as live, so their cards show "已上线 <commit>" instead of "待上线". `kanby deploy pending --env production` lists merged PRs not yet live. Recording a release does not submit or approve a card; submit for acceptance after the change is live. In `task context`, a PR line shows `live <commit>` or `not live yet`.
