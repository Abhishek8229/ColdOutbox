# ColdOutbox

**Cold email made simple. Built for inboxes. No cost to start. Low cost to run.**

ColdOutbox is an open-source ([MIT](LICENSE)), self-hostable cold email management platform. A person brings their own contacts, connects their own mailboxes, prepares a campaign, approves exactly what will be sent and handles replies in one place. The whole job works without AI. The most important result is knowing who will receive what, why it is allowed and when sending will stop.

## Status

**Built and merged: stages S00 to S10 and the final revamp.** You can sign in with Google, manage a private workspace and team, import and track leads, read mailboxes, check domains and protection, write one-off emails, build campaigns with exact drafts, approvals and a simulation, send through a worker that repeats every check, see results, use optional AI and self-host the whole thing with encrypted backups. Every behaviour has been checked with synthetic data and simulated providers only. **Live mailboxes, live sending, live AI, live payments and Google Postmaster Tools remain unverified and off by default, nothing is deployed, and there is no release yet.** Treat it as pre-release software; open items are in [PROGRESS.md](PROGRESS.md).

![Workspace home with setup steps, recent activity and sending status, using synthetic data](docs/images/workspace-home.png)

![Leads table using synthetic data](docs/images/leads.png)

- [PRD.md](PRD.md) is the product contract.
- [ARCHITECTURE.md](ARCHITECTURE.md) is the engineering design and build sequence (S00 to S10).
- [PROGRESS.md](PROGRESS.md) records what has been built and verified.
- [AGENTS.md](AGENTS.md) holds the rules for coding agents.

## Core behaviour

The [product requirements](PRD.md) list all confirmed features. The central ones:

- A worker rechecks approval, stop state, opt-outs, holds and limits before every send, and holds anything uncertain.
- Replies are written and sent by a person from the connected mailbox; results come from recorded events only.
- AI drafting is optional. Every manual path works without AI or payment.

## Privacy and deliverability principles

- No open or click tracking, tracking pixels, rewritten links, hidden markers or analytics parameters. One narrow, optional exception: a static website link per sending mailbox with one `ref` code that names the mailbox, never a recipient ([docs/website-attribution.md](docs/website-attribution.md)).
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

Local automated tests use synthetic data. Interactive sign-in needs your own Google OAuth web client ID. You can try mailbox sync using the simulator without a paid mailbox. Real mailbox access requires separate configuration and consent.

### First run

```powershell
pnpm install --frozen-lockfile
pnpm setup:local
pnpm db:migrate
pnpm dev
```

- `pnpm setup:local` creates `.env` with generated passwords (never overwriting existing values), starts PostgreSQL 18 in a dedicated Docker Compose project called `coldoutbox` on `127.0.0.1:54329`, and creates the database with separate owner and runtime roles.
- `pnpm db:migrate` applies migrations and installs the job queue schema.
- `pnpm dev` starts the API, the worker and the web dev server. The API and worker restart only when a source file under `src` really changes (`scripts/dev-watch.ts`). Plain `node --watch` also restarted them when a dependency was merely read on Windows, which dropped the request in flight and showed a 502.

### Google sign-in

Sign-in uses Google Identity Services with your own OAuth **web** client ID. No client secret or API key is used.

1. In your own Google Cloud project, create an OAuth client of type _Web application_.
2. Add these Authorized JavaScript origins: `http://localhost`, `http://localhost:5310` and `http://127.0.0.1:5310`. No redirect URI is needed.
3. Put the client ID in `.env` as `GOOGLE_CLIENT_ID=...`. `pnpm setup:local` never overwrites it. Restart `pnpm dev` after changing it.

Open <http://localhost:5310/>. Signed out, it shows the product page; choose **Sign in** (or open <http://localhost:5310/sign-in>) and then **Continue with Google**. Keep one sign-in on one host: cookies for `localhost` and `127.0.0.1` are separate. Without a client ID, or with one that does not look like a Google web client ID, the sign-in screen says that sign-in is not set up and nothing else breaks.

Chrome may log "Cross-Origin-Opener-Policy policy would block the window.postMessage call" while the Google popup is open. It comes from a report-only policy on Google's pages, blocks nothing and needs no change. See [the provider record](docs/provider-feasibility.md#console-warning-in-popup-mode-checked-2026-12-19).

