# ColdOutbox

**Cold email made simple. Built for inboxes. No cost to start. Low cost to run.**

ColdOutbox is an open-source ([MIT](LICENSE)), self-hostable email outreach platform designed for individuals, founders, recruiters and small teams who want direct control over their own contacts, sending mailboxes, approvals and replies without paying for a SaaS subscription or surrendering deliverability to opaque automation.

Bring your own contacts, connect your own Google Workspace or Microsoft 365 mailboxes, draft plain-text campaigns manually or with optional AI assistance, review and approve the exact messages that will go out, and manage replies in one workspace. Every manual workflow works without AI, payment credentials or third-party tracking.

> **Pre-release status:** Core stages S00–S10, the post-S10 revamp, and reliability/safety fixes are built and merged on `main`. Every automated test and rehearsal so far has run with **synthetic data and simulated providers only**. Live mailbox OAuth, live outbound sending, live AI, live payments and live Google Postmaster Tools remain unverified and disabled by default. Nothing is deployed yet; see [Current limitations](#current-limitations) and [PROGRESS.md](PROGRESS.md).

![Workspace home with setup steps, recent activity and sending status, using synthetic data](docs/images/workspace-home.png)

![Leads table using synthetic data](docs/images/leads.png)

## Why ColdOutbox exists

Most outreach tools trade recipient safety and deliverability for volume: they inject tracking pixels, rewrite links, auto-warm inboxes with fake engagement, rotate senders around provider limits, or hide what actually gets sent. ColdOutbox takes the opposite approach:

- **Explicit approval by default.** Campaigns require reviewing exact rendered drafts (individual, batch or frozen-plan approval). Editing a template, sender or recipient detail invalidates affected approvals automatically.
- **Worker-enforced safety at send time.** The background worker rechecks emergency stops, approvals, workspace-wide do-not-contact hashes, holds, replies, sending windows, domain authentication and rolling 24-hour limits immediately before every submission.
- **Uncertain sends are held, never blindly retried.** If a provider response is lost or a worker crashes mid-handoff, the message and its follow-ups are marked **Uncertain** for human verification in the Sent folder instead of risking duplicate outreach.
- **No tracking or fake engagement.** No open pixels, click-tracking redirects, shortened links, hidden recipient markers, automatic warm-up, scraping, lead discovery or sender rotation. One narrow, opt-in exception exists for static, mailbox-level website links (`?ref=<mailbox-code>`) that never identify a recipient ([docs/website-attribution.md](docs/website-attribution.md)).
- **Human-only replies.** ColdOutbox detects human replies, out-of-office absences, bounces and explicit stop requests automatically to pause or cancel follow-ups, but a person always writes and sends every reply.
- **Self-hostable with minimal infrastructure.** Runs from one container image plus PostgreSQL 18—no Redis, Kubernetes, managed cloud queue or paid monitoring required.

## Implemented features

- **Authentication, workspaces & isolation:** Google-only sign-in (separate from mailbox OAuth), private workspaces, single-use team invitations, role-based access (`Owner`, `Operator`, `Reviewer`, `Viewer`), per-mailbox read permissions, activity audit logs and PostgreSQL forced Row-Level Security (RLS) across every tenant table.
- **Lead management & safe imports:** Streaming CSV and `.xlsx` import (up to 25 MiB / 25,000 rows per file, formula-safe, header auto-matching, custom fields stored as **Extra Information**), background DNS mail-route checks, saved filter views, lists, stages, tags, company grouping, formula-safe CSV export and a Recycle Bin with optional step-by-step outreach resumption.
- **Mailboxes & unified inbox:** Separate per-mailbox OAuth consent for Google Workspace (`gmail.readonly`, optional `gmail.send`) and Microsoft 365 (`User.Read`, `Mail.Read`, optional `Mail.Send`)—personal Gmail and Outlook.com accounts are refused. AES-256-GCM encrypted credentials and plain-text-only synced conversation bodies, plus reply-header matching and manual interested-lead handoff.
- **Deliverability & recipient protection:** DNS checks for SPF (full RFC 7208 lookup and address evaluation), DKIM, DMARC and MX; manual placement test tracking; optional workspace-owned HetrixTools blocklist monitoring; optional read-only Google Postmaster Tools v2 integration; bounce and auto-reply parsing; company/recipient/mailbox/domain holds; and permanent workspace-wide do-not-contact suppression that survives deletion and reimport.
- **Campaigns, Compose & sending:** Six-step campaign builder with 0, 1 or 2 follow-ups, equal deterministic mailbox distribution, Simple/Advanced scheduling with randomized/fixed/custom sending patterns, worst-case read-only simulation, A/B variant testing, one-off **Compose** emails, workspace/domain/mailbox **Global Limits**, **Sending Activity**, workspace **Emergency Stop**, automatic bounce-cluster safety pauses and RFC 8058 one-click opt-out endpoints.
- **Writing methods & optional AI:** Campaigns support **Manual** writing (templates, saved structures, pasted drafts), **External AI** (frozen privacy-checked prompt batches exported to your own tool and imported back with recipient-change detection) and optional **Built-in AI** (Wiro integration, off by default) plus optional SSRF-guarded company research.
- **Results & operations:** Event-backed **Results** reporting (never calling provider acceptance "delivered"), optional Simple Analytics mailbox-level website visit counts, and a container-native `ops` CLI (`doctor`, `status`, `age`-encrypted `backup` / `backup:verify` / `restore`, `decisions:export`, `maintenance`, `quarantine`).

> **Note on legacy hosted-AI billing:** The browser UI for hosted drafting credits and Razorpay pack purchases was removed as hosted-AI monetization is being discontinued. Its backend endpoints remain off by default (`HOSTED_AI=off`, `TRIAL_GRANTS=off`, `PAYMENTS=off`). See [docs/credits-and-payments.md](docs/credits-and-payments.md).

## Architecture

ColdOutbox runs as one versioned Node.js codebase packaged into a single container image with two runtime processes sharing PostgreSQL 18:

```mermaid
flowchart LR
    B[Browser SPA] -->|HTTPS / Same-origin cookies| P[Reverse Proxy TLS]
    P -->|HTTP 127.0.0.1:4310| API[Fastify API + Static Web]
    API -->|Runtime role + Forced RLS| DB[(PostgreSQL 18 + pg-boss)]
    DB <-->|Runtime role + Forced RLS| W[Background Worker]
    API -->|GIS ID token verify| GIS[Google Identity]
    W <-->|OAuth / REST| MAIL[Google Workspace & Microsoft 365]
    W -->|Optional| OPT[DNS, Postmaster, HetrixTools, Wiro]
```

- **API (`apps/api`)**: Fastify 5 HTTP server serving both `/api/v1/*` and the compiled React SPA. Enforces same-origin requests, `HttpOnly`/`SameSite=Strict` cookies (`__Host-` in production), CSRF tokens, CSP/Helmet headers, IP and per-workspace rate limits, and health probes (`/api/v1/health/live`, `/api/v1/health/ready`). Never submits outbound mail directly.
- **Worker (`apps/worker`)**: No public port. Runs pg-boss job queues (`lead-import`, `domain-checks`, `sender-domain-health`, `mailbox-sync`, `blocklist-refresh`, `postmaster-sync`, `ai-task`, `company-research`), the mailbox sync scheduler and the outbound dispatcher. Writes a heartbeat file for container health checks.
- **Database (`packages/db`)**: PostgreSQL 18 with Drizzle ORM and 58 reviewed SQL migrations, three least-privilege roles (`owner`, `runtime`, `backup`), transaction-local forced RLS on every customer table and transactional `pg-boss` job enqueueing.

### Technology stack

| Layer           | Implementation                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| Runtime         | Node.js 24 LTS (`>=24.12.0 <25`), pnpm 12 (`12.30.1`), TypeScript 6 (strict mode)                           |
| Backend & Queue | Fastify 5, Zod 4 contracts, Pino structured logging with secret redaction, `pg` + Drizzle ORM 0.45, pg-boss |
| Frontend        | React 19, Vite 8, React Router 8, TanStack Query 5, Lucide icons, self-hosted Fontsource variable fonts     |
| Database        | PostgreSQL 18.7 (Alpine), forced Row-Level Security, custom `age`-encrypted `pg_dump` backups               |
| Providers       | `google-auth-library`, `@googleapis/gmail`, `@azure/msal-node`, Microsoft Graph v1.0, DNS (`node:dns`)      |
| Quality & Tests | Vitest (unit, integration, smoke), Playwright + axe-core (desktop & mobile E2E), ESLint 10, Prettier        |
| Deployment      | Multi-stage Alpine `Dockerfile` (non-root, read-only rootfs), Docker Compose v2                             |

## Self-hosting with Docker

ColdOutbox ships a complete, self-contained Docker Compose setup under [ops/selfhost/](ops/selfhost/) that needs no Node.js on the host, no Redis and no external database. Put your existing TLS reverse proxy (Caddy, nginx or Traefik) in front of `127.0.0.1:4310`.

```bash
git clone https://github.com/Abhishek8229/ColdOutbox.git
cd ColdOutbox/ops/selfhost
cp .env.example .env            # Compose settings and generated database passwords
cp app.env.example app.env      # Application settings (PUBLIC_ORIGIN, GOOGLE_CLIENT_ID, BACKUP_AGE_RECIPIENTS)
chmod 600 .env app.env
```

After filling in passwords, `PUBLIC_ORIGIN`, `TRUST_PROXY`, `GOOGLE_CLIENT_ID` and your offline `age` public key (`BACKUP_AGE_RECIPIENTS`):

```bash
docker compose build
docker compose up -d --wait
docker compose run --rm ops doctor
docker compose run --rm ops backup
```

Production startup automatically refuses unsafe defaults: simulated providers, fixture DNS, test sign-in keys, non-HTTPS `PUBLIC_ORIGIN`, weak or placeholder database passwords and private `age` keys in environment variables.

Full operator guides:

- [docs/self-hosting.md](docs/self-hosting.md) — installation, reverse proxy requirements, resource limits and capacity notes
- [docs/backup-and-recovery.md](docs/backup-and-recovery.md) — `age`-encrypted backups, restore drills, recovery holds, upgrades and rollbacks
- [docs/operations.md](docs/operations.md) — monitoring (`ops status`), abuse controls, workspace quarantine, secret rotation and failure playbook

## Local development

### Prerequisites

- **OS:** Windows 11 or Linux (tested locally on Windows and in Linux CI; macOS should work but is untested).
- **Node.js:** [Node.js 24 LTS](https://nodejs.org/) (`>=24.12.0 <25`).
- **Package manager:** `pnpm` (pinned to `12.30.1` via `packageManager` in `package.json`; enabled via Corepack or pnpm 10+).
- **Docker:** [Docker Desktop](https://www.docker.com/products/docker-desktop/) or Docker Engine with Compose v2 (Linux containers).

### First run

```powershell
pnpm install --frozen-lockfile
pnpm setup:local
pnpm db:migrate
pnpm dev
```

- `pnpm setup:local` creates `.env` with freshly generated passwords (never overwriting existing values), starts PostgreSQL 18.7 in a dedicated Compose project (`coldoutbox`) on `127.0.0.1:54329` and bootstraps separate owner and runtime roles.
- `pnpm db:migrate` applies all pending SQL migrations in one transaction and installs the `pg-boss` schema.
- `pnpm dev` starts the API (`127.0.0.1:4310`), the background worker and the Vite web dev server (`http://localhost:5310`, proxying `/api` to the API).

Stop `pnpm dev` with Ctrl+C. Stop the database with `pnpm db:down`. Delete local database state with `pnpm db:reset`. If ports conflict, adjust `COLDOUTBOX_DB_PORT`, `API_PORT` or `WEB_DEV_PORT` in `.env` (update the port in all three `DATABASE_*_URL` values when changing `COLDOUTBOX_DB_PORT`).

### Google sign-in

Interactive sign-in uses Google Identity Services (popup mode) with your own OAuth **Web application** client ID (no client secret or API key is used):

1. In Google Cloud Console, create an OAuth client of type **Web application**.
2. Add Authorized JavaScript origins: `http://localhost`, `http://localhost:5310` and `http://127.0.0.1:5310` (for production, add your exact `PUBLIC_ORIGIN`). No redirect URI is needed for sign-in.
3. Set `GOOGLE_CLIENT_ID=<your-client-id>` in `.env` and restart `pnpm dev`.

Open <http://localhost:5310/>. Without `GOOGLE_CLIENT_ID`, the sign-in screen explains that sign-in is not configured and nothing else fails.

> Chrome may log a harmless report-only `Cross-Origin-Opener-Policy` console warning from Google's popup pages while signing in; sign-in still succeeds ([docs/provider-feasibility.md](docs/provider-feasibility.md#console-warning-in-popup-mode-checked-2026-12-19)).

### Mailboxes

Google sign-in never grants mailbox access. By default `MAILBOX_PROVIDERS=off` and `OUTBOUND_SENDING=off`.

To try mailbox sync, campaigns, sending, replies, bounces and placement tests locally without a real mailbox:

1. Generate a 32-byte sealing key: `node -e "console.log('k1:' + require('crypto').randomBytes(32).toString('base64'))"`
2. Add `MAILBOX_PROVIDERS=simulated`, `OUTBOUND_SENDING=simulated`, `MAILBOX_SIMULATOR_URL=http://127.0.0.1:4399`, `MAILBOX_TOKEN_KEYS=k1:<key>` and `MAILBOX_TOKEN_KEY_ID=k1` to `.env`.
3. Run `pnpm mail:simulator` in a separate terminal alongside `pnpm dev`.

See [docs/mailboxes.md](docs/mailboxes.md) and [docs/sending.md](docs/sending.md) for full simulator walkthroughs, encryption key rotation (`pnpm mailbox:rotate-keys`) and live Google Workspace / Microsoft 365 setup.

### Development status page and migrations

- Open <http://127.0.0.1:5310/dev/status> in development to inspect API, database and worker health and run a synthetic queue job. Diagnostics are automatically disabled in production.
- Health endpoints: `GET /api/v1/health/live` and `GET /api/v1/health/ready`.
- `pnpm db:migrate` applies pending migrations atomically and checks SHA-256 hashes of all applied files. Never edit an applied migration; add a new migration instead.

## Environment and external providers

Every external integration except Google sign-in is **optional and disabled by default**. Complete templates live in [.env.example](.env.example) (local development) and [ops/selfhost/app.env.example](ops/selfhost/app.env.example) (Docker production).

| Integration            | Required?                 | Activation setting                        | Purpose                                                                                              |
| ---------------------- | ------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Google Sign-In (GIS)   | Required to sign in       | `GOOGLE_CLIENT_ID`                        | User authentication only (no mail scopes)                                                            |
| Google Workspace Mail  | Optional (for Gmail send) | `MAILBOX_PROVIDERS=live`                  | Separate Google Cloud project; `gmail.readonly` + optional `gmail.send` ([guide](docs/mailboxes.md)) |
| Microsoft 365 Mail     | Optional (for M365 send)  | `MAILBOX_PROVIDERS=live`                  | Entra ID app; `User.Read`, `Mail.Read`, `offline_access`, optional `Mail.Send`                       |
| Outbound Sending       | Optional (off by default) | `OUTBOUND_SENDING=live`                   | Enables worker dispatch after explicit per-mailbox send consent ([guide](docs/sending.md))           |
| DNS Domain Checks      | On by default (`dns`)     | `DOMAIN_CHECKS=dns\|off`                  | Recipient mail-route checks and sender SPF/DKIM/DMARC/MX lookups                                     |
| HetrixTools Blocklists | Optional (off by default) | `BLOCKLIST_MONITOR=live`                  | Workspace-owned API key for domain blocklist monitoring ([guide](docs/deliverability.md))            |
| Google Postmaster v2   | Optional (off by default) | `POSTMASTER_TOOLS=live`                   | Separate OAuth client; read-only `postmaster.traffic.readonly` ([guide](docs/deliverability.md))     |
| Simple Analytics       | Optional (off by default) | `WEBSITE_ANALYTICS=live`                  | Aggregate visit counts per mailbox `ref` code ([guide](docs/website-attribution.md))                 |
| Wiro AI & Research     | Optional (off by default) | `AI_DRAFTS=live`, `COMPANY_RESEARCH=live` | Optional draft generation and SSRF-checked public page reading ([guide](docs/ai-and-results.md))     |

## Testing

All automated tests use synthetic data, temporary PostgreSQL databases and local provider doubles—no live Google, Microsoft, DNS, AI or payment calls are made.

| Command                          | What it runs                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------- |
| `pnpm format:check`, `pnpm lint` | Prettier formatting and ESLint with type-aware rules (`--max-warnings 0`)                           |
| `pnpm typecheck`                 | Strict TypeScript across all workspaces                                                             |
| `pnpm docs:check`                | Markdown lint, relative link and anchor verification, and PRD scope register check                  |
| `pnpm db:check`                  | Verifies committed SQL migrations match the Drizzle schema (no database needed)                     |
| `pnpm test`                      | Vitest unit tests (`packages/core`, `runtime`, `api`, `web`)                                        |
| `pnpm test:integration`          | Integration tests on temporary PostgreSQL databases (RLS, imports, sync, sending, upgrades, ops)    |
| `pnpm build`                     | Production build of all packages, API, worker and static web app                                    |
| `pnpm test:smoke`                | Starts built API and worker, verifies health probes, heartbeat, synthetic job and graceful shutdown |
| `pnpm test:e2e`                  | Playwright browser suite (desktop and mobile viewports + axe-core accessibility)                    |
| `pnpm selfhost:rehearsal`        | Full Docker Compose install, 12,050-lead seed, encrypted backup, restore and recovery-hold drill    |
| `pnpm verify`                    | Runs the full local verification sequence                                                           |

Integration, smoke and browser tests require `pnpm setup:local` first; smoke and E2E tests run against `pnpm build`. For E2E tests, install Chromium once with `pnpm exec playwright install chromium`.

## Repository structure

```text
apps/
  api/        Fastify 5 API, static SPA serving, auth, imports, OAuth callbacks, opt-out and health probes
  web/        React 19 + Vite 8 browser application
  worker/     Background worker (pg-boss queues, mailbox sync, outbound dispatcher) and `ops` CLI
packages/
  contracts/  Shared Zod request/response schemas
  core/       Pure domain rules (roles, lead checks, SPF/deliverability, campaigns, approvals, scheduling)
  db/         Drizzle schema, 58 SQL migrations, forced RLS, transactions and pg-boss queue setup
  providers/  Google Identity, Gmail, Microsoft Graph, Postmaster, DNS, HetrixTools, Simple Analytics, Wiro
  runtime/    Environment validation, secret sealing (AES-256-GCM), redacted logging and graceful shutdown
ops/
  local/      Local development PostgreSQL 18.7 Docker Compose setup
  selfhost/   Production Docker Compose stack, role init script and environment templates
docs/         Feature, provider, self-hosting, backup/recovery and operations guides
scripts/      Local setup, simulators, self-hosting rehearsal and CI validation scripts
tests/        Integration, smoke, benchmark and Playwright E2E test suites
```

## Documentation

- [PRD.md](PRD.md) — product requirements and scope register
- [ARCHITECTURE.md](ARCHITECTURE.md) — engineering design, safety boundaries, data model and release criteria
- [PROGRESS.md](PROGRESS.md) — stage status, verification history and open items
- [docs/self-hosting.md](docs/self-hosting.md) — Docker Compose installation and configuration
- [docs/backup-and-recovery.md](docs/backup-and-recovery.md) — encrypted backups, restore drills, upgrades and rollback
- [docs/operations.md](docs/operations.md) — monitoring, abuse controls, secret rotation and incident playbook
- [docs/mailboxes.md](docs/mailboxes.md) — mailbox OAuth setup, sync and key rotation
- [docs/campaigns.md](docs/campaigns.md) — campaign builder, approvals and simulation
- [docs/sending.md](docs/sending.md) — dispatch rules, limits, Compose, replies, opt-out and placement tests
- [docs/deliverability.md](docs/deliverability.md) — SPF/DKIM/DMARC checks, bounces, auto-replies, HetrixTools and Postmaster Tools
- [docs/ai-and-results.md](docs/ai-and-results.md) — Results, A/B tests, External AI, optional Built-in AI and research
- [docs/website-attribution.md](docs/website-attribution.md) — optional static mailbox-level website links and Simple Analytics
- [docs/provider-feasibility.md](docs/provider-feasibility.md) — Google and Microsoft OAuth policy, quota and verification research

## Current limitations

- **Live providers unverified:** Google Workspace mail, Microsoft 365 mail, live outbound sending, live DNS/HetrixTools/Postmaster Tools, live Simple Analytics, live Wiro AI and live Razorpay have been tested only against simulated doubles and synthetic fixtures. All live external integrations stay `off` by default.
- **Public multi-tenant OAuth approvals:** Serving external public users with Gmail read/send scopes requires Google brand verification, restricted-scope verification (`gmail.readonly`) and an annual third-party CASA security assessment. Personal or single-organization Google Workspace use can follow Google's Internal/Personal/Trusted-app rules ([docs/provider-feasibility.md](docs/provider-feasibility.md)).
- **No published container image or production deployment yet:** Build the image from source (`Dockerfile`). Capacity on any target host must be measured before deploying alongside existing workloads ([docs/self-hosting.md](docs/self-hosting.md#capacity-and-the-shared-aws-host)).
- **Incomplete UI areas:** The standalone Writing & AI management screen (for adding writing samples or saving a workspace Wiro key) and the hosted-AI credit purchasing UI were removed in the post-S10 revamp. **AI Overview** is a read-only preview screen with no backend model connected yet.
- **Data retention policies:** Staged import rows expire after 24 hours and trial network digests after 90 days, but broader automated retention and self-service account deletion remain unimplemented operator decisions ([docs/operations.md](docs/operations.md#data-lifetime)).

## Contributing and security

- Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before contributing.
- Report security issues privately via [SECURITY.md](SECURITY.md) — never open a public issue with vulnerability details.
- For coding agents working in this repository, see [AGENTS.md](AGENTS.md).

## License

ColdOutbox is released under the [MIT License](LICENSE), Copyright (c) 2026 Abhishek Kumar Tiwari. Third-party dependencies, fonts and base-image software retain their respective licenses; see [docs/dependency-licenses.md](docs/dependency-licenses.md).
