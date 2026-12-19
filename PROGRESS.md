# ColdOutbox progress

- **Owner:** Abhishek Kumar Tiwari ([@Abhishek8229](https://github.com/Abhishek8229))
- **Repository:** <https://github.com/Abhishek8229/ColdOutbox> (default branch `main`)
- **Current stage:** S00 Engineering foundation, final review in pull request [#1](https://github.com/Abhishek8229/ColdOutbox/pull/1)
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

## S00 milestones and CI evidence

- **M0 Repository bootstrap on `main`** (the remote was empty, so the reviewed documents and configuration went directly to `main`). Commit `a8ecd65aa8a11140f29b6fc3d365eaca1291b390`. CI run [50466592579](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50466592579) passed docs and gate.
- **M1 Toolchain, runtime package and unit tests** on `feat/s00-engineering-foundation`. Commit `204047b4ae3f1950751f99d9d83da66696e2b08c` ran [50467478224](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50467478224): every job passed but the gate correctly failed (missing report). Fixed in `a16e02c8f0bfa1b8c439579aea0dd126b306d3eb`, run [50467658625](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50467658625) passed (58 unit tests).
- **M2 PostgreSQL, migrations, job queue and worker.** Commit `cc6881e015309b30040b1ea98ca1f652976a02eb`, run [50471887375](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50471887375) passed (75 unit, 31 integration).
- **M3 API, web status page, browser and smoke tests, full CI.** Commit `3502608849efc054fa9c288ec44e5870670db6aa`, run [50475626445](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50475626445) passed all six jobs and the gate (90 unit, 52 integration, 19 browser, 9 smoke).
- **Gate rehearsal.** Throwaway branch `rehearsal/s00-gate-failure`, commit `03547acd52c84ab024b8ec408c1fa7a904cad021`, added one deliberately failing unit test. Run [50475973480](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50475973480) (manual dispatch): `unit` failed and `gate` failed with "Required job unit finished with failure". `main` and the pull request were not touched. The same run also failed `build-smoke` for an unrelated reason, which exposed a real API shutdown bug (below).
- **M4 Review fixes.** Three independent reviews (security, reliability and tests, CI and documentation) and the rehearsal findings are fixed in the next commit on the pull request. Local `pnpm verify` passes: 95 unit, 62 integration, 9 smoke, 19 browser tests.

## What S00 provides

- pnpm workspace with strict TypeScript, ESLint (type-aware), Prettier, Vitest projects (unit, integration, smoke) and Playwright.
- `@coldoutbox/runtime`: environment validation that names problems without echoing values, production refusal of placeholder or weak database passwords, pino JSON logs with path redaction and recursive secret scrubbing of errors, graceful shutdown on SIGINT, SIGTERM or an IPC message.
- `@coldoutbox/db`: Drizzle schema and reviewed SQL migrations, a migration runner holding an advisory lock on the migrating connection with a bounded wait and a SHA-256 history check, owner and runtime roles, least-privilege grants, pg-boss queue setup that corrects drift, heartbeats and synthetic diagnostic runs.
- `@coldoutbox/contracts`: zod schemas shared by API and web. The API derives JSON Schema from them for validation and response filtering.
- `apps/worker`: transactional pg-boss handlers with safe failure messages, database heartbeats that never undo a recorded stop, refusal to start on a stale schema, graceful stop that returns unfinished work for retry, and survival of database connection loss.
- `apps/api`: Fastify with security headers and a strict CSP, fresh request IDs, consistent error bodies, liveness and readiness, development-only status and synthetic job endpoints (loopback listener and loopback `Host` only), serving of the built web app, and a bounded HTTP close on shutdown.
- `apps/web`: React development status page with loading, empty, error, unreachable and recovery states.
- CI jobs docs, quality (including `db:check`), unit, integration, browser, build-smoke (including `pnpm audit --prod`) and gate.

Only two tables exist: `coldoutbox.service_heartbeats` and `coldoutbox.diagnostic_runs`. Both are operational and carry no customer data.

## Technical decisions

| Decision                                                   | Reason                                                                                                                                                                                                              | Revisit when                                                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Node.js 24 LTS (`>=24.12 <25`), CI uses the latest 24.x    | Matches ARCHITECTURE.md. Node 24 is in maintenance LTS until 30 April 2028. Node 26 became active LTS in October 2026.                                                                                              | Before public release, plan the move to Node 26 LTS.                                                                |
| TypeScript 6.0.3, not 7.x                                  | typescript-eslint 8.76 supports TypeScript `<6.1`. Type-aware linting matters more than the faster compiler.                                                                                                        | typescript-eslint supports 7.x.                                                                                     |
| No tsx or bundler for Node code                            | Node 24 runs erasable TypeScript natively. Workspace packages export sources under a custom `@coldoutbox/source` condition for development and tests, and compiled `dist` by default. Production runs `tsc` output. | A build or start-up problem needs bundling.                                                                         |
| pg-boss 12.43 with `fromDrizzle` and transactional workers | Jobs commit with business rows. A rolled-back transaction leaves no job. Worker effects commit with job completion. Tested.                                                                                         | Measured queue load justifies another design.                                                                       |
| Drizzle ORM 0.45.4 and drizzle-kit 0.31.11                 | Latest stable. 1.0 is still a release candidate.                                                                                                                                                                    | Drizzle 1.0 is stable.                                                                                              |
| Two database roles                                         | The owner role runs migrations. The runtime role used by the API and worker can read and write rows but cannot change schema, migration history, pg-boss commands or its schema version. Prepares S01 row security. | Never relaxed.                                                                                                      |
| PostgreSQL 18.7 Alpine pinned by digest                    | Same image locally and in CI. Loopback port 54329, own network and volume, 512 MiB and 1 CPU limit.                                                                                                                 | Image updates.                                                                                                      |
| Packages `core` and `providers` not created                | No business rule or provider adapter exists in S00. `runtime` was added because the API and worker share configuration, logging and shutdown. ARCHITECTURE.md's repository table is left for the owner to update.   | `core` arrives with the first business rule (S01). `providers` with the fake identity provider or mailbox adapters. |
| No React Router, Radix or Tailwind yet                     | The S00 page has one screen and no complex widgets. Tokens live in plain CSS.                                                                                                                                       | S01 adds routes and forms.                                                                                          |
| Fonts self-hosted through Fontsource (OFL-1.1)             | No third-party font requests.                                                                                                                                                                                       | Never use a font CDN.                                                                                               |
| TanStack Query 5.108.7, not 5.108.9                        | pnpm's release-age policy rejected the newest release (published the day before). An older release is used instead of an exception.                                                                                 | Routine dependency updates.                                                                                         |
| Overrides for esbuild 0.25.12 and katex 0.18.2             | Patch advisories GHSA-67mh-4wv8-2f99 and GHSA-238p-pmpm-9mq7 in development-only tools. Both tools run in CI after the override.                                                                                    | drizzle-kit and markdownlint update their dependencies.                                                             |
| Dependency install scripts denied                          | pnpm 12 blocks build scripts unless reviewed. esbuild's optional check is not needed.                                                                                                                               | A dependency genuinely needs a build step.                                                                          |

## Problems found and fixed

- **Gate could not find the unit report.** Artifacts lost their `unit/` folder on download. Fixed by uploading `reports/` and merge-downloading by pattern.
- **Crash recovery took more than 60 seconds.** pg-boss recovers stale jobs on its supervise timer. The worker now sets the supervise interval to the configured monitor interval.
- **Vitest global setup ignored custom export conditions.** Test database preparation now runs in a separate Node process.
- **A synthetic job could briefly look completed with no effect.** The API read the run and the job state in two queries. Both now come from one query. A regression test polls 20 concurrent jobs.
- **API shutdown could hang until the budget ran out** (found by the rehearsal run's `build-smoke`). A connection with an unfinished request kept Fastify's graceful close open. The API now gives in-flight requests a bounded grace period and then closes remaining connections. A smoke regression test holds a half-sent request open during stop; it failed on the old code and passes now.
- **Review fixes:** runtime role can no longer delete pg-boss commands or change its schema version; temporary-table privilege removed; role passwords kept out of server logs; the error handler no longer crashes on 4xx errors without a code (416 range test); redaction covers prefixed names, nested fields and every error field; diagnostics require a loopback listener and a loopback `Host` (DNS rebinding); job failure messages are fixed safe strings; a heartbeat in flight can no longer undo a recorded stop; a stop request during worker start-up is honoured; failed start-up releases connections; pooled connections no longer keep a shortened statement timeout; queue definition drift (including heartbeat) is corrected or refused; the migration lock is held on the migrating connection with a 60 s bounded wait; tests now cover a failing migration, a backdated migration, a stuck migrator, database connection loss during a job, and a stop that really arrives mid-job; browser tests find rows by the job ID they created and only tolerate failures they cause on purpose; the gate rejects dependencies missing from `REQUIRED_JOBS` and counts failure elements; `db:check` and the production audit run in CI and `pnpm verify`.
- **Phone table was not keyboard scrollable** (axe `scrollable-region-focusable`). It became a labelled focusable region, and on phones each job is shown as a labelled card.
- **Fontsource family names** are `Geist Variable` and `Geist Mono Variable`. Tokens were corrected.

## Known limitations and deferred items

- No product features. No sign-in, workspaces, row security, mailboxes, imports, campaigns or sending.
- No production container image, deployment, backup or restore. Planned for S09.
- `main` has no branch protection rule. The owner can require pull requests and the `gate` check in repository settings.
- GitHub private vulnerability reporting is disabled. SECURITY.md describes a fallback.
- Local commits use the Git identity configured on the owner's machine. Its email is set to a profile URL, so GitHub cannot link commits to the account.
- No license has been chosen.
- A job interrupted by shutdown uses one of its retries (pg-boss behaviour). Acceptable for synthetic jobs. S06 send jobs must not be retried blindly.
- The worker heartbeat proves the process and its database connection are alive, not that jobs are being fetched.
- The gate and workflow run from the pull request's own code. Add CODEOWNERS for `.github/` and `scripts/ci-gate*` before accepting outside contributions.
- `.nvmrc` pins the major version only, so CI picks up Node 24 security releases automatically.

## Resuming after an interruption

1. Read [AGENTS.md](AGENTS.md), then this file.
2. Run `git status --short --branch`, `git log --oneline -5` and `git fetch`, then compare the local branch with its remote.
3. Check the CI runs for the latest pushed commit before doing anything else. If a run is pending, wait. If it failed, diagnose it first.
4. Locally: `pnpm install --frozen-lockfile`, `pnpm setup:local`, `pnpm db:migrate`, `pnpm exec playwright install chromium`, then `pnpm verify`.