Production additionally needs `PUBLIC_ORIGIN` (an `https://` origin). Cookies then use the `__Host-` prefix and `Secure`. Behind a reverse proxy, set `TRUST_PROXY` to the proxy's address so rate limits apply per client.

### Checking sign-in and teams by hand

Automated tests never use a real Google account. To check the live flow, use two of your own Google accounts in two separate browser profiles (or one normal and one private window), both on `http://localhost:5310`.

1. **Separate workspaces.** Sign in with account A in profile 1 and account B in profile 2. Each lands in its own private workspace with only itself on the Team page. As an owner, open the profile menu (your initials, top right), choose **Workspace settings** and **Rename workspace** to tell the two apart. Copy A's workspace address from the address bar and open it in profile 2: B sees "You no longer have access to this workspace" and nothing of A's.
2. **Invitation.** In profile 1, open Team, enter B's address, choose a role and select **Create invitation link**. Copy the link. In profile 2, open it, check the workspace, inviter and role, and select **Join**. B now has both workspaces in the workspace switcher at the top of the sidebar. Opening the same link again says it has already been used.
3. **Role change.** In profile 1, change B's role on the Team page. In profile 2, reload: the home page shows the new role, and as Viewer or Reviewer the Activity icon in the top bar disappears.
4. **Removal.** In profile 1, select **Remove** next to B and confirm. In profile 2, reload: B no longer has access, and the switcher no longer lists A's workspace.
5. **History.** In profile 1, open Activity (the history icon in the top bar). Each step above appears with who did it, when, the reason and a request ID, and with no email addresses or links.

### Importing leads

Open **Imports** and choose **Import a file**, or drop a CSV or .xlsx file on the page.

1. **Upload.** Up to 25 MB and 25,000 rows per file (`IMPORT_MAX_MB`, `IMPORT_MAX_ROWS`). UTF-8, UTF-16 and Windows-1252 files and comma, semicolon, tab and pipe separators are detected. Older .xls files, macro workbooks and password-protected files are refused with a reason. Formulas are never run.
2. **Match columns.** Headings are matched to lead fields whatever their case or separators (`First Name`, `first_name` and `firstName` all match). Check the sample values and change any choice. Columns that match no standard field are kept as **Extra Information** (custom fields, usable as `{{custom.Field name}}`) unless you discard them; the summary shows how many columns are standard fields, Extra Information or discarded. Choices are remembered for the next file with the same headings, and a remembered choice from before Extra Information that left columns out asks you to decide again. Saving Extra Information never shares it with AI.
3. **Review.** The preview shows how many rows would create new leads, add details to existing ones, change nothing, repeat an earlier row or cannot be imported, plus everything worth a look: shared mailboxes, temporary inboxes, domains that differ from the company, possible duplicates, earlier outreach and refusals. Values that differ from an existing lead are listed per field; ColdOutbox keeps the existing value unless you choose the file's. Download every row to check as a CSV.
4. **Import.** Enter the **Lead source** (required, for example GetLeads, Instantly, LinkedIn or Manual Research; rows with their own Source column keep it, and tags are separate and optional) and press **Import**. Saving column choices in step 2 only updates the preview; nothing is imported before this step. The import either finishes completely or changes nothing, and can be retried. Re-importing the same file never creates duplicates, and a file that changes nothing says so.

Addresses are compared case-insensitively without removing dots or plus tags. A valid format never means the mailbox exists. Supplier verification labels (VALID, good, catch-all) are kept as the supplier's claim with their source, never as a ColdOutbox check. A refusal recorded in a file puts the address on the workspace's do-not-contact list, which survives archiving and later imports. Rows a file marks as archived are imported as archived. An appended note that would take a lead's notes past 10,000 characters is not merged: the existing notes stay, the preview and report say so, and the new note is kept with its source record. That note, and the whole text of any imported note that had to be shortened, is shown on the lead under Additional imported notes and exported in its own column (numbered further columns when one cell cannot hold it), and re-importing an export keeps it. Staged rows of a finished import are removed after 24 hours; the leads and their source records stay.

### Domain checks and do-not-contact

After an import, the worker checks each new email domain in the background: whether the domain exists and how it says it receives mail (mail servers, an address fallback, an explicit refusal, or no route). An unfinished lookup is shown as unknown and retried later; it is never treated as a missing domain. These checks look at domains only. ColdOutbox never connects to a mail server and never claims a mailbox exists. They use this machine's DNS servers, so a self-hosting operator can set `DOMAIN_CHECKS=off` (for the API and the worker) to skip them. Names reserved for testing, such as `.example`, internal names such as `.internal` or `.corp`, and anything without a public suffix are never looked up.

