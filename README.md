# Kanby

Kanby is a minimal, agent-native kanban board for one-to-three-person software teams. Humans, coding agents, and GitHub activity share the same task history instead of maintaining separate sources of truth.

> **Project status:** early beta. Kanby is running in production, but the self-hosting interface and database migrations may still evolve between releases.

[Kanby](https://kanby.dev) · [Demo](https://kanby.dev/demo) · [Kanby CLI](#kanby-cli-and-agent-skill)

Kanby runs on xAPI Workers at `https://kanby.dev`. The October 12 cutover merged
recovered xAPI data with subsequent native Cloudflare writes; all 124 tasks and
both activity histories were preserved. The previous native Worker's public
address and preview URLs are disabled; its database and backups are retained. See
[deployment and data verification](docs/XAPI_RETURN_20261012_EVIDENCE.md).
The CLI default URL is `https://kanby.dev`; clients using the previous native
origin must switch `KANBY_URL` back to this canonical URL.

## Features

- Drag-and-drop task boards built with dnd-kit
- Projects, board slugs, invitations, multiple assignees, due dates, subtasks, acceptance checklists, attachments, archive, and deletion
- Markdown task descriptions and image previews backed by Cloudflare R2
- GitHub OAuth sign-in and GitHub App access to public or private repositories
- Issue import, task/PR linking, status automation, CI failure signals, webhook deduplication, retry, and recovery sync
- Task activity timeline for people, coding agents, and GitHub events
- Agent Tokens plus a JSON API for claim, progress, checklist, link, and completion workflows
- Project/task Agent sessions, correlated human handoffs, pending waits, and per-member interaction reports with explicit provenance
- A zero-dependency CLI and Codex skill maintained in this repository

## Architecture

```text
Browser / Kanby CLI / coding agent
                 │
                 ▼
      Vinext application on
        Cloudflare Workers
          │           │
          ▼           ▼
     Cloudflare D1   Cloudflare R2
       task data       attachments
          │
          ▼
 GitHub OAuth + GitHub App webhooks/API
```

The application uses React 19 and Vinext, with route handlers under `app/api`. D1 schema definitions live in `db/schema.ts`; append-only SQL migrations live in `drizzle/`. The browser API uses a signed session cookie, while coding agents use revocable project-scoped Agent Tokens.

Important directories:

| Path                 | Purpose                                                        |
| -------------------- | -------------------------------------------------------------- |
| `app/`               | Pages and Worker API routes                                    |
| `components/`        | Kanban, gateway, settings, and shared UI                       |
| `db/` and `drizzle/` | D1 schema and migrations                                       |
| `lib/`               | Authentication, persistence, GitHub automation, and task rules |
| `packages/cli/`      | Canonical `@kanby/cli` package                                 |
| `skills/kanby/`      | Canonical Kanby coding-agent skill                             |
| `tests/`             | Unit, integration, property, and concurrency tests             |
| `tools/`             | Build hooks and the release gauntlet                           |

## Local development

### Prerequisites

- Node.js 22.13 or newer
- npm
- A Cloudflare account only when deploying remotely
- A GitHub OAuth App when testing sign-in
- A GitHub App when testing repository automation

Install the pinned dependency tree:

```bash
npm ci
```

The repository is an npm workspace. Run the CLI directly from the checkout with:

```bash
npm run cli -- --help
```

Create a local Worker variables file. `.dev.vars` and every `.env*` file are ignored by Git.

```bash
cp .env.example .dev.vars
```

At minimum, configure a GitHub OAuth App with this callback for the local origin you use:

```text
http://localhost:3000/api/auth/github/callback
```

Set `PUBLIC_APP_ORIGIN` to that exact origin. The development server uses port 3000; if that port is taken it silently moves to the next one, which then fails the same-origin check, so pin it with `npm run dev -- --port <port> --strictPort` and use that port in both places. Generate a local session secret with `openssl rand -base64 32`. Never reuse production credentials in development.

Build the Worker once and initialize its local D1 database:

```bash
npm run build
npm run db:migrate:local
```

`db:migrate:local` writes to `.wrangler/state`, the database `npm run dev` reads. Running `wrangler d1 migrations apply --local` with only `--config dist/server/wrangler.json` writes to `dist/server/.wrangler` instead, and the development server starts with an empty database.

Start the development server:

```bash
npm run dev
```

The public `/demo` route is useful for UI work that does not require GitHub authentication.

### Checks

```bash
npm test
npm run lint
npx tsc --noEmit
npm run build
```

Before opening a pull request, run the complete release gate:

```bash
npm run gauntlet
```

It covers tests, enforced coverage, types, lint, formatting, mutation checks, the production dependency audit, worktree and Git-history secret scanning, randomized test order, a production Worker build, and scheduled recovery configuration.

## GitHub integration

GitHub OAuth authenticates Kanby users. Repository access is deliberately handled by a separate GitHub App so each installation can grant access to selected public or private repositories without storing a long-lived installation token.

The GitHub App needs read-only access to Contents, Issues, Pull requests, Actions, and Metadata. Subscribe it to Push, Issues, Pull request, Pull request review, and Workflow run events. A linked PR merge or eligible Issue closure submits the card to its owner for acceptance by default. Completion counts after the owner or designated reviewer approves. Project owners can configure this rule and select a connected repository to route PR reviews through Kanby. See [the Cloudflare deployment guide](docs/CLOUDFLARE_DEPLOY.md) for exact URLs and environment variables.

## Cloudflare deployment

Kanby targets Cloudflare Workers with a `DB` D1 binding and an `ATTACHMENTS` R2 binding. The generated Worker configuration is intentionally excluded from Git because account IDs and custom-domain settings belong to each deployment.

Production (`https://kanby.dev`) runs on xAPI Workers. From a clean checkout of `origin/main`, the release is two commands, the managed counterparts of `wrangler d1 migrations apply --remote` and `wrangler deploy`:

```bash
npm run deploy:xapi                  # gauntlet, migrate + push preview, schedules, smoke checks
npm run deploy:xapi -- --production  # the same, then migrate production and promote that artifact
```

`npm run db:migrate:xapi -- --env preview|production` applies pending migrations alone, and `npm run xapi:check -- --env …` checks schedules and anonymous smoke responses. See [docs/XAPI_DEPLOY.md](docs/XAPI_DEPLOY.md). Self-hosting on your own Cloudflare account follows [docs/CLOUDFLARE_DEPLOY.md](docs/CLOUDFLARE_DEPLOY.md). Never commit a generated PEM private key or paste credentials into an issue, pull request, build log, or support discussion.

## Kanby CLI and Agent skill

Project members can create named, revocable Agent Tokens from Kanby settings. The token is shown once and is stored only as a hash. See [docs/AGENT_API.md](docs/AGENT_API.md) for the HTTP contract.

The CLI and coding-agent skill use this repository as their single source of truth. From a checkout, install the CLI globally with:

```bash
npm install --global ./packages/cli
```

Install the skill directly from the repository with:

```bash
npx skills add https://github.com/AmazingAng/kanby --skill kanby
```

## Team delivery reports

Open **团队交付统计** from a project board, or use CLI 0.4.0+:

```bash
kanby report --from 2026-09-07 --to 2026-09-13 --timezone Asia/Shanghai --json
kanby activity --limit 50 --json
```

Reports distinguish distinct top-level deliveries, a fixed planned-task completion
rate, shared completion credit and membership-weighted per-person throughput.
Coverage gaps produce null rates; task counts are not individual productivity scores
or proof of production deployment. See the [reporting reference](skills/kanby/references/reporting.md).
Apply migration `0015_team_metrics.sql` before deploying this version. Reliable
history begins at migration time; older weekly totals cannot be reconstructed.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before sending a change. Security issues must follow [SECURITY.md](SECURITY.md), not the public issue tracker.

## License

Kanby’s server and web application are licensed under the [GNU Affero General Public License v3.0 only](LICENSE). The `@kanby/cli` workspace package remains MIT licensed under [`packages/cli/LICENSE`](packages/cli/LICENSE).

### Meow notification channel

Meow can own each member's notification destinations (WeChat iLINK, its iPhone
app, or both). Apply migration `0027_meow_accounts.sql` before deploying this
version. Configure `MEOW_SERVER_URL` with the operator-selected HTTPS root
(default `https://api.meow.blue`) and set the Worker secret `MEOW_CREDENTIAL_KEY`
to base64 of 32 random bytes. This key is independent of Meow's server encryption
key. Retain it with backups; changing it requires reconnecting sender keys.
No production configuration or migration is performed by the code change itself.

In Settings → Notification channels, connect a Meow **send-only Device Key**.
CLI-only Meow users can run `meow weixin create-key Kanby` in their own terminal
to create a dedicated sender key. Never supply a Meow management token or paste
credentials into an agent chat. Keys are encrypted per member and never returned
by the settings API. A changed operator origin requires reconnecting keys;
redirects never forward credentials.

Migration from direct iLINK: expand **原微信连接（迁移时解绑）**, disconnect the
old bot, bind WeChat in Meow, then connect the Meow sender key here and submit a
test. No bot token is imported. Task notifications carry `source: Kanby`, explicit
`attention`, project/task context and a card link. Existing report subscriptions
use Meow with `result` once connected. Recipients configured for Meow are excluded
from direct iLINK/personal webhook fallback even on uncertain sends. Existing
project-wide webhooks remain independent. Legacy direct users continue until migrated.

Task delivery records say `accepted` when Meow acknowledges enqueueing, which
is not proof of WeChat display. Existing report `last_status=sent` similarly means
API acceptance. No automatic resend occurs after ambiguous HTTP outcomes.
