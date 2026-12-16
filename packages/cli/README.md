# Kanby CLI + Codex Skill

Use Kanby from a terminal, CI job, or coding agent. The CLI and Kanby coding-agent skill are maintained in the Kanby monorepo so application API changes, CLI behavior, and integration tests ship together.

## Install the CLI

From a Kanby repository checkout:

```bash
npm install
npm install --global ./packages/cli
```

Create a project Agent Token in **Kanby → Settings → CLI 与 Coding Agent**. For agents and CI, expose it through the environment:

```bash
export KANBY_TOKEN="kby_..."
kanby auth status
```

CLI 0.4.1+ defaults to `https://kanby.dev`. Server selection uses `KANBY_URL`, then the saved CLI config URL, then this default. Keep `KANBY_URL` set to your own origin for a self-hosted instance. Run `kanby --help` for all commands and add `--json` for machine-readable output.

To store a validated token in the local CLI config instead, run `kanby auth login` and paste the token at the hidden prompt, or pipe it in with `--token-stdin` (`printf '%s\n' "$TOKEN" | kanby auth login --token-stdin`; it reads one line and gives up after 10 seconds). `KANBY_TOKEN` also works. `--token <TOKEN>` still works but prints a warning, because it exposes the token in shell history and process lists. Kanby writes the config with user-only permissions.

Since CLI 0.8.1, saved tokens are stored per server origin. A saved token is only sent to the origin it was saved for: setting `KANBY_URL` to another origin never reuses it (use `KANBY_TOKEN`, or run `kanby auth login --url <origin>` for that server). Configs written by older versions (a single `token` + `url`) are read as a token for that URL only.

To move an existing official-service configuration to the new domain, run `kanby auth login --url https://kanby.dev` and provide the token. This validates access before saving the new URL. Existing valid project tokens continue to work after the migration; they are not tied to the hostname. The previous native address (`https://kanby.0xaa.workers.dev`) is disabled and returns 404. If your environment or saved config still selects it, update that setting; upgrading the CLI alone does not override an explicit URL.

## Install the skill

```bash
npx skills add https://github.com/AmazingAng/kanby --skill kanby
```

The skill guides coding agents through listing work, claiming a task, reporting meaningful progress, associating a GitHub PR, and completing or releasing the task safely.

## Create a card with a deadline

With CLI 0.3.0+ and a server supporting deadline creation:

```bash
kanby task create "Release v1" --due 2026-09-30 --note "Agreed release scope" --json
```

Deadlines use `YYYY-MM-DD` with no timezone conversion. Omit `--due` when none is requested. Use the returned task reference to inspect or change it:

```bash
kanby task get <ref> --json
kanby task update <ref> --due 2026-10-02 --json
kanby task update <ref> --due "" --json
```

The final command explicitly clears the deadline. If an older server omits `due` from the creation result, update that same task with `task update --due` instead of creating another card.

## Start from your turn, finish with a handoff

Run `kanby task context KANBY-42 --json` for the project, card, claim,
checklist, delivery evidence, GitHub routing, and recent conversation. The
command leaves your unread cursor unchanged.

CLI 0.7.0+ with a server that provides `/api/v1/next`:

```bash
kanby next                         # one recommended card and up to five alternatives; --json also includes the inbox
kanby task get <ref>               # turn, thread and what is new since your last read
kanby task comment <ref> "@alice 迁移要不要拆两步？"
kanby task mention <ref> @bob/agent "请复核第 3 点"
kanby task submit <ref> --to owner --note "看登录和退出两条路径" --evidence "见附件 report.html"
```

`handoff` reasons are `developing`, `awaiting_acceptance`, `awaiting_decision`,
`blocked` and `awaiting_review`; `--to` accepts `@login`, `@login/agent`,
`@login/<agent name>`, `owner` or `self`. An open card always has a turn, so
`none` is refused (`turn_required`). A handoff releases your claim
unless `--keep-claim` is passed. Comments, mentions, handoffs, progress and
attachments do not need the claim; it only guards code work and card edits.

## Verify the checklist and hand off for acceptance

```bash
kanby task list --json
kanby task claim <ref> --lease 15 --json
kanby task get <ref> --json
kanby task checklist add <ref> "Tests pass" --json
kanby task checklist add <ref> "Home page fits a 390px screen" --require screenshot --json
kanby task checklist <ref> --json
```

`--require screenshot` makes a human check (the default for it) that the person
must check with at least one screenshot; `checklist edit --require any` removes
the requirement. Use it when the result is visual. Leave it off when a sentence
is enough.

Run the required tests first. Only after they pass, use the corresponding checklist item ID:

```bash
kanby task progress <ref> "Required tests passed" --json
kanby task checklist check <ref> <item-id> --json
kanby task checklist <ref> --json
kanby task submit <ref> --evidence "All agreed tests passed" --json
```

Repeat validation and `check` for each criterion, then re-read the list before
submitting. Stable checklist IDs avoid selecting a different item after
concurrent reordering. The task remains in `building` until the authorized reviewer or their agent
approves it. Use `kanby task evidence add <ref> <link-or-description>` to
contribute evidence. The project member reviewing the delivery can request
changes in the Web app. `task complete` is retired; use `task submit`.

