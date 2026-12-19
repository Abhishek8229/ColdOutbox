# ColdOutbox

**Cold email made simple. Built for inboxes. No cost to start. Low cost to run.**

ColdOutbox is a planned open-source, self-hostable cold email management platform. A person brings their own contacts, connects their own mailboxes, prepares a campaign, approves exactly what will be sent and handles replies in one place. The whole job works without AI. The most important result is knowing who will receive what, why it is allowed and when sending will stop.

## Status

**Early development. Not usable for email yet.** Stage S00, the engineering foundation, is in final review: a reproducible workspace, an isolated local database, migrations, a background job queue and worker, an API, a development status page and automated tests with CI. No product feature exists yet. There is no sign-in, mailbox connection, contact import, campaign or sending.

- [PRD.md](PRD.md) is the product contract.
- [ARCHITECTURE.md](ARCHITECTURE.md) is the engineering design and build sequence (S00 to S10).
- [PROGRESS.md](PROGRESS.md) records what has been built and verified.
- [AGENTS.md](AGENTS.md) holds the rules for coding agents.

## Planned core features

These are planned, not available. See the PRD for the full register of 72 confirmed features.

- Google sign-in, private workspaces and team roles.
- Google Workspace and Microsoft mailboxes connected with separate consent.
- Spreadsheet import with field checks, duplicate handling and a lead tracker.
- Campaigns with individual, batch or campaign approval, simulation and at most one follow-up for the job-search preset.
- A worker that rechecks approval, stop state, opt-outs and limits before every send, and holds anything uncertain.
- A unified inbox for human replies, opt-outs that last, and honest results.
- Optional AI drafting. Every manual path works without AI or payment.

## Privacy and deliverability principles

- No open or click tracking, tracking pixels, rewritten links, hidden markers or analytics parameters.
- No automatic warm-up, fake engagement, scraping, lead discovery or sender rotation to avoid restrictions.
- Opt-outs apply across the whole workspace and survive deletion and reimport.
- Each workspace's data stays private. Imported files, email text and model output are treated as untrusted data.
- Delaying one uncertain email is preferred over sending it twice.

## Local development

### Prerequisites

- Windows 11 or Linux. Both are tested (Windows locally, Linux in CI). macOS should work but is untested.
- [Node.js 24 LTS](https://nodejs.org/), version 24.12 or later 24.x.
- pnpm through Corepack or any pnpm 10+. The repository pins pnpm 12.30.1 in `package.json`, and pnpm switches to it automatically.
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) with Linux containers (Docker Compose v2).

No email, AI, payment or cloud account is needed.

### First run

```powershell
pnpm install --frozen-lockfile
pnpm setup:local
pnpm db:migrate
pnpm dev
```

- `pnpm setup:local` creates `.env` with generated passwords (never overwriting existing values), starts PostgreSQL 18 in a dedicated Docker Compose project called `coldoutbox` on `127.0.0.1:54329`, and creates the database with separate owner and runtime roles.
- `pnpm db:migrate` applies migrations and installs the job queue schema.
- `pnpm dev` starts the API, the worker and the web dev server with reload on change.

Open <http://127.0.0.1:5310/> for the development status page. It shows the web app, API, database and worker state as measured, and lets you run a synthetic job through the queue. The API listens on <http://127.0.0.1:4310/>. Health checks are at `/api/v1/health/live` and `/api/v1/health/ready`.

Stop `pnpm dev` with Ctrl+C. Stop the database with `pnpm db:down`. `pnpm db:reset` deletes the local database volume and all local data.

If a port is taken, change `COLDOUTBOX_DB_PORT`, `API_PORT` or `WEB_DEV_PORT` in `.env`. When you change the database port, update the port in the three `DATABASE_*_URL` values too.

### When a migration fails

`pnpm db:migrate` applies all pending migrations in one transaction, so a failed run leaves the schema as it was. Every later step (job queue schema, queues, grants) is safe to repeat. Fix the cause and run it again.

If it reports that an applied migration does not match its file, someone edited a migration after it was applied, or the database is newer than the code. Never edit an applied migration. Restore the original file, or for a local database run `pnpm db:reset` (this deletes local data), and make further changes as a new migration.

The development status page and synthetic jobs are only available when `APP_ENV` is `development` or `test` and the API listens on a loopback address. They also refuse requests whose `Host` is not a loopback name. The worker's heartbeat interval (`WORKER_HEARTBEAT_SECONDS`, default 10) must stay well below the API's stale threshold (`WORKER_STALE_AFTER_SECONDS`, default 30).

## Testing

| Command                          | What it runs                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`, `pnpm lint` | Prettier and ESLint with type-aware rules.                                                                                |
| `pnpm typecheck`                 | Strict TypeScript across every package.                                                                                   |
| `pnpm docs:check`                | Markdown structure, relative links and anchors, and the PRD scope register.                                               |
| `pnpm db:check`                  | The committed SQL migrations match the Drizzle schema. Needs no database.                                                 |
| `pnpm audit --prod`              | Known advisories in production dependencies. Needs the npm registry, so a new advisory can fail it without a code change. |
| `pnpm test`                      | Unit tests.                                                                                                               |
| `pnpm test:integration`          | Database, migration, queue, worker, shutdown, crash-recovery and API tests on real PostgreSQL.                            |
| `pnpm build`                     | Production build of every package and the web app.                                                                        |
| `pnpm test:smoke`                | Starts the built API and worker, checks readiness, heartbeat, a synthetic job and clean shutdown.                         |
| `pnpm test:e2e`                  | Browser tests with Playwright on desktop and phone sizes, including accessibility checks with axe-core.                   |
| `pnpm verify`                    | All of the above in order, with test counts.                                                                              |

Integration, smoke and browser tests need `pnpm setup:local` first. They create their own temporary databases and roles and remove them afterwards. Browser tests need Chromium once: `pnpm exec playwright install chromium`. Smoke and browser tests run the production build, so run `pnpm build` before them.

All tests use synthetic data and local processes only.

## Repository structure

```text
apps/
  api/        Fastify API. Serves the built web app, health checks and development diagnostics.
  web/        React and Vite status page (development preview).
  worker/     Background worker. Processes queued jobs. No public listener.
packages/
  contracts/  Request and response schemas shared by the API and the web app.
  db/         Schema, migrations, roles, transactions, the pg-boss job queue and query functions.
  runtime/    Configuration validation, logging with redaction and graceful shutdown.
ops/local/    Docker Compose file for the local database.
scripts/      Setup, verification, documentation and CI gate scripts.
tests/        Integration, smoke and browser tests, and the test database harness.
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Current limitations

- Only the engineering foundation exists. Every product feature is still planned.
- The status page data and synthetic jobs exist only in development and test environments. Production mode serves the built page and health checks; the page then explains that diagnostics are turned off.
- No production container image, deployment guide, backup or restore procedure exists yet. Those arrive in S09.
- No license has been published.

## License

No license has been published yet. Apache-2.0 is proposed and awaits the owner's decision. Until a license is added, normal copyright applies and the code is not licensed for reuse.
