# Meow sender verification

Verified 2026-11-30 in the isolated `feat/meow-channel` clone, based on
`c6008ee`. No production credentials, real-account messages, deployment or D1
migration were used. The product direction and development were authorized;
this exact spec/evidence pair was recorded autonomously.

## Reproduction and results

- `npm run gauntlet`: **22/22 layers passed**. Includes 49 test files / 397 tests,
  full and focused coverage gates, typecheck, lint, formatting, 142 mutation
  cases, production dependency audit (zero vulnerabilities), secret scanner,
  CLI packaging/compatibility checks, shuffled tests, Worker build and schedule
  verification. Log: `/tmp/kanby-meow-gauntlet.log` on the development machine.
- `npm run test:meow`: 14 focused tests. Coverage of `lib/meow.ts` and the settings
  API: 98.34% lines, 97.7% statements, 93.61% branches, 100% functions. Gate floors
  are 90% lines/statements, 85% branches and 100% functions. This is not a claim
  of 100% coverage of all changed lines or UI behavior.
- Three new mutation cases remove management-token rejection, member-bound
  encryption, and the no-fallback guard after an uncertain send. Each was also
  executed separately: Vitest completed with one failed behavioral assertion,
  rather than a compiler/infrastructure failure; all original bytes restored.
- Tests cover same-origin/member authorization, encrypted storage, stale connect
  completion after unlink, fixed destination origin, rejected redirects and
  malformed acknowledgements, Unicode message limits, task events, reports,
  and exclusion of direct iLINK/personal webhook fallback after a Meow attempt.
- Schema setup tests apply the additive migration to disposable SQLite. The
  production database remains untouched. No Node runtime dependencies added.

## Delivery and limits

The Kanby settings UI accepts a dedicated Meow send-only key; it never receives
Meow owner credentials or bot credentials. Configure `MEOW_CREDENTIAL_KEY` and
apply migration 0027 before deploying. Meow must separately be deployed with its
WeChat channel enabled. See the README's Meow setup instructions.

The full Worker build passes. Browser rendering, live Meow/WeChat delivery,
production migration/rollback and long-running provider behavior have not been
verified here. Meow API acceptance does not prove a phone displayed a message.
Report `last_status='sent'` retains the existing schema meaning of API acceptance.
No independent reviewer or separate approval of the exact executable spec was
used; this is scoped automated evidence, not a claim that every old-coder layer
or changed-line coverage target was achieved.

Repository delivery follows AGENTS.md: fetch latest, commit the scoped change,
merge into main and push without a force push. This does not deploy the service.