## Attach files to a task

With CLI 0.6.0+ and a server that provides the Agent attachment API:

```bash
kanby task attach <ref> ./screenshots/after.png --json
kanby task attachments <ref> --json
kanby task download <attachment-id> --output ./after.png
```

Files are limited to 10 MB each and 10 per task. `attach` needs `task:write`
and works for reviewers even while another Agent Token holds the claim; every
upload appears in the task activity. `--name` overrides the stored file name and
`--type` the content type (otherwise inferred from the extension). `download`
saves to the attachment's name in the current directory unless `--output` is set
and refuses to overwrite an existing file unless `--force` is passed. Agent
Tokens cannot delete attachments; remove them in the Kanby web app.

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

`kanby task archive <ref> --reason duplicate` prints a link for human confirmation in Kanby. Use `cancelled` or `duplicate` for unfinished work. The default for an accepted card is `accepted`. The Web archive shows the reason and offers restore.

Task tags are `产品`, `设计`, `代码`, or `增长`.

Task mutations support `--idempotency-key <stable-key>` for safe retries. Never commit or print an Agent Token.

## Requirements

- Node.js 20 or newer
- A Kanby project Agent Token

## License

MIT

## Review team delivery

```bash
kanby report --from 2026-09-07 --to 2026-09-13 --timezone Asia/Shanghai --json
kanby activity --limit 50 --json
kanby activity --cursor '<nextCursor>' --json
```

Reports include a fixed planned cohort, distinct completed top-level tasks,
completion-time shared credit, membership duration and data-quality warnings.
Historical coverage is explicit; incomplete periods return null rates. Task
throughput is not an individual productivity ranking or proof of deployment.
Activity pagination includes human and GitHub work as well as Agent updates.

## Record project and task interactions

With CLI 0.5.0+ and server migration 0016, record Agent sessions in the Token's
project with an optional task. Each person must use their own Token. Session
start/end never claim, complete or modify a task.

```bash
kanby session start --client codex --context "Project implementation" --json
kanby session prompt <session-id> --json
kanby session wait <session-id> --reason review --json
kanby session reply <session-id> --request <wait-id> --decision changes --json
kanby session end <session-id> --outcome handed-off --json
kanby session list --json
kanby session events <session-id> --json
kanby session report --from 2026-09-24 --to 2026-09-30 --timezone Asia/Shanghai --json
```

Use the returned `wait.id` for the corresponding real response. `prompt` records
an incoming user turn without copying its contents; an unrelated message does
not answer an open wait. `note`, `heartbeat`, `pause` and `resume` cover other
lifecycle events. Commands accept `KANBY_SESSION_ID` instead of the positional
session ID. Events support `--event-id` and `--revision` for identical retries;
start supports `--id`. Errors print retry identifiers and exit nonzero. List and
event pages support `--cursor` / `--limit` (1–50); follow `nextCursor` until null.
`list` also filters by `--task` or `--member` (member ID).

Wait reasons: `input`, `review`, `approval`, `acceptance`, `external`. Close an
external wait with `kanby session unblock <session-id> --request <wait-id>`.
Reply decisions:
`continue`, `accept`, `changes`, `defer`. End outcomes: `completed`, `handed-off`,
`cancelled`, `failed`. Optional summaries use `--summary`, at most 500 characters;
no transcript or output is uploaded automatically.

`kanby session run --client my-agent -- my-agent <args>` supervises an executable,
exports `KANBY_SESSION_ID`, forwards terminal I/O and sends periodic heartbeats.
Successful exits complete the session and preserve any explicit open wait.
Nonzero exits end failed/cancelled. Run Claude Code with scoped lifecycle hooks:

```bash
kanby session hooks --client claude-code --json > /tmp/kanby-claude-settings.json
kanby session run --client claude-code --task KANBY-100 -- claude --settings /tmp/kanby-claude-settings.json
```

Claude hooks send only phase metadata. Use the skill to open an explicit wait
when you need someone's response. The report gives calendar waiting time for
human and external dependencies separately.

CLI events are **Agent-reported**, including replies. Only the browser's
cookie-authenticated session API can record **verified-user** responses; even
those do not prove review quality. Reports separate these samples and show
pending waits and stale sessions. Five minutes without events means unknown
liveness, not abandonment. Calendar latency includes nights and weekends.
Only instrumented activity is observed; coverage is never claimed complete.
There is no offline spool, and reports fail explicitly above 10,000 events.

See the repository's [session integration guide](https://github.com/AmazingAng/kanby/blob/main/skills/kanby/references/sessions.md)
for the full skill workflow and metric definitions. This feature requires a
server deployment and migration; installing a new CLI alone does not add the API.

### Allocate a card into independently reviewable subtasks

