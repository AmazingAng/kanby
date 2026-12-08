# Kanby release — 2026-12-08

Application source: `e0a2191` (agent-first phases 3 and 4, WeChat bot, report
fixes since the 2026-12-04 deployment). Production: <https://kanby.dev>.
Tracked on Kanby as KANBY-2.

## Verification before cutover

`npm run gauntlet` passed 27/27 layers in a clean detached checkout without
`.env` files, using the pinned dependency tree. The artifact was built with
`KANBY_XAPI=1 KANBY_PUBLIC_ORIGIN=https://kanby.dev`.

Both environments were at `0041_project_autonomy.sql`, confirmed through the
temporary migration endpoint before any change. Each environment was exported
table by table through that endpoint, and the migrations were rehearsed on its
exact schema and data before execution. Production rehearsal changed only the
migration ledger and gave 6 open, claimed cards a responsible agent; no
foreign-key violations.

Applied in both environments, each file and its `d1_migrations` row in one
batch with import ID `release-e0a2191:<file>` (identical replay verified):

- `0042_task_decisions.sql`
- `0043_report_generation_retry.sql`
- `0044_weixin_bot.sql`
- `0045_metric_opening_state.sql`
- `0046_task_agent_owner.sql`

Production after migration: 205 tasks, 11,373 task events, 6 attachment
records, 3 users and 18 agents, identical to the snapshot. No R2 objects were
modified. Exports were kept on the operator's machine outside Git.

## Activated artifacts

| Step               | Artifact                               | Deployment                             |
| ------------------ | -------------------------------------- | -------------------------------------- |
| Maintenance (both) | `3bdf6d3b-725d-439d-b51d-4afa16baf279` | production via `workers deploy`        |
| Preview            | `d49f9172-e4a7-4c9e-a2e2-fb2bd0337a18` | `a601c3f5-69d6-4af4-a84f-e8409ade5ed5` |
| Production         | `d49f9172-e4a7-4c9e-a2e2-fb2bd0337a18` | `3d0c4b7a-365e-4aa1-9109-be038f74ad6d` |

The production maintenance window ran from 21:22:56 to 21:24:34
Asia/Shanghai. Production was activated with `workers promote` using the
artifact verified in preview.

After activation, both environments returned `/demo` 200, `/api/v1/tasks`
and `/api/weixin` 401 without credentials, and `POST /__kanby_migration` 404.
Production `/api/task-agent` returned 403 without a session. With CLI 0.13.0,
`kanby task context KANBY-2` showed the responsible agent backfilled from its
claim and `kanby next` recommended it as `resume`. No error logs in the first
five minutes.

## Final state

Temporary `KANBY_MIGRATION_TOKEN` and `KANBY_MIGRATION_EXPIRES` bindings were
deleted in both environments; each keeps its 11 baseline secrets. The
`kanby.dev` domain stayed ACTIVE.

Production schedules: recovery `29c4626a-…` (`*/10`) and WeChat bot
`a8ddf9d8-…` (`* * * * *`) enabled. Preview `214e237a-…` and `57c3e79a-…`,
re-enabled by `push`, were paused; the legacy HTTP schedule stays paused.
