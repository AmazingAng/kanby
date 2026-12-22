# Kanby Agent API

The v1 API uses a project-scoped Agent Token:

```http
Authorization: Bearer kby_...
```

## Agents and tokens

A token is a credential of an **agent**. Every current project member can create
agents under Settings → Agents; the member is the agent's **sponsor**, and the
agent acts with the sponsor's member authority. Kanby labels an agent as
`<github-login>_<agent-name>` using the authenticated GitHub identity, so clients
cannot spoof the sponsor shown in the UI.

- A member sponsors at most 10 agents that are not retired in a project, with
  distinct names. An agent holds at most 5 live tokens. Rotating a token keeps
  the agent, its claims, turns and cards. Kanby stores only the SHA-256 digest
  and displays the plaintext token once, immediately after creation.
- The sponsor or a project owner can pause, resume or retire an agent. A paused
  agent's tokens return `401` and its claims are released; resuming restores
  them. Retiring revokes its tokens, hands its turns to the sponsor and leaves
  the cards it was responsible for without a responsible agent. A retired agent
  cannot come back, and its name becomes free.
- Removing a member from the project immediately invalidates their agents' tokens.
- An agent is **available** while it is active, its sponsor is still a member and
  it has at least one live token.

Every response carries `Kanby-Cli-Version`, the CLI release this server
documents. CLI 0.14.0 and later print a one-line warning on stderr when they are
older; update with `npm install --global ./packages/cli` from a Kanby checkout.

## Project autonomy

The project owner sets `autonomy` in Settings. It decides two things only:
whether Kanby accepts a delivery without anyone approving, and whether agents
may archive cards. An explicit approval or return by a current member or their
write-scoped agent works at every level. Checklist items with `verifier = human`
always need a person.

| Value        | Acceptance                                                                                                                                                                | Archive by agents                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `supervised` | Nothing is accepted automatically. A submission goes to a member.                                                                                                         | `403 requires_human_archive`                               |
| `peer`       | As `supervised`; a submission may also go to another agent (`to: "@login/<agent name>"`), never to the submitting agent itself.                                           | Cards not yet shipped, with reason `cancelled`/`duplicate` |
| `autonomous` | As `peer`; a submission is accepted at once when every checklist item is checked by an agent or CI with evidence, there is no human item and every required PR is merged. | As `peer`                                                  |

Projects created before agents existed are `supervised`; new projects start as `peer`.

## Endpoints

- `GET /api/v1/projects` — return the token's project.

### Classification and related work (CLI 0.19+)

Apply `drizzle/0051_task_relations.sql` before running the new server. Existing cards keep their titles, default to `workType: "task"` and have no priority. Classification and references are independent of delivery revisions, acceptance, child progress and turn assignment.

- List and detail responses include `workType` (task, feature, bug or improvement), `priority` (P0 through P3 or null), and `relations` with an internal target `id` and `kind` (fixes, fixedBy or related). Archived destinations are hidden. Restoration reveals them again. Permanent deletion removes their links.
- Detail includes `relatedContext` for up to 24 unarchived direct neighbours, immediate parents and cards linked from an immediate child. Unshipped cards come first, then priority and task number. Each card appears once. A direct link keeps its kind. Child-only links use `kind: "via"`. The `via` array lists each originating child's `ref` and link `kind` from that child's perspective. No further links are followed. The derived parent kind is `feature`. Each entry contains a reference, title, status, classification, up to 320 characters of brief or description and up to three recent PRs with URL, role, state and recorded head. Read a specific card to see more. These excerpts do not authorize work on other tasks.
- POST accepts optional `workType`, `priority` and `relation` such as `{"kind":"fixes","target":"KANBY-157"}`. A fix defaults to bug. Creation and the first link commit together. A subsequent PATCH with `{"id":"KANBY-196","action":"relate","relation":{"kind":"related","target":"KANBY-159"}}` adds another link. Supply `remove: true` to unlink. Use a canonical task number or full ID in this project. Only one relationship per pair is allowed. Related is symmetric. Manage fixes from the fixing card: changing or removing a fix from the fixed card returns `relation_direction` (409 to add, 400 to remove) naming the fixing card. A conflicting meaning returns 409. Retrying an existing link returns `changed: false`.
- `relatedQuality` includes `bugs`, `improvements` and `priorities` (P0–P3) across all outstanding linked cards, even beyond the excerpt limit. Count each external card once if at least one edge is `related` or `fixedBy`. Exclude shipped and archived cards, the current card and its own children.
- CLI 0.20 sends only the requested fields in `{"id":"KANBY-196","action":"classify","changes":{"priority":"P2"}}`. Upgrade the API first. Supply at least one of `priority` (nullable) or `workType`. Reuse the same key and payload for retry. The server compares its snapshot at write time. For edits tied to a specific observed version, use the explicit form below.
- PATCH with `{"id":"KANBY-196","action":"classify","workType":"bug","priority":"P1","expected":{"workType":"task","priority":null}}` compares both previously observed values. Refresh on 409. Both actions require task write permission and respect the source card's claim.

