# ColdOutbox progress

- **Owner:** Abhishek Kumar Tiwari ([@Abhishek8229](https://github.com/Abhishek8229))
- **Repository:** <https://github.com/Abhishek8229/ColdOutbox> (default branch `main`)
- **Current stage:** S00 Engineering foundation, final verification
- **Next stage:** S01 Google-only login, teams, data isolation and provider feasibility (not started)

## Roadmap

Stage definitions and evidence requirements live in [ARCHITECTURE.md](ARCHITECTURE.md#build-sequence). This list only tracks status.

| Stage | Deliverable                                                          | Status      |
| ----- | -------------------------------------------------------------------- | ----------- |
| S00   | Reproducible project and CI                                          | In review   |
| S01   | Google-only login, teams, data isolation and provider feasibility    | Not started |
| S02   | Import, field checks and lead tracker                                | Not started |
| S03   | Google and Microsoft mailbox adapters, read-only inbox               | Not started |
| S04   | Domain checks, protection and recipient history                      | Not started |
| S05   | Manual campaigns, approvals and simulation                           | Not started |
| S06   | Worker dispatch, manual replies and manual placement tests           | Not started |
| S07   | Results, variants and optional AI                                    | Not started |
| S08   | Trial, personal keys and one-time top-ups                            | Not started |
| S09   | Portable installation, abuse controls, restore and release rehearsal | Not started |
| S10   | Google Postmaster Tools, last                                        | Not started |

## S00 milestones

- **M0 Repository bootstrap on `main`.** Done. Owner documents, repository configuration, documentation check and gate. Commit `a8ecd65`, CI run [50466592579](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50466592579) passed.
- **M1 Workspace toolchain, runtime package and unit tests.** Done. Commits `204047b` and `a16e02c`. CI run [50467658625](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50467658625) passed (58 unit tests).
- **M2 PostgreSQL, migrations, job queue and worker.** Done. Commit `cc6881e`. CI run [50471887375](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50471887375) passed (75 unit, 31 integration tests).
- **M3 API, web shell, browser and smoke tests, full CI.** Done locally, pushed for CI in pull request [#1](https://github.com/Abhishek8229/ColdOutbox/pull/1).
- **M4 Final reviews, gate rehearsal and merge.** In progress.

## What S00 provides

- pnpm workspace with strict TypeScript, ESLint (type-aware), Prettier and Vitest projects (unit, integration, smoke) plus Playwright.
- `@coldoutbox/runtime`: environment validation that names problems without echoing values, production refusal of placeholder or weak database passwords, pino JSON logs with path redaction and free-text secret scrubbing, graceful shutdown on SIGINT, SIGTERM or an IPC message.
- `@coldoutbox/db`: Drizzle schema and reviewed SQL migrations, a migration runner with an advisory lock and SHA-256 history check, owner and runtime roles, least-privilege grants, pg-boss queue setup, heartbeats and synthetic diagnostic runs.
- `@coldoutbox/contracts`: zod schemas shared by API and web. The API derives JSON Schema from them for validation and response filtering.
- `apps/worker`: transactional pg-boss handlers, database heartbeats, refusal to start on a stale schema, graceful stop that returns unfinished work for retry.
- `apps/api`: Fastify with security headers and a strict CSP, request IDs, consistent error bodies, liveness and readiness, development-only status and synthetic job endpoints, and serving of the built web app.
- `apps/web`: React development status page with loading, empty, error, unreachable and recovery states.
- CI with jobs docs, quality, unit, integration, browser, build-smoke and gate.

Only two tables exist: `coldoutbox.service_heartbeats` and `coldoutbox.diagnostic_runs`. Both are operational and carry no customer data.

## Technical decisions

| Decision                                                   | Reason                                                                                                                                                                                                              | Revisit when                                                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Node.js 24 LTS (`>=24.12 <25`), CI uses the latest 24.x    | Matches ARCHITECTURE.md. Node 24 is in maintenance LTS until 30 April 2028. Node 26 became active LTS in October 2026.                                                                                              | Before public release, plan the move to Node 26 LTS.                                                                |
| TypeScript 6.0.3, not 7.x                                  | typescript-eslint 8.76 supports TypeScript `<6.1`. Type-aware linting matters more than the faster compiler.                                                                                                        | typescript-eslint supports 7.x.                                                                                     |
| No tsx or bundler for Node code                            | Node 24 runs erasable TypeScript natively. Workspace packages export sources under a custom `@coldoutbox/source` condition for development and tests, and compiled `dist` by default. Production runs `tsc` output. | A build or start-up problem needs bundling.                                                                         |
| pg-boss 12.43 with `fromDrizzle` and transactional workers | Jobs commit with business rows. A rolled-back transaction leaves no job. Worker effects commit with job completion. Tested.                                                                                         | Measured queue load justifies another design.                                                                       |
| Drizzle ORM 0.45.4 and drizzle-kit 0.31.11                 | Latest stable. 1.0 is still a release candidate.                                                                                                                                                                    | Drizzle 1.0 is stable.                                                                                              |
| Two database roles                                         | The owner role runs migrations. The runtime role used by the API and worker can read and write rows but cannot change schema, migration history or pg-boss commands. Prepares S01 row security.                     | Never relaxed.                                                                                                      |
| PostgreSQL 18.7 Alpine pinned by digest                    | Same image locally and in CI. Loopback port 54329, own network and volume, 512 MiB and 1 CPU limit.                                                                                                                 | Image updates.                                                                                                      |
| Packages `core` and `providers` not created                | No business rule or provider adapter exists in S00. `runtime` was added because the API and worker share configuration, logging and shutdown.                                                                       | `core` arrives with the first business rule (S01). `providers` with the fake identity provider or mailbox adapters. |
| No React Router, Radix or Tailwind yet                     | The S00 page has one screen and no complex widgets. Tokens live in plain CSS.                                                                                                                                       | S01 adds routes and forms.                                                                                          |
| Fonts self-hosted through Fontsource (OFL-1.1)             | No third-party font requests.                                                                                                                                                                                       | Never use a font CDN.                                                                                               |
| Overrides for esbuild 0.25.12 and katex 0.18.2             | Patch advisories GHSA-67mh-4wv8-2f99 and GHSA-238p-pmpm-9mq7 in development-only tools. Both tools still work.                                                                                                      | drizzle-kit and markdownlint update their dependencies.                                                             |
| Dependency install scripts denied                          | pnpm 12 blocks build scripts unless reviewed. esbuild's optional check is not needed.                                                                                                                               | A dependency genuinely needs a build step.                                                                          |

## Problems found and fixed

- **Gate could not find the unit report.** The first M1 run passed every job but the gate correctly failed. Artifacts lost their `unit/` folder on download. Fixed by uploading `reports/` and merge-downloading by pattern.
- **Crash recovery took more than 60 seconds.** pg-boss recovers stale jobs on its supervise timer, which defaults to 60 seconds. The worker now sets the supervise interval to the configured monitor interval.
- **Vitest global setup ignored custom export conditions.** Test database preparation now runs in a separate Node process that honours them.
- **A synthetic job could briefly look completed with no effect.** Found by a failing smoke run. The API read the run row and the job state in two queries, so a read between them could pair an old row with a new job state. Both now come from one query (one snapshot), and a regression test polls 20 concurrent jobs and checks every observation.
- **Phone table was not keyboard scrollable** (axe `scrollable-region-focusable`). The jobs table became a labelled focusable region, and on phones each job is shown as a labelled card.
- **Fontsource family names** are `Geist Variable` and `Geist Mono Variable`. Tokens were corrected.

## Known limitations

- No product features. No sign-in, workspaces, row security, mailboxes, imports, campaigns or sending.
- No production container image, deployment, backup or restore. Planned for S09.
- `main` has no branch protection rule. The owner can require the `gate` check in repository settings.
- GitHub private vulnerability reporting is disabled. SECURITY.md describes a fallback.
- Local commits use the Git identity configured on the owner's machine. Its email is set to a profile URL, so GitHub cannot link commits to the account.
- No license has been chosen.

## Resuming after an interruption

1. Read [AGENTS.md](AGENTS.md), then this file.
2. Run `git status --short --branch`, `git log --oneline -5` and `git fetch`, then compare the local branch with its remote.
3. Check the CI runs for the latest pushed commit before doing anything else. If a run is pending, wait. If it failed, diagnose it first.
4. Locally: `pnpm install --frozen-lockfile`, `pnpm setup:local`, `pnpm db:migrate`, then `pnpm verify`.