Any owner or operator can mark an address **Do not contact** from the lead panel. The entry stays through archiving, re-imports and later campaigns, and stores only a per-workspace hash of the address. Only an owner can withdraw a manual entry made by mistake, with a reason; a refusal recorded in an imported file cannot be withdrawn.

### Working with leads

- **Find.** Search, **Filters** (lists, needs attention, sources, tags, stages, domain results, recent imports, priority, supplier result, outreach before import, with counts) and sorting share one filter; active filters show as chips you can remove one by one. The address keeps it, so a filtered table can be bookmarked. **Save view** stores the filters for everyone in the workspace. **Columns** chooses what this browser shows.
- **Edit.** Open a lead to change its details, stage, priority and tags, and its **Extra Information** (a collapsed section of the lead panel). If someone else saved the lead in the meantime, your change is refused and you can load their version. The email address is the lead's identity and cannot be edited.
- **Add.** **Add a lead** creates one lead by hand, recorded as its own source.
- **Delete.** The trash button on a row, **Delete** in the lead panel or **Delete selected** moves leads to the **Recycle Bin** after a confirmation that lists what stops: unsent campaign messages are cancelled, confirmed manual emails are held, and a message already being handed to the provider is reported, never claimed as stopped. Deleting is separate from Archive. Restoring brings a lead back with its Extra Information and memberships and restarts nothing; do-not-contact entries always stay. For one lead, **Restore and review pending outreach** then lists the steps the deletion cancelled, and you choose which may go out again (see [Recycle Bin](docs/deliverability.md#recycle-bin-137)).
- **Bulk changes.** Tick leads, or tick the page and choose **Select all matching**, then choose an action and **Review change**. The server counts what would change before anything happens, and the change is applied only if that count still matches. Each lead the change reached shows it in its own history, as well as the workspace history.
- **Export.** **Export** downloads the current filter, or the bulk bar downloads the selection, as a CSV that opens safely in a spreadsheet (formula-looking values are prefixed with an apostrophe) and re-imports with no changes. The file carries each lead's stage and every list it is on; importing it matches them to stages and lists by name (any case), creates the ones a workspace does not have (the preview names them), treats a different stage as a conflict you decide, and only ever adds list memberships. List names cannot contain `;` or `|`, which separate them in the file. The file is written while it downloads, so large exports need little server memory; up to 100,000 leads per file, two exports at a time, and a download that stops being read for `EXPORT_STALL_SECONDS` (default 60) is given up. One import can add at most 20 new stages and 100 new lists.
- **Lists.** Make a list on the **Lists** page, from a lead's panel (tick a list to add the lead, untick to take it off) or from the bulk bar (**Add to a list**, then **New list…**). A lead can be on several lists.
- **Telling them apart.** A **stage** is where a lead is in your process (one per lead). **Lists** are groups you make (many per lead). **Tags** (shown with #) are free labels from files or added by you. A **source** is where the lead came from, set on import. A **saved view** is a set of filters under a name.
- **Stages and lists page.** Rename, reorder and remove stages, manage lists, and rename tags and sources. Stages, lists and tags never decide whether a lead may be contacted.
- **Screen space.** On a desktop the table uses the full width of the window, the filters open over it only when you need them, and **Columns** chooses what is shown.

### Mailboxes

If **Mailboxes** says connections are not set up and **Inbox** shows zero conversations, check the mailbox configuration first. Google sign-in alone leaves mailbox access off. A workspace owner connects a work mailbox separately. The read-only inbox shows lead conversations from mailboxes the user has permission to read.

To try this without a real mailbox, follow [the simulator setup](docs/mailboxes.md#trying-it-locally-with-the-provider-double) and run `pnpm mail:simulator` in a separate terminal. The guide also covers encryption keys, key rotation (`pnpm mailbox:rotate-keys`) and live Google Workspace and Microsoft 365 registration. Personal Gmail and Outlook.com mailboxes are unsupported.

### Deliverability and protection

**Deliverability** shows each sending domain's SPF, DKIM, DMARC and MX records, HetrixTools blocklist results and each mailbox's readiness, kept apart from proof that a real message passed. **Protection** holds the workspace do-not-contact list, holds on people and companies, and recipient history from mail. **Companies** groups leads by company, and **Recycle bin** restores archived leads without clearing a block. See [docs/deliverability.md](docs/deliverability.md), including how to try it locally with simulated providers (`BLOCKLIST_MONITOR=simulated`, `DOMAIN_CHECKS=fixture`).

### Campaigns and approvals

**Campaigns** builds a campaign step by step: audience from lists or leads, explicitly chosen sending mailboxes, the initial email with zero, one or two follow-ups, the schedule and limits, then pre-launch checks, permission evidence and a simulation. **Approvals** reviews the exact drafts under each campaign's own supervision. See [docs/campaigns.md](docs/campaigns.md).

Since the final revamp (after S10), each campaign chooses its writing method: **Manual** (by hand, from a template or a saved structure), **External AI** (a batch of selected fields exported to another tool and its answers imported back; the batch freezes exactly what it shared, and a draft whose recipient changed since waits for review) or **Built-in AI** (optional, below). The schedule uses **Simple** mode with one sending mailbox and **Advanced** mode with several, and a sending pattern (randomized by default for new campaigns, fixed, or a custom interval) that spreads the planned times; campaigns saved before patterns keep their original fixed pace. After an outage the worker re-plans the backlog once instead of sending it together. A campaign can be deleted after a typed confirmation; its sent history, leads and do-not-contact entries stay. People are shared equally between the chosen mailboxes, and the Senders, Messages and Schedule and limits steps show recipients per mailbox. Optional mailbox-specific website attribution (off by default for every mailbox and campaign) fills `{{portfolio_link}}` with the link of the mailbox assigned to each person; see [docs/website-attribution.md](docs/website-attribution.md).

### Sending, replies and placement tests

Sending is off unless the operator sets `OUTBOUND_SENDING` (`off` by default, `simulated` for the local mailbox double, `live` only after the provider checks). A campaign's **Sending** page launches the eligible, approved people after a confirmation, shows what is scheduled, held, sent or uncertain and why, and pauses, resumes or cancels. The worker checks every message again just before it goes out. **Emergency stop** in the top bar stops all new sending in the workspace. The inbox sends confirmed manual replies and hands an interested conversation off for forwarding by hand. **Notifications** lists new replies, disconnected mailboxes, uncertain sends and safety pauses.

Since the final revamp: **Compose** writes one email to one person without a campaign, saved as a private draft, sent now or scheduled, after the same exact preview and worker checks as campaign messages; it shows the person's earlier emails, replies and scheduled email together, warns about earlier contact and never overrides do-not-contact. Replies to a Compose email are kept in the inbox through that email's own thread and raise a notification once; recipients who are not leads are listed under **Manually saved leads** and never added to the regular leads unless a person chooses to. **Global Limits** (top bar) sets daily limits per workspace, domain and mailbox shared by every campaign, manual email, reply and test, and **Sending Activity** shows what was sent today, what happened before and what is planned, with the capacity left under those limits. **Deliverability → Manual placement tests** sends one message to an authorized test address and records what a person saw. See [docs/sending.md](docs/sending.md), including how to try everything with the mailbox simulator.

### Results, A/B tests and optional AI

**Results** counts what happened from recorded events: people contacted, initial emails and follow-ups accepted by the provider (never called delivered), refused and uncertain sends, human replies (automatic replies kept apart), positive responses and recorded outcomes, with filters for campaign, mailbox and dates, activity per mailbox and the people behind each number. A campaign can compare two versions of its messages (A/B test); each person gets one variant only. A lead's panel shows its timeline and lets a person record outcomes, and the inbox lets a person label human replies. AI writing and company research are optional and off unless the operator sets `AI_DRAFTS` and `COMPANY_RESEARCH` (`simulated` for local demonstrations). The standalone **Writing and AI** page, which held writing samples and the workspace's own provider key, was removed in the final revamp; the browser currently has no screen to add samples or save the key, while their server endpoints remain. Each field a campaign may share with Built-in AI or External AI is chosen per campaign, and the server refuses contact details, notes, identifiers, history, opt-out state and hiring signals. Manual writing and text pasted from another tool always work. See [docs/ai-and-results.md](docs/ai-and-results.md).

### Free trial, drafting units and one-time purchases

Hosted AI drafts are paid with drafting units: a free trial of ten drafts (once per Google account and per network) or one-time packs bought from an owner. Both are off unless the operator sets `HOSTED_AI`, `TRIAL_GRANTS` and `PAYMENTS` with explicit spending limits (`simulated` and the local payment simulator for development; no money moves). **Writing and AI → Credits and purchases** showed (until the final revamp) the trial, balances, usage history, requests in progress, packs and receipts. Every draft shows who pays and what leaves ColdOutbox before it is written. See [docs/credits-and-payments.md](docs/credits-and-payments.md).

**Superseded in part (final revamp).** The hosted AI monetization model is being discontinued: the **Credits and purchases** screen and buying packs were removed from the browser on purpose. A balance shows in the top bar only where hosted drafting is on or units remain, and the trial, budget and payment backend is unchanged and off by default until a later decision removes or replaces it.

### Self-hosting, backups and operations

To run your own installation with Docker Compose, without Node.js on the host, follow [docs/self-hosting.md](docs/self-hosting.md). Backups, restore, upgrade and rollback are in [docs/backup-and-recovery.md](docs/backup-and-recovery.md); monitoring, abuse controls, quarantine, secret rotation and the failure playbook in [docs/operations.md](docs/operations.md). From a checkout, `pnpm ops:doctor` checks the local setup, `pnpm ops:status` shows installation-wide counts and `pnpm ops <command>` runs any operator command (`pnpm ops help`). `node scripts/selfhost-rehearsal.ts --image <tag>` runs the whole install, backup and restore drill with disposable containers; add `--previous-image <tag>` to rehearse the upgrade and rollback.

### Development status page

Open <http://127.0.0.1:5310/dev/status> for the development status page. It shows the web app, API, database and worker state as measured, and lets you run a synthetic job through the queue. The API listens on <http://127.0.0.1:4310/>. Health checks are at `/api/v1/health/live` and `/api/v1/health/ready`.

Stop `pnpm dev` with Ctrl+C. Stop the database with `pnpm db:down`. `pnpm db:reset` deletes the local database volume and all local data.

If a port is taken, change `COLDOUTBOX_DB_PORT`, `API_PORT` or `WEB_DEV_PORT` in `.env`. When you change the database port, update the port in the three `DATABASE_*_URL` values too.

### When a migration fails

`pnpm db:migrate` applies all pending migrations in one transaction, so a failed run leaves the schema as it was. Every later step (job queue schema, queues, grants) is safe to repeat. Fix the cause and run it again.

If it reports that an applied migration does not match its file, someone edited a migration after it was applied, or the database is newer than the code. Never edit an applied migration. Restore the original file, or for a local database run `pnpm db:reset` (this deletes local data), and make further changes as a new migration.

The development status page and synthetic jobs are only available when `APP_ENV` is `development` or `test` and the API listens on a loopback address. They also refuse requests whose `Host` is not a loopback name. The worker's heartbeat interval (`WORKER_HEARTBEAT_SECONDS`, default 10) must stay well below the API's stale threshold (`WORKER_STALE_AFTER_SECONDS`, default 30).

## Testing

**Stage work from S04 onward.** Build the entire stage first. Run only the smallest checks that cover the changes locally. Push once and open one pull request. The agent reports the commit and PR link, then stops. The owner monitors full GitHub CI and requests any fixes or merge separately. See the [stage workflow](AGENTS.md#stage-workflow).

The commands below are a reference. Local `pnpm verify` is optional and outside the routine stage workflow.

| Command                          | What it runs                                                                                                                                                                                                                                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`, `pnpm lint` | Prettier and ESLint with type-aware rules.                                                                                                                                                                                                                                                            |
| `pnpm typecheck`                 | Strict TypeScript across every package.                                                                                                                                                                                                                                                               |
| `pnpm docs:check`                | Markdown structure, relative links and anchors, and the PRD scope register.                                                                                                                                                                                                                           |
| `pnpm db:check`                  | The committed SQL migrations match the Drizzle schema. Needs no database.                                                                                                                                                                                                                             |
| `pnpm audit --prod`              | Known advisories in production dependencies. Needs the npm registry, so a new advisory can fail it without a code change.                                                                                                                                                                             |
| `pnpm test`                      | Unit tests.                                                                                                                                                                                                                                                                                           |
| `pnpm test:integration`          | Database, migration, row security, sign-in, session, team, import, lead, mailbox, sync, inbox, queue, worker, shutdown and API tests on real PostgreSQL, including the 34-column legacy fixture, a 12,000-row import, upgrades from populated earlier releases and the local mailbox provider double. |
| `pnpm build`                     | Production build of every package and the web app.                                                                                                                                                                                                                                                    |
| `pnpm test:smoke`                | Starts the built API and worker, checks readiness, heartbeat, a synthetic job and clean shutdown.                                                                                                                                                                                                     |
| `pnpm test:e2e`                  | Browser tests with Playwright on desktop and phone sizes, including accessibility checks with axe-core.                                                                                                                                                                                               |
| `pnpm verify`                    | All of the above in order, with test counts.                                                                                                                                                                                                                                                          |

Integration, smoke and browser tests need `pnpm setup:local` first. They create their own temporary databases and roles and remove them afterwards. Browser tests need Chromium once: `pnpm exec playwright install chromium`. Smoke and browser tests run the production build, so run `pnpm build` before them.

All tests use synthetic data and local processes only. Sign-in tests use a signing key generated for each run instead of Google's; the API accepts such keys only when `APP_ENV=test`. Browser tests serve a local stand-in at Google's script address, so no test needs a real Google account or network access to Google.

## Repository structure

```text
apps/
  api/        Fastify API. Serves the built web app, health checks and development diagnostics. src/imports reads CSV and XLSX files.
  web/        React and Vite app with sign-in, workspaces, teams, activity, imports, leads, mailboxes, the read-only inbox and the development status page.
  worker/     Background worker for imports, domain checks, mailbox sync and other queued jobs. No public listener.
packages/
  contracts/  Request and response schemas shared by the API and the web app.
  core/       Pure business rules: roles, permissions, membership, lead fields, address checks, merging, follow-up options, campaign drafts, approvals and the forecast.
  db/         Schema, migrations, row security, transactions, the pg-boss job queue and query functions.
  providers/  Google ID token verification and adapters for Google Workspace and Microsoft 365 mailboxes.
  runtime/    Configuration validation, logging with redaction and graceful shutdown.
ops/local/    Docker Compose file for the local database.
ops/selfhost/ Docker Compose, first-start script and settings examples for self-hosting (Dockerfile at the root).
scripts/      Setup, verification, documentation and CI gate scripts.
tests/        Integration, smoke and browser tests, and the test database harness.
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Current limitations

- Mailbox connections, sync, sending, manual replies and placement tests (S06) have been checked with the simulator only. Live consent, sync, sending, renewal and revocation remain unverified, and `OUTBOUND_SENDING` stays `off` by default.
- Delivery reports, automatic replies, DNS results and HetrixTools results (S04) have been checked with synthetic data and simulated providers only.
- Campaign checks, approvals, the forecast (S05) and dispatch (S06) have been checked with synthetic leads and simulated mailboxes only.
- AI drafts, reply label suggestions and company research (S07) have been checked with the local simulated writer and simulated pages only. No live Wiro request or live page read has been made; `AI_DRAFTS` and `COMPANY_RESEARCH` stay `off` by default.
- The status page data and synthetic jobs exist only in development and test environments. Production mode serves the built page and health checks; the page then explains that diagnostics are turned off.
- The self-hosting image, Compose setup, backups, restore, upgrade and rollback (S09) were rehearsed locally and in CI with synthetic data only. No image is published and nothing is deployed; the shared AWS host has not been measured. Retention and deletion rules beyond those already built await the owner's decision ([docs/operations.md](docs/operations.md#data-lifetime)).
- Google Postmaster Tools (S10) has been checked against the local Google double only. `POSTMASTER_TOOLS` stays `off` by default; see [docs/deliverability.md](docs/deliverability.md#gmail-postmaster-tools-206-s10).
- The final revamp (Compose, global limits and Sending Activity, sending patterns, writing methods, Extra Information, lead and campaign deletion, outreach resumption, equal distribution and website attribution, migrations 0035–0046) was checked locally with synthetic data and simulated providers only; open review items are in [PROGRESS.md](PROGRESS.md#final-revamp-after-s10).

## License

ColdOutbox is released under the [MIT License](LICENSE), Copyright (c) 2026 Abhishek Kumar Tiwari. Third-party dependencies, fonts and images keep their own licences; see [dependency licences](docs/dependency-licenses.md).
