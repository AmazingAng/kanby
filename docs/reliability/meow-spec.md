# Kanby -> Meow notification contract

Approved product direction: Meow owns iLINK; Kanby sends through Meow. Development authorized by user; this exact executable spec is recorded autonomously without a separate approval exchange.

- Add member-owned Meow sender configuration, encrypted with a 32-byte base64 MEOW_CREDENTIAL_KEY. Operator fixes MEOW_SERVER_URL (default https://api.meow.blue); users never supply request destinations. No dependencies added.
- Authenticated same-origin settings can save/test/disconnect only the signed-in member. Reject mdt management tokens. Validate a meow sender with whoami without exposing either provider responses or credentials. An unlink during pending validation must not resurrect a credential.
- Configured members use Meow for task events with source Kanby, explicit attention, project/task identity and link. Never send via direct iLINK or personal fallback for the same member after a Meow attempt, even if outcome is uncertain. Project-wide channels remain independent.
- Existing direct iLINK users continue until migrated; show legacy disconnect controls. No bot-secret import or production migration.
- Existing report subscriptions also route via Meow when configured, retaining daily claiming/membership checks. Reports use explicit result and stable project context.
- API acceptance is recorded as accepted, not as proven WeChat display. Reject redirects and malformed provider acknowledgements; no retry after transport uncertainty. Key failures never log remote response bodies.
- Add additive migration 0027_meow_accounts.sql, schema declaration and journal entry. Existing data remains.
- Isolated clone under Meow workspace; no production .env copied. Reuse cloned local dependency files, run Vitest, tsc, oxlint, format/build. Record limits in docs/reliability/meow-evidence.md. Follow AGENTS.md commit/merge/push after verification; do not deploy or configure production secrets.