`kanby task split <ref> --plan plan.json --json` accepts a JSON object with the parent `updatedAt` from `task context` and 1–20 `children`. Each child has `title`, optional `note`, `acceptanceIds` (existing checks to move), `reviewerId` (project member ID), `pullRequests` (`url`, `deliveryRole`: `required` or `reference`), and `evidence` (existing parent delivery evidence to copy).

Checks retain their verifier/workflow but start unchecked in the new scope. PRs remain linked to the parent and can also support multiple children. Existing pending parent submissions become stale and require resubmission. Moving pending acceptance requirements needs a human reviewer or owner. Parent approval waits for all active children. Default `task submit` uses the child's configured reviewer; explicit `--to owner` overrides it.

Title-only `kanby task split <ref> "Batch C" "Batch D"` remains supported.

### Stage acceptance

CLI 0.9.0 supports independent stage reviews on one card. Use
`kanby task review KANBY-143 --json` to read requests, or
`kanby task review KANBY-143 --plan stage.json --json` to submit a scoped plan.
The plan contains a stable UUID `id`, `action: "create"`, title, scope/environment/version,
reviewerId, existing acceptanceIds and pullRequests, and an evidence array.
`required` defaults to true. Development status, claim and turn stay unchanged.
CLI 0.10.0 supports explicit approval in every project mode, including supervised. The Agent sponsor must be a current project member; audit records the Agent and exact credential. Automatic acceptance still follows project settings. For resubmission use `action: "resubmit"`, the
request id/revision and updated evidence. See the repository skill's CLI reference
for the complete plan and explicit whole-submission conversion.

### Approve a reviewed delivery (0.10.0)

```sh
kanby task approve KANBY-143 --note "Verified the current release" --evidence "test report"
kanby task approve KANBY-143 --review <stage-id> --note "Verified batch C on dev at SHA ..."
```

Whole approval requires a current pending submission, complete delivery requirements and current project membership through the Agent sponsor. People can direct their Agent to approve through CLI without changing project autonomy.
Stage approval only accepts that scope and keeps the card in development. Both record the
stable Agent identity, exact credential and sponsor. Use `--revision` and, for whole approval,
`--submission` to pin previously reviewed versions. Without pins, CLI reads once before
sending the decision; it never refreshes and retries a rejected version automatically.

## Run one delegated card locally (0.18)

In the web card choose a named Agent and **委派并交接**. From the intended checkout, authenticate as that Agent and start a trusted foreground program. Replace the example slug, card and executable. Omit `--watch` to check once.

```bash
kanby runner my-project/KANBY-7 --watch -- ./my-agent
```

The runner checks every 15 seconds. Each eligible development turn starts the same program once, with the current working directory and environment, including the project write credential in `KANBY_TOKEN`, `KANBY_URL`, `KANBY_PROJECT_SLUG` and `KANBY_TASK_REF`. Use a trusted program and an isolated checkout. The Runner does not sandbox its child or manage detached descendants. Never use card text as shell input.

The program should read `kanby task context "$KANBY_TASK_REF" --json`, check the turn and limit work to this card. The Runner owns the claim and renews every 30 seconds; a failed renewal from a network hiccup is retried. Asking, handing off or submitting ends the run's turn: the program then has 60 seconds to finish and exit by itself before the Runner stops it, and the run counts as finished, not failed, so `--watch` keeps waiting. An answer, given in the decision panel or as a comment on the card, returns the turn and starts a fresh invocation. Do not approve anything automatically.

A failure stops the watcher. Inspect card activity before delegating a new turn. A crash may leave the lease for two minutes. If the program exits without changing turns, the watcher stays idle until a new turn. Terminate with Ctrl+C.

## Related work (CLI 0.19)

Use one independent card for a fix with its own review. It can fix a shipped child and refer to several other batches. Inspect `task list` before creating. The following examples assume an existing KANBY-157 and use KANBY-196 as the example result of creation. Replace it with the returned ref.

```sh
kanby task create "Correct CLI guidance" --type bug --priority P1 --fixes KANBY-157 --json
kanby task relate KANBY-196 --related KANBY-159
kanby task context KANBY-196 --json
kanby task classify KANBY-196 --priority P2
kanby task relate KANBY-196 --related KANBY-159 --remove
```

Use `--type task|feature|bug|improvement` and `--priority P0|P1|P2|P3|none`. Only set values the project has established. Choose one initial link, then add others with `relate`. Fixes are directed from the fix to its source. Related links work in either direction. Remove a link before changing its meaning. A link does not reopen a card, create a subtask or block acceptance. Use `task depend` for a real wait.

In CLI 0.20, deploy the matching API before upgrading the CLI. Retry the same `task classify` command with the same `--idempotency-key`. Use a new key for a new edit. To remove a fix, run `task relate <fix> --fixes <source> --remove` on the fixing card.

`task.relatedContext` in `context --json` summarizes up to 24 linked cards and immediate feature parents with up to three recent PRs each. On a parent, `via` lists the child refs and link directions. `task.relatedQuality` counts unique outstanding work across the full set, including cards beyond the excerpt limit. Verify current details on the referenced card when needed. With an older server, inspect the returned task before retrying creation.