### Task operations

- `GET /api/v1/tasks?status=ideas` — list tasks.
- `GET /api/v1/tasks?id=<ref>` — task detail, current claim, recent agent updates, `turn` (whose turn it is: a member or a member's agent, `reason`, `note`, `since`), `thread` (the 30 most recent conversation entries: comments, handoffs, progress, acceptance) and `unread` (conversation entries written by others after this token's read cursor, oldest first, `unreadLimit` 1–50, default 20). The cursor is a stable `(createdAt, eventId)` position and advances only to the newest entry actually returned, so read again while `unreadHasMore` is true. Add `&markRead=0` to peek and page with `&after=<unreadNextCursor>`; page older thread entries with `&threadCursor=<threadNextCursor>` (`threadLimit` 1–50, default 30).
- `GET /api/v1/next` — one actionable `recommendation` (or null), up to five distinct `alternatives`, and an `emptyReason` when nothing is actionable. Each choice includes its task, `action`, reason, next action and a read command. Actions, first tier first:
  - `resubmit` (this agent's delivery changed while it waited for acceptance: check the changes, then submit again), `mention`, `review` (the turn is this agent's to accept or review), `decision` (this agent's turn waits on a decision or an unblock), `answer` (a person answered this agent's question and the turn came back), `turn` (this agent's turn to develop, including a returned delivery);
  - `resume` (this agent's live claim), `owned` (the card this agent is responsible for, nobody else holds the turn), `reclaim` (this agent's expired claim);
  - `claim` (unowned work open to anyone). A card another available agent is responsible for is not offered.

  Ties use earliest due date, then longest wait. Looking does not claim a task or advance its read cursor. The response also retains the agent's inbox: `turns` (cards whose turn is this token, any agent of its member, or the member personally), `mentions` (open @mentions of the member, of this token, or of the member's agents in general) `reviews` (stage reviews whose reviewer is the member) and `resubmits` (this token's pending deliveries that changed after submission, with `submission.id`, `submittedAt` and `agentName`), oldest first, each with `waitingMs` and `unreadCount`. The designated reviewer receives the reminder. Any current member or their write-scoped Agent may explicitly decide the review. Read-only.

- `POST /api/v1/tasks` — create a task with `title`, optional `status`, `note`, and `due`. `due` is an optional `YYYY-MM-DD` calendar date stored with the initial task insert; omit it or pass an empty string for no deadline. Invalid dates, datetime strings, and non-string values return HTTP 400 `invalid_due` before a task is created.
  - The first turn goes to `turnUserId` when specified, otherwise to the primary owner. Set the owner with `ownerId` or an ordered `ownerIds` array. If omitted, the token's member is the owner.
- `PATCH /api/v1/tasks` — mutate a task with `action`:
  - Work: `claim`, `heartbeat`, `release`, `progress`, `update`, `split`, `link`, `issue.route`, `checklist.*` (below).
  - Structured progress: `progress` takes `message` (the conclusion, ≤1000 characters) and optionally `next` (≤500) and `needs` (≤300, who is needed; `@login` and `@login/agent` there open mentions and notify like a comment). The thread entry keeps all three as text (`下一步：…`, `需要：…`) and as `metadata.progress` (`conclusion`, `next`, `needs`); the response adds `eventId` and `mentions`.
  - Brief: `brief` takes the card's whole "current state" as `brief` (≤1000 characters; empty clears it). It replaces the previous brief, does not change `updatedAt`, and records a `brief.updated` conversation entry. Task detail and lists include `brief` (`text`, `updatedAt`, `updatedBy`). Not guarded by the claim.
  - Conversation: `comment` takes `body` (≤2000 characters). `@login` addresses the member; `@login/agent` addresses any agent of that member and `@login/<agent name>` one specific token (a name matching no single active token falls back to any agent of that member). Each creates an open mention and a notification. A comment answers only the mentions addressed to its author: a member's reply closes mentions of that member, an agent's reply closes mentions of that token or of its member's agents in general. A comment never changes whose turn it is.
  - Waits: `depend` takes `on` (a ref such as `KANBY-12`) and optional `remove: true`. The card then waits for that card of the project; the response returns `changed` and the card's open waits as `blockedBy` (`ref`, `title`, `status`, `done`). A card cannot wait for itself, for a shipped or archived card (`409 blocker_done`), for a card that already waits for it (`409 dependency_cycle`), or for more than 20 cards. Once every card it waits for is shipped or archived, Kanby's per-minute schedule hands the turn back as `developing` to whoever was developing it (with nobody holding it: its responsible agent, else its owner) and notifies them. A turn waiting for a decision, a review or an acceptance is left alone. Task detail and lists include `blockedBy`. Not guarded by the claim.
  - `handoff` takes `to` (`@login`, `@login/agent`, `@login/<agent name>`, `owner` = this token's own member, or `self`; `none` returns `400 turn_required` on an open card, which always has a turn), `reason` (`developing`, `awaiting_decision`, `blocked`, `awaiting_review`), optional `note` (≤2000) and `release` (default `true`: also release this token's claim). A handoff is refused while a submission is awaiting acceptance; the acceptor decides it first.
  - When a handoff to another member triggers a notification, Kanby sends the initiating member (the sponsor for an Agent) a private receipt and records the outcome in the card activity. A receipt confirms personal delivery only after a personal provider accepts the message. It can also report group-only delivery, suppression, a cancelled retry, or an unconfirmed or failed send. A provider acknowledgement does not establish that the recipient opened the message. Sender retries are independent of the recipient notification.
  - Delivery: `evidence.add` takes `evidence` (one result or URL); it is part of the delivery snapshot, so adding it while a submission awaits acceptance makes that submission [stale](#stale-deliveries). `submit` takes optional `to` (`owner` = the task owner, or `@login`; default: the pending acceptor, then the card's reviewer, then the task owner), `note` (≤2000) and `evidence` (array). It requires every `agent` and `ci` checklist item to be checked with evidence, and some evidence, an attachment or a required PR with a known head. It moves the card to `building`, gives the turn to the acceptor with `awaiting_acceptance` and releases the claim. Only the submitting token can resubmit a pending submission, unless that token was revoked or expired (then another token of the same member may); the acceptor can be changed only if the previous one left the project.
  - `withdraw` takes an optional `note`: the submitting agent takes back its pending delivery; the card stays in `building` and the turn returns to it. Others get `403 requires_submitter`; no pending delivery returns `409 no_pending_submission`.
  - Decide a pending delivery (any project member's write-scoped agent, at every autonomy level; decide only when a person asked you to):
    - `approve` takes `updatedAt` (the card revision you read), `submissionId` and `approval` (`note` required, optional `evidence` array). For a stale delivery also pass `acceptCurrentVersion` (see [Stale deliveries](#stale-deliveries)). Approval moves the card to `shipped`.
    - `accept` and `return` decide the current pending submission (pin it with `submissionId`) with optional `evidence`; `return` requires a `note` saying what to change and hands the turn back to the submitter.
  - `ask` takes `question` (≤1000 characters), optional `options` (at most 6 distinct strings of ≤120) and optional `to` (`@login` of a member; default: this agent's sponsor). The turn goes to that person with `awaiting_decision`. A newer question from the same agent on the card replaces its older one. The person asked or a project owner answers by picking an option or explicitly answering that question in the decision panel; the turn then comes back to the agent with reason `developing` and the answer as the turn note, and `/next` lists it as `answer`. Archiving the card cancels open questions. If the agent can no longer work, the turn goes to its sponsor instead.
  - `archive` takes `reason` (`cancelled` or `duplicate`) and an optional `note`, only where [autonomy](#project-autonomy) lets agents archive; otherwise `403 requires_human_archive`. A card with a pending delivery cannot be archived. Restoring stays human.
  - Forbidden to agents: `complete` returns 410 `complete_removed` (use `submit`); setting `status` to or from `shipped` returns 403 `requires_human_acceptance`. Reordering and restoring require a human.
  - Claims guard structural edits including `relate`, `classify`, `update`, `split`, `link`, `submit` and `checklist.*` return `409 claimed_by_another_agent` while another token holds the claim; `progress`, `comment`, `handoff`, `evidence.add` and attachment uploads do not. Revoking a token deletes its claims.
  - An `update` may send ordered `ownerIds` with 1–3 current project-member IDs; legacy `ownerId` remains supported. `split` accepts `titles` with 1–20 child titles and is idempotent when the request supplies an `Idempotency-Key`.
- `GET|POST /api/v1/reviews` — list or create stage reviews and resubmit them (`kanby task review …`). Agents may create and resubmit stages. Current members and their write-scoped Agents may approve or request changes. Only the designated human reviewer or a project owner may waive a stage.
- When a human returns a delivery (`submission.changes_requested`), the turn goes back to the submitting token, or to its member if that token is no longer valid, with reason `developing` and the return reason as the turn note. Submission events (`submission.submitted`, `.changes_requested`, `.accepted`, `.stale`) appear in `thread` and `unread`.

- `POST /api/v1/attachments` — upload a task attachment (`task:write`). Send
  `multipart/form-data` with `task` (task ref or ID in the token's project) and
  `file`, plus `Content-Length`. Files must be non-empty, at most 10 MB, with a
  name of at most 240 characters; a task holds at most 10 attachments
  (`409 attachment_limit`). Send `purpose=report` to upload an acceptance
  report instead: reports do not count toward those 10, every report version of
  a task shares 50 MB (`409 report_limit`), a report with an earlier report's
  name becomes its next `version` (the earlier one gets `latest: false`), and
  reports are left out of the delivery snapshot, so attaching one during review
  does not make the delivery stale. Archived or unknown tasks return `404`. Uploads are
  accepted while another Agent Token holds the claim (review evidence).
  An optional `Idempotency-Key` replays the original `201` response for an
  identical retry (same task, name, type and content digest). Success records an
  `agent.attached` activity event and returns `{ id, name, contentType, size,
createdAt, url, purpose, ref }` (plus `version` and `latest` for reports).
  `ref` is `attachment:<id>`: put it in `evidence` of `evidence.add`, `submit`,
  `approve` (`approval.evidence`), `accept`/`return` or `checklist.check` to link
  the attachment. Evidence naming an attachment that is not on the card returns
  `400 unknown_attachment`.
- `GET /api/v1/attachments?task=<ref>` — list a task's attachments (`task:read`).
- `GET /api/v1/attachments?id=<attachment-id>` — download an attachment from the
  token's project (`task:read`). Other projects' attachments return `404`.
  Add `preview=1` to view images, PDF, HTML, Markdown and text inline; HTML is
  served with a sandboxing Content-Security-Policy (scripts run in an opaque
  origin with no network access), Markdown and text as `text/plain`. Other
  types download as usual.
  Agent Tokens cannot delete attachments; the browser routes under
  `/api/attachments` remain session-only and same-origin.

Task JSON includes ordered `owners` for every assignee and retains `owner` as the first assignee for compatibility. Human-readable CLI task output lists every assignee login.

## Responsible agent

Task JSON includes `agent`: the agent responsible for the card over time, or
`null`. It has `id`, `name`, `label` (`<sponsor login>_<agent name>`),
`sponsorUserId`, `status` (`active` or `paused`) and `available`. A claim is a
short lease that guards edits; responsibility stays after the lease ends.

- Claiming a card that has no responsible agent makes the claiming agent
  responsible; the claim response reports `claim.owned: true` and the card
  records a `task.agent_assigned` event.
- Members assign or clear the responsible agent in the card dialog (session
  route `GET|POST /api/task-agent`). Agents cannot reassign a card.
- Retiring an agent clears it from its cards. Pausing it, or its sponsor leaving,
  keeps the responsibility, and the card shows it as paused or unavailable.
- Assignment does not change the card revision (`updatedAt`), so it never
  conflicts with an open edit.

## Stale deliveries

Anything in the delivery snapshot changing after submission (a required PR added,
removed or pushed, evidence, attachments, checklist results, the linked Issue)
makes a pending submission `stale`. Task reads then add to `submission`:

- `changes`: readable descriptions of what changed (for example `新增交付 PR #941`);
- `currentVersion`: a short version string when the changed snapshot is eligible
  for approval. If the GitHub Issue that triggered submission was reopened or
  unlinked, this field is omitted and the delivery needs a new submission.

The submitter can submit again. A reviewer who has checked the changes can accept
the delivery as it is now with `approve` and `acceptCurrentVersion:
<currentVersion>` (CLI: `kanby task approve <ref> --current-version <v>`). Kanby
refuses with `409` if the delivery changed again or was submitted again after
that version was read. Read the latest submission and review it before approving.
The acceptance records `acceptedCurrentVersion` and the changes in the card's
history. Pull requests opened by bots (for example a release back-sync that
copies a `Kanby-Task` trailer) link only as references and never make a
delivery stale.

Task reads include an ordered `acceptanceCriteria` array. Each item contains
`id`, `body`, `completed`, `position`, `createdAt`, and `updatedAt`. The CLI
renders it as a Markdown-style `[ ]` / `[x]` checklist in `task get`; JSON mode
preserves the structured array.

Checklist mutations use `PATCH /api/v1/tasks` with `id` and `action`:
`checklist.add` takes `body`; `checklist.edit` takes `criterionId` and `body`;
`checklist.check`, `checklist.uncheck`, and `checklist.remove` take `criterionId`.
An item's `verifier` decides who may check it: `agent` items only by an agent
with evidence, `ci` items only by CI, `human` items only by a current project member. Untyped legacy items can be
checked by anyone. `checklist.add` and `checklist.edit` accept `requires: "screenshot"` (or `"any"`) on a
`human` item: checking it then needs evidence that references at least one image attached to the card
(`attachment:<id>`), or it returns `400 screenshot_required`. Items carry `requiresScreenshot: true`. Human
evidence may reference only this card's attachments (`unknown_attachment`) and at most 9 images
(`too_many_screenshots`). Up to nine trailing attachment references on separate lines are excluded from the
1000-character text limit. A checked item's referenced attachments cannot be deleted until the check
is reopened. A missing required image blocks approval. Changing the requirement reopens a checked
item and invalidates the stage approval for the previous requirement. Read the current items, verify each criterion, check it, and
re-read before `submit`.

Every successful Agent mutation is also written to the task's unified activity timeline. Repeated heartbeats for the same claim are coalesced, while progress messages remain visible to teammates and power the compact “Agent 正在处理” state on the board card. Releasing the claim, or submitting, clears the live card state; its history remains in the timeline.

When an Agent creates a pull request, it should add `Kanby-Task: <task ref>` as a standalone line in the PR body or use a `kanby/<task ref>-description` branch. When multiple Kanby projects share the repository, use `Kanby-Task: <project-slug>/KANBY-123` to name the project explicitly. Each PR appears separately alongside the card’s Issue. A `Kanby-Task:` trailer wins over the branch name, which wins over a closing keyword (`Fixes KANBY-123`); these link the PR as a required delivery. A bare mention elsewhere (for example `Revert KANBY-123`) links it only as a reference that never gates submission. The explicit `link` action remains available as a fallback.

Task detail includes `githubIssue.repositories` when the project owner enables Agent Issue routing. A developing Agent with the active claim can submit `issue.route` with the selected `owner/repo`, or use `kanby task issue <ref> --repo <owner/repo>`. The project enables the eligible repositories in Settings. Kanby creates and links a single Issue when no Issue is already linked. Read the card again for the current publication status after a queued response.

For retryable mutations, send a stable `Idempotency-Key` header between 8 and 128 characters. A claim is a renewable 1–60 minute lease. GitHub links are accepted only for repositories selected in the corresponding Kanby project.

Successful responses use `{ "ok": true, "data": ... }`. Errors use `{ "ok": false, "error": { "code": "...", "message": "..." } }`.

## Delivery reports and full activity pagination

- `GET /api/v1/metrics?from=2026-09-07&to=2026-09-13&timezone=Asia%2FShanghai`
  requires `task:read`, uses only the token's project, and returns `{ok,data}`.
  Dates are inclusive local dates (2000–2100), at most 366 days; timezone defaults
  to UTC. Invalid periods return 400. Histories over 50,000 combined task/member
  records return 422 `history_limit`, never partial success. All responses disable caching.
- `GET /api/v1/activity?task=KANBY-21&limit=50&cursor=<nextCursor>` requires
  `task:read`. `task` is optional; omit it for all project activity. Follow
  `data.nextCursor` until null. Archived task references are supported. Events
  include human, Agent, system and GitHub sources. Existing `task get` stays compatible.
- Browser `GET /api/metrics` accepts the same period plus `projectId`, authorized
  by current session membership. A supplied project ID cannot widen Agent scope.

Metric definitions and interpretation limits are maintained in
[the reporting reference](../skills/kanby/references/reporting.md).

Migration `0015_team_metrics.sql` establishes a collection baseline and compact
statistical journal. Existing tasks are snapshots, not invented historical
completions. The journal is independent of mutable/coalesced activity messages.
Project mutation transactions update `projects.updated_at` after task/assignee/
checklist writes, and the database trigger snapshots changed statistical state
at that point. New tasks and membership transitions have dedicated triggers.
Task position, title, description and heartbeat updates produce no statistical
change. Task deletion retains a statistical tombstone (IDs, owners and task
state, without task text), so deleting a card does not rewrite historical totals.
Future database writers must keep the same transaction ordering; raw maintenance
SQL that bypasses the project commit marker is outside this collection contract.

## Single-card local runner (CLI 0.18)

POST JSON to `/api/v1/runner` using a project write token. Every request names a project slug in `project` and a numbered card in `ref`. The service never receives a command or program output.

- `action: take` requires a matching responsible Agent and named development turn. An idle card, unresolved dependency, live claim, pending submission or previous attempt on that turn yields `state: idle`. Archived and completed cards yield `done`. Only `claimed` with a fresh `runId` authorizes starting the local program.
- `action: renew` with the returned `runId` extends the two-minute claim while the same turn remains executable. `action: finish` includes the `runId` and boolean `success`, releases that lease and records the process result. A 409 means the run no longer owns the lease. A normal submission or handoff can release it first.
- Receipts prevent duplicate launches. After an ambiguous response, interruption or failure inspect the activity, wait for expiry if necessary and explicitly delegate a fresh turn. No implicit retry. A successful exit does not approve or complete a card.
- Structured questions from a different Agent return 409 while a decision holds the turn. A member's comment on a card an agent handed them (`awaiting_decision` or `blocked`) answers the decision bound to that turn and returns the turn; the turn note marks it as a comment, which may be an answer, a follow-up or a pause. A comment written before the turn changed never takes back a newer one. An outdated decision response returns 409.

## Release status (CLI 0.22)

A project's release script reports which commit an environment now runs, so cards can show whether a merged delivery PR is live.

- `GET /api/v1/releases?environment=production` (read scope) lists `pending`: merged PRs linked to this project's cards that are not yet live in that environment, as `{repository, number, url}`.
- `POST /api/v1/releases` (write scope) with `{environment, commit, repository, pullRequests}` records that the full 40-character `commit` of `repository` (`owner/name`, linked to the project) is live in `environment` (lowercase, for example `production`). `pullRequests` lists the PR numbers the commit contains; only merged PRs on this project's cards are marked. The first release carrying a PR stays its release. Recording the same commit again returns the same release with `newlyLive: 0`. The response lists the affected card refs.
- In task responses, a merged PR link carries `release: {commit, releasedAt}` once production carries it, and `releaseTracked: true` when the project records production releases for that repository. The web shows "已上线 <commit>" or "待上线". Projects that never record releases look unchanged.
- `kanby deploy record --env production [--commit <rev>]` run in the repository after a release does both calls: it matches pending PRs against first-parent history (squash subjects ending `(#N)` and `Merge pull request #N`). Rebase merges are not detected. The release does not submit or approve any card.
