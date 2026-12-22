# xAPI Workers deployment

Kanby is deployed at <https://kanby.dev> on xAPI Workers. The October 12 return
merged the recovered xAPI database with new writes from native Cloudflare; see
[cutover evidence](XAPI_RETURN_20261012_EVIDENCE.md). The previous native Worker's
public address and preview URLs are disabled; clients must use `https://kanby.dev`.
Its retained database is guarded against writes. Do not reactivate a second
writable copy without reconciling data.

The checked-in `xapi.worker.json` targets Worker
`3ef2459b-f47d-4a59-a46f-8dc132346df4` on `api.xapi.to`. Preview and production
have separate D1/R2 resources. Keep customer data out of preview.

## Release

Use Node.js 22.13+, the pinned dependency tree (`npm ci`) and `xapi-to@0.3.5`
(pinned in `tools/xapi-release.mjs`). Older CLIs stopped working on
2026-12-08 when the control plane moved its Worker routes; every call returned
HTTP 404. Authenticate with a key scoped to `workers:read` and `workers:write`;
add `workers:data:read` to export databases. Release from a clean checkout of
`origin/main` without `.env` or `.dev.vars` files:

```sh
npm ci
npm run deploy:xapi                  # preview only
npm run deploy:xapi -- --production  # preview, then production
```

`deploy:xapi` refuses to run from a dirty tree, from anything other than
`origin/main`, or with local env files. It then:

1. runs `npm run gauntlet` (skip with `--skip-gauntlet` only when CI already
   passed for this exact commit);
2. applies pending preview migrations (`workers d1 migrations apply`);
3. builds and pushes the artifact to preview;
4. pauses any preview schedule enabled by hand and checks that production has
   exactly one enabled schedule per Wrangler cron;
5. runs anonymous smoke checks: `/demo` 200, `/api/v1/tasks` and `/api/weixin`
   401, and `POST /__kanby_migration` 404.

With `--production` it then applies pending production migrations, promotes
the artifact accepted in preview and repeats the schedule and smoke checks.
`npm run xapi:check -- --env preview|production` repeats only the checks.

Never deploy this managed Worker directly through Cloudflare; the artifact
accepted in preview is the one activated in production. GitHub credentials and
session secrets are runtime bindings per environment: send them with
`workers secrets set … --stdin`, never as command arguments, and normalize
escaped newlines in the GitHub PEM first. Keep recovery and migration flags
(`KANBY_MIGRATION`) unset for normal builds.

## Migrations

`npm run db:migrate:xapi -- --env preview|production` is the counterpart of
`wrangler d1 migrations apply --remote`. xAPI applies each file in `drizzle/`
that is missing from the remote `d1_migrations` ledger and records its SHA-256,
so it never edits a file that is already applied. A transport error resumes
after the last file with a remote receipt instead of starting over; a file
that committed comes back as `ALREADY_APPLIED`. Receipts are matched by bare
file name and counted once. It keeps resuming while each run confirms new
files, and stops after six consecutive runs that confirm nothing (backing off
from 2 to 30 seconds). SQL errors stop the run for inspection. The command
builds once first when `dist/server/wrangler.json` is missing.

When `workers push` reports `worker_artifact_confirmation_pending`, the release
polls `workers upload-status` until the upload is `READY` (up to 10 minutes)
and pushes again, which reuses the same immutable artifact.

Migrations run before the new code. Old code keeps serving while they run, so
each migration must keep it working: add tables, columns, indexes and triggers;
backfill new columns. Drop or rename only in a later release, after no live
code reads the old shape. Code rollback does not undo SQL.

On 2026-12-08 both ledgers were made complete, and `apply` returned
`ALREADY_APPLIED` for all 47 files in both environments. Preview had been
missing `0000`–`0015` from earlier imports. Before a risky migration, export a
backup with
`npx xapi-to@0.3.5 workers d1 export <worker-id> --env production --binding DB --output backup.sql`,
which needs `workers:data:read`.

## Platform recovery

In xapi-to 0.1.23, `promoteWorkerProject` passes `retentionPriceVersion` to resource provisioning but omits it from `ensureActiveDeployment`. Initial production activation can therefore fail with `retention_quote_acceptance_required` even after policy acceptance. After production preflight and resource readiness, use the documented `workers deploy` primitive with the exact tested preview artifact ID, compatibility date `2026-09-10`, flag `nodejs_compat`, a stable idempotency key and the accepted retention price version. Reconcile deployment state before retrying; reuse an idempotency key only for identical inputs.

If R2 reports `R2_EVENT_CAPTURE_NOT_READY`, wait until its returned retry time, then retry resource creation with the same Worker, environment, binding and placement. Preserve the existing bucket, queue and reserve. Resource ACTIVE, application health and successful persisted operations are separate checks.

Retention-v3 uses environment reserves and manual recovery. Cleanup can begin at the reserve cleanup threshold, including when account funds remain. Deposits do not automatically replenish reserves. A reserve is not a consumption charge; inspect current quotes and billing freshness before drawing cost conclusions.

## Bulk import and data recovery

The maintenance endpoint below is for moving whole databases (cutovers and
recovery). Ordinary schema changes use `db:migrate:xapi`. When a batch applies
a `drizzle/` file, include `INSERT INTO d1_migrations (name) VALUES ('<file>')`
so the ledger stays complete.

