# Kanby release — 2026-12-02

Application source: `38e59816f3033d0c76edfab2cbaf4de1c497f0a0`.
Production: <https://kanby.dev>.

## Verification before cutover

Both jobs in [CI run 46672941246](https://github.com/AmazingAng/kanby/actions/runs/46672941246) completed successfully: the release gauntlet and SQLite compatibility suite. The release was built from a clean detached checkout, without local `.env` files, using the pinned dependency tree and `KANBY_XAPI=1 KANBY_PUBLIC_ORIGIN=https://kanby.dev`.

Preview and production were backed up independently during maintenance with their recovery schedules paused. Migrations were rehearsed on each exact snapshot before execution. Each migration and ledger update was applied in one D1 batch; identical replay was verified. Every business table was compared with the expected local rehearsal, excluding only platform/migration journal bookkeeping. No new foreign-key violations were introduced.

Applied in both environments:

- `0035_subtask_reviewer.sql`
- `0036_review_integrity.sql`
- `0037_review_hardening.sql`

Production preserved all **176 tasks** and its **one attachment record**. No R2 objects were modified; existing D1/R2 resource identities were verified unchanged. Database exports and rehearsal copies remain in private storage outside Git.

## Activated artifact

| Environment | Artifact                               | Deployment                             |
| ----------- | -------------------------------------- | -------------------------------------- |
| Preview     | `5163af10-1192-4859-bf66-e58691201abc` | `85358997-a1b1-439d-8b41-79645e15dd88` |
| Production  | `5163af10-1192-4859-bf66-e58691201abc` | `a20bb640-23b0-434f-af8b-d74e17332f51` |

Production activation was reported at **2026-12-02 15:20:24 Asia/Shanghai**. The verified preview artifact was activated using the documented `workers deploy` primitive with compatibility date `2026-09-10` and flag `nodejs_compat`.

The deployed preview UI passed the subtask-planner browser smoke at 1320px and 390px. API responses in that browser test were isolated synthetic fixtures; it verified the actual shipped UI, not real customer mutations. Backend migration verification used actual environment snapshots. No production task was edited for testing.

After activation, both environments returned:

- `/demo`: 200
- `/api/v1/tasks` without credentials: 401
- `/api/weixin` without credentials: 401
- `POST /__kanby_migration`: 404

An authenticated, read-only `kanby task context KANBY-143 --json` request succeeded against production.

## Final state

Both deployments were ACTIVE on the same artifact. The `kanby.dev` domain remained ACTIVE. Temporary `KANBY_MIGRATION_TOKEN` and `KANBY_MIGRATION_EXPIRES` bindings and local token files were removed. Final secret-name sets matched their baselines.

Exactly one production recovery schedule, `29c4626a-1f34-8eb3-a6c2-231c81936ce0`, was enabled. Preview and legacy HTTP schedules were disabled. Schedule configuration was verified; this release did not manually invoke notifications or claim to verify a future cron firing.

This evidence document was added after release and does not change the deployed application source.
