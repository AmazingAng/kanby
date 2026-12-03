# Kanby Agent API

The v1 API uses a project-scoped Agent Token:

```http
Authorization: Bearer kby_...
```

Every current project member can create Agent Tokens in Settings. A member sees and
revokes only their own tokens, while the project owner can administer every token in
the project. Kanby labels each token as `<github-login>_<token-name>` using the
authenticated GitHub identity, so clients cannot spoof the owner shown in the UI.

Each member can have at most 10 active, unexpired tokens in a project. Kanby stores
only the SHA-256 digest and displays the plaintext token once, immediately after
creation. Removing a member from the project immediately invalidates that member's
tokens.

## Endpoints

- `GET /api/v1/projects` — return the token's project.
- `GET /api/v1/tasks?status=ideas` — list tasks.
- `GET /api/v1/tasks?id=<ref>` — task detail, current claim, recent agent updates, `turn` (whose turn it is: a member or a member's agent, `reason`, `note`, `since`), `thread` (the 30 most recent conversation entries: comments, handoffs, progress, acceptance) and `unread` (conversation entries written by others after this token's read cursor, oldest first, `unreadLimit` 1–50, default 20). The cursor is a stable `(createdAt, eventId)` position and advances only to the newest entry actually returned, so read again while `unreadHasMore` is true. Add `&markRead=0` to peek and page with `&after=<unreadNextCursor>`; page older thread entries with `&threadCursor=<threadNextCursor>` (`threadLimit` 1–50, default 30).
- `GET /api/v1/next` — one actionable `recommendation` (or null), up to five distinct `alternatives`, and an `emptyReason` when nothing is actionable. Each choice includes its task, reason, next action and a read command. Agent-directed mentions and turns rank first, existing claims next, available work last. Ties use earliest due date, then longest wait. Looking does not claim a task or advance its read cursor. The response also retains the agent's inbox: `turns` (cards whose turn is this token, any agent of its member, or the member personally), `mentions` (open @mentions of the member, of this token, or of the member's agents in general) and `reviews` (stage reviews whose reviewer is the member), oldest first, each with `waitingMs` and `unreadCount`. The designated reviewer receives the reminder. Any current member or their write-scoped Agent may explicitly decide the review. Read-only.
- `POST /api/v1/tasks` — create a task with `title`, optional `status`, `note`, and `due`. `due` is an optional `YYYY-MM-DD` calendar date stored with the initial task insert; omit it or pass an empty string for no deadline. Invalid dates, datetime strings, and non-string values return HTTP 400 `invalid_due` before a task is created.
- `PATCH /api/v1/tasks` — mutate a task with `action`:
  - Work: `claim`, `heartbeat`, `release`, `progress`, `update`, `split`, `link`, `issue.route`, `checklist.*` (below).
  - Conversation: `comment` takes `body` (≤2000 characters). `@login` addresses the member; `@login/agent` addresses any agent of that member and `@login/<agent name>` one specific token (a name matching no single active token falls back to any agent of that member). Each creates an open mention and a notification. A comment answers only the mentions addressed to its author: a member's reply closes mentions of that member, an agent's reply closes mentions of that token or of its member's agents in general. A comment never changes whose turn it is.
  - `handoff` takes `to` (`@login`, `@login/agent`, `@login/<agent name>`, `owner` = this token's own member, `self`, or `none`), `reason` (`developing`, `awaiting_decision`, `blocked`, `awaiting_review`), optional `note` (≤2000) and `release` (default `true`: also release this token's claim). A handoff is refused while a submission is awaiting acceptance; the acceptor decides it first.
  - When a handoff to another member triggers a notification, Kanby sends the initiating member (the sponsor for an Agent) a private receipt and records the outcome in the card activity. A receipt confirms personal delivery only after a personal provider accepts the message. It can also report group-only delivery, suppression, a cancelled retry, or an unconfirmed or failed send. A provider acknowledgement does not establish that the recipient opened the message. Sender retries are independent of the recipient notification.
  - Delivery: `evidence.add` takes `evidence` (one result or URL); it is part of the delivery snapshot, so adding it while a submission awaits acceptance makes that submission stale and the submitter must submit again. `submit` takes optional `to` (`owner` = the task owner, or `@login`; default: the pending acceptor, then the card's reviewer, then the task owner), `note` (≤2000) and `evidence` (array). It requires every `agent` and `ci` checklist item to be checked with evidence, and some evidence, an attachment or a required PR with a known head. It moves the card to `building`, gives the turn to the acceptor with `awaiting_acceptance` and releases the claim. Only the submitting token can resubmit a pending submission, unless that token was revoked or expired (then another token of the same member may); the acceptor can be changed only if the previous one left the project.
  - Forbidden to agents: `complete` returns 410 `complete_removed` (use `submit`); `archive` returns 403 `requires_human_archive`; setting `status` to or from `shipped` returns 403 `requires_human_acceptance`. Use explicit approval or return to decide a submitted delivery. Reordering and restoring require a human.
  - Claims guard code work only: `update`, `split`, `link`, `submit` and `checklist.*` return `409 claimed_by_another_agent` while another token holds the claim; `progress`, `comment`, `handoff`, `evidence.add` and attachment uploads do not. Revoking a token deletes its claims.
  - An `update` may send ordered `ownerIds` with 1–3 current project-member IDs; legacy `ownerId` remains supported. `split` accepts `titles` with 1–20 child titles and is idempotent when the request supplies an `Idempotency-Key`.
- `GET|POST /api/v1/reviews` — list or create stage reviews and resubmit them (`kanby task review …`). Agents may create and resubmit stages. Current members and their write-scoped Agents may approve or request changes. Only the designated human reviewer or a project owner may waive a stage.
- When a human returns a delivery (`submission.changes_requested`), the turn goes back to the submitting token, or to its member if that token is no longer valid, with reason `developing` and the return reason as the turn note. Submission events (`submission.submitted`, `.changes_requested`, `.accepted`, `.stale`) appear in `thread` and `unread`.

- `POST /api/v1/attachments` — upload a task attachment (`task:write`). Send
  `multipart/form-data` with `task` (task ref or ID in the token's project) and
  `file`, plus `Content-Length`. Files must be non-empty, at most 10 MB, with a
  name of at most 240 characters; a task holds at most 10 attachments
  (`409 attachment_limit`). Archived or unknown tasks return `404`. Uploads are
  accepted while another Agent Token holds the claim (review evidence).
  An optional `Idempotency-Key` replays the original `201` response for an
  identical retry (same task, name, type and content digest). Success records an
  `agent.attached` activity event and returns `{ id, name, contentType, size,
createdAt, url }`.
- `GET /api/v1/attachments?task=<ref>` — list a task's attachments (`task:read`).
- `GET /api/v1/attachments?id=<attachment-id>` — download an attachment from the
  token's project (`task:read`). Other projects' attachments return `404`.
  Agent Tokens cannot delete attachments; the browser routes under
  `/api/attachments` remain session-only and same-origin.

Task JSON includes ordered `owners` for every assignee and retains `owner` as the first assignee for compatibility. Human-readable CLI task output lists every assignee login.

Task reads include an ordered `acceptanceCriteria` array. Each item contains
`id`, `body`, `completed`, `position`, `createdAt`, and `updatedAt`. The CLI
renders it as a Markdown-style `[ ]` / `[x]` checklist in `task get`; JSON mode
preserves the structured array.

Checklist mutations use `PATCH /api/v1/tasks` with `id` and `action`:
`checklist.add` takes `body`; `checklist.edit` takes `criterionId` and `body`;
`checklist.check`, `checklist.uncheck`, and `checklist.remove` take `criterionId`.
An item's `verifier` decides who may check it: `agent` items only by an agent
with evidence, `ci` items only by CI, `human` items only by a current project member. Untyped legacy items can be
checked by anyone. Read the current items, verify each criterion, check it, and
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