Normal builds contain no SQL import route. A temporary maintenance build is enabled only when both `KANBY_XAPI=1` and `KANBY_MIGRATION=1` are set. It serves `/demo` for deployment health and denies ordinary application traffic with 503.

The temporary `/__kanby_migration` endpoint requires a randomly generated runtime `KANBY_MIGRATION_TOKEN` of at least 64 characters and `KANBY_MIGRATION_EXPIRES` as a future Unix timestamp in milliseconds. Use a short expiry, send the bearer token only to the intended environment's HTTPS hostname and keep exports/credentials in a private directory outside Git.

Use batch IDs namespaced by the snapshot identity so subsequent snapshots cannot collide with the earlier import journal. Import `{id, statements}` with at most 40 single SQL statements and a 1 MiB request limit. Each batch and its digest marker commit atomically. Identical retries are safe; different contents with the same ID return 409. The authorized `{query: "SELECT ..."}` operation allows verification. Never split SQL merely on semicolons; trigger bodies contain them.

Before cutover, back up the original code, deployment identity and full database. Quiesce source writes and scheduled jobs, then export a final snapshot. Import table definitions, data in foreign-key order, then indexes/views/triggers. Preserve task IDs, users, memberships, token hashes, GitHub records and metric history. Compare every business table's row count and canonical row-content checksum; attachment files require their own byte/checksum verification. Keep the original storage for recovery. A code rollback does not undo migrated data.

Deploy and accept the ordinary artifact in preview, then activate that exact artifact in production. Confirm the import route is absent from the artifact and returns 404. Delete temporary migration bindings after both environments use normal builds. Avoid restoring the old writable service after new production accepts writes without a reverse migration.

## Domain, authentication and scheduling

Before attachment, use `xapi get dns.list` and `xapi call dns.list` to inventory the owned domain. Back up its DNS records and, during the authorized cutover, remove only conflicting apex A/AAAA/CNAME records using stable record IDs and `record_modified_on` checks. Preserve unrelated TXT, mail and subdomain records. A Cloudflare domain conflict can currently quarantine the xAPI environment; do not attempt attachment while conflicting records remain.

Attach the production domain using the combined xAPI command after data verification:

```sh
npx xapi-to@0.3.5 workers domains attach \
  3ef2459b-f47d-4a59-a46f-8dc132346df4 --env production \
  --xdomain-domain-id dom_mtirxgsdc3rf9k2p --subdomain @
```

Verify DNS/TLS, root-relative assets, authenticated metrics/activity and attachment persistence. The OAuth App callback must be `https://kanby.dev/api/auth/github/callback`; the separate GitHub App webhook uses `https://kanby.dev/api/github/webhook`. An OAuth redirect alone does not verify successful sign-in.

In `xapi-to@0.3.5`, supported Wrangler `triggers.crons` are imported as xAPI
platform schedules that invoke the Worker's `scheduled()` handler. Do not also
enable the legacy HTTP `/__kanby_recovery` schedule. The handler internally
signs its call to the existing GitHub recovery route using the environment's
`GITHUB_WEBHOOK_SECRET`; no signature needs to be copied into a schedule body.
The signed body is `kanby-recovery-v2:<unix ms>` and the route rejects
signatures older than five minutes, so a captured signature cannot be replayed.
The constant `kanby-recovery-v1` signature is no longer accepted; the legacy
`/__kanby_recovery` endpoint requires `{timestamp, signature}` with the same
freshness, which a static schedule body cannot provide.

The current production schedule `29c4626a-1f34-8eb3-a6c2-231c81936ce0` runs
`*/10 * * * *`. The old HTTP schedule
`6976939e-5a83-482b-907d-f2151b68e22d` and the preview schedule
`214e237a-2aa0-8b39-a2c3-6cc7658302f1` are paused. xAPI reads crons per
environment: `push` enables every cron its environment declares and pauses the
ones it omits. The generated Wrangler config therefore repeats the top-level
configuration under `env.preview` with `triggers.crons: []`, because an
environment does not inherit bindings or vars. `promote` applies the top-level
crons to production. Verify exactly one
production recovery schedule is enabled and native Cloudflare has none. The
WeChat bot uses the separate minute schedule documented below:

```sh
npx xapi-to@0.3.5 workers schedules list <worker-id>
npx xapi-to@0.3.5 workers schedules pause <worker-id> <preview-schedule-id>
npx xapi-to@0.3.5 workers schedules run <worker-id> <production-schedule-id>
```

A successful immediate run verifies that invocation, not future cron firing.

### WeChat bot

Apply `0044_weixin_bot.sql` to the target D1 before activating a Worker built
with the bot. Normal builds also declare `* * * * *`. This schedule calls the
same signed internal endpoint with a distinct `kanby-weixin-bot-v1:<unix ms>`
body. It polls one batch of up to four bindings per tick. Larger sets are polled
in order of eligibility. With up to four active bindings, a response normally
arrives within one minute plus provider latency.

Verify that production has exactly one enabled schedule for each cron, and that
preview and legacy HTTP schedules stay paused outside of explicit tests. Pause
both production schedules during D1 maintenance. Re-enable them after checking
the database and Worker artifact. Use a test binding in preview to verify
`/next`, the help menu, and one reminder per 24-hour period of inactivity.
Rollback may leave the additive tables and columns in place.
