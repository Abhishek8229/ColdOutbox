# ColdOutbox — How we will build it

**Engineering design.** [Product requirements](PRD.md) define the intended behavior. [Progress](PROGRESS.md) records what has shipped to the repository and what remains unverified. The [stage workflow](AGENTS.md#stage-workflow) governs implementation and handoff from S04 onward.

**Start with one application, one background worker and one database.** The browser shows the user what is happening. The server checks permissions and records decisions. The worker continues scheduled work when the browser closes. Both use the same rules. PostgreSQL remembers what happened even after a restart.

[Build sequence](#build-sequence) · [Sending safely](#sending-safely) · [Provider connections](#provider-connections) · [AI and credits](#ai-and-credits) · [Hosting and recovery](#hosting-and-recovery) · [Release checks](#release-checks)

### A quick way to read this plan

A **worker** is a program that handles scheduled tasks. A **queue** is the waiting list for those tasks. A **transaction** saves a group of related changes together or saves none of them. A **tenant** is one customer workspace. A **cursor** is the provider’s bookmark for the last mail change we processed.

For example, when a user approves a reminder, the server saves the approval and the waiting task together. If the recipient replies overnight, the worker records that reply and stops the task. When the user returns, the screen explains why the reminder did not go out.

## Decisions that shape the design

| Question | Starting decision | Trade-off and reason to revisit |
|---|---|---|
| How many services? | One repository with separate feature modules. Run the web server and worker from the same version of one image. | Two processes to supervise. Split a service only if a measured bottleneck or isolation need justifies it. |
| Where does work wait? | Store scheduled actions in PostgreSQL. Use pg-boss for background jobs. | One database to operate. Monitor queue age, database load and storage before considering another queue service. |
| How do we read replies? | Periodically request changes from the provider. Refresh again before a follow-up. | There is a short delay. Consider push notifications later as a prompt to refresh, with polling as a fallback. |
| Who sends? | Only the original connected account through its official provider. | Requires permission and provider review. A user can prepare campaigns while live sending is unavailable. |
| Where does AI run? | Hosted provider or a supported user key, both optional. No resident language model on the shared host. | Requires price and data checks. Manual writing always works. |
| Where does it run? | Develop on Windows with Docker. Ship a portable Compose setup. Evaluate the existing shared host only after measurement. | A single host is inexpensive to operate but can fail. Restore drills and explicit release decisions matter. |

### Stack to validate at the first milestone

This table records the original recommendations. The validated stack below and the lockfile identify what the project actually uses. Record a material substitution with its reason, impact and evidence.

| Part | Choice | Why |
|---|---|---|
| Tooling | TypeScript in strict mode, pnpm workspaces, [Node.js 24 LTS](https://nodejs.org/en/about/previous-releases) | Share types and safety rules across the app. Use the same supported runtime locally and in tests. |
| Browser | React, [Vite](https://vite.dev/guide/), React Router, TanStack Query and Table, Tailwind CSS, accessible components based on Radix | A data-heavy dashboard needs filters, forms and keyboard control. Serve built assets from the web process. No separate rendering server. |
| Server | [Fastify](https://fastify.dev/docs/latest/Reference/LTS/), JSON Schema validation, typed REST endpoints, same-origin secure cookies | Keep one server boundary for login, permissions, file operations and commands. No tokens in browser storage. |
| Database | PostgreSQL 18, node-postgres, [Drizzle](https://orm.drizzle.team/docs/transactions) with reviewed SQL migrations | Enforce uniqueness, permissions and transactions in the database. Keep critical locking queries explicit and tested. |
| Scheduled work | [pg-boss](https://github.com/timgit/pg-boss) using its own schema and an adapter verified to share the same database transaction | A plan and its job must commit together. Broker retries cannot make an external email send exactly once. |
| Identity and mail | Google Identity Services, official Google client libraries, Microsoft MSAL for Node and Graph v1.0 | Use provider sign-in and revocable grants. No mailbox passwords or browser automation. |
| Quality | Vitest, a real temporary PostgreSQL instance, fake provider endpoints, [Playwright](https://playwright.dev/docs/best-practices), axe-core, GitHub Actions | Test the behavior a user sees and real database races. Automated tests never require real recipients or paid keys. |
| Hosting | Docker Compose, encrypted connections through the operator’s existing reverse proxy, encrypted off-host backups | Keep self-hosting portable. No required Redis, managed database, cluster, paid monitoring or central ColdOutbox service. |

**Validated stack (S00, extended in S01).** Node.js 24 LTS, pnpm 12, TypeScript 6.0 (typescript-eslint does not support 7.x yet), React 19 with Vite 8, TanStack Query and React Router 8, Fastify 5 with JSON Schema derived from shared zod contracts, PostgreSQL 18 through node-postgres and Drizzle 0.45, pg-boss 12 with transactional handlers, Vitest, Playwright and axe-core, and `google-auth-library` for ID tokens. S02 adds `csv-parse` and `fflate` (bounded CSV and XLSX reading in the API) and `tldts` (public suffix list for registrable domains in core). S03 adds `@googleapis/gmail` and `@azure/msal-node` in providers; Graph v1.0 is called with `fetch`. Tailwind CSS, Radix and TanStack Table are not used yet: plain CSS tokens and native `select`, `details` and `dialog` elements cover the S00 and S01 screens. They are added when a screen needs them; the S02 lead table is a plain table with server-side sorting, filtering and paging. The frontend revamp after S08 keeps that approach: one stylesheet system of CSS tokens (Hallmark Cobalt, light and dark), lucide-react for icons and self-hosted Familjen Grotesk, IBM Plex Sans and JetBrains Mono fonts, with routes loaded on first visit; still no Tailwind, Radix or TanStack Table. Versions, reasons and revisit triggers are in [PROGRESS.md](PROGRESS.md#technical-decisions).

A React dashboard and one server fit this workload without needing a separate front-end host. A Next.js application could serve the web part but would still need a durable worker. Extra services would consume memory and add failure points on the shared machine. Load tests decide whether this design fits.

## Build sequence

From S04 onward, implement the entire requested stage on one branch. After implementation, check only the affected behavior locally. Push once, open one pull request, report the result and stop. The owner watches GitHub Actions and requests any fix or merge separately. See the [stage workflow](AGENTS.md#stage-workflow).

The table defines what each stage must deliver. Evidence can come from focused checks, the full GitHub suite and separately authorized demonstrations. Opening a pull request hands the stage to the owner. Record it as merged only after confirmation. No stage authorizes a live action.

| Stage | Deliverable | Acceptance evidence |
|---|---|---|
| S00 | Reproducible project and CI | Fresh Windows instructions and Linux CI install locked dependencies, start the web shell, worker and database, run a synthetic job and stop cleanly. A deliberately failing test blocks progress in a controlled rehearsal. |
| S01 | Google-only login, teams, data isolation and provider feasibility | Two accounts cannot access each other. Role revocation takes effect. Record scope, review and cost risks before relying on live APIs. Test with a fake identity provider in isolated tests only. |
| S02 | Import, field checks and lead tracker | Reconcile the 34-field fixture and a 12,000-row fixture. Export, reload and handle malformed rows safely. No import creates send work. |
| S03 | Google and Microsoft mailbox adapters, read-only inbox | Replay inbound, moved, duplicated and out-of-order mail. Demonstrate nine accounts, both provider contracts, reconnection and recovery after missing history. |
| S04 | Domain checks, protection and recipient history | Show incomplete evidence, domain warnings, opt-outs, permanent failures and automatic absences. Reimport and restoration never cancel a block. |
| S05 | Manual campaigns, approvals and simulation | Review exact drafts, previews, limits, conflicting contacts, time zones and a forecast for the campaign's choice of zero, one or two follow-ups. Revisions invalidate approvals. No external effects. |
| S06 | Worker dispatch, manual replies and manual placement tests | With fake providers, prove stop, simultaneous claims, crashes, lost responses, reply races, handoff privacy and same-thread behavior. |
| S07 | Results, variants and optional AI | Entire manual path works without keys. AI uses selected facts only. Labels never send a reply. Reconcile outcome counts against raw events. |
| S08 | Trial, personal keys and one-time top-ups | Simulate concurrent grants, exhausted budgets, delayed Wiro results, duplicate payment notices, refunds and credential revocation. Real purchases remain separately gated. |
| S09 | Portable installation, abuse controls, restore and release rehearsal | Another operator can run a clean copy. Prove backup recovery, rollback, tenant isolation, safe defaults, accessibility and capacity. Separately record any authorized live test results. |
| S10 | Google Postmaster Tools, last | Show dated data for a verified domain. Handle missing, delayed and unauthorized data. Repeat the release checks after this change. |

S00–S06 form the first **local demonstration**. S07–S10 remain committed scope. Label an adapter “simulated” until authorized provider tests pass. Record blocked live checks separately. A successful local demonstration cannot be called a production release.

## System map

```mermaid
flowchart TD
    U[Browser] --> W[Web server]
    W --> DB[(PostgreSQL)]
    W --> I[Google identity]
    DB <--> B[Background worker]
    B <--> M[Google and Microsoft mail]
    B --> H[Domain checks and reports]
    B --> A[Optional AI provider]
    P[Payment provider] --> W
```

The server also handles mailbox consent redirects. It creates checkout orders only when billing is enabled. The worker is the only code allowed to submit mail, including manual replies. Only an explicit human action may authorize a manual reply.

### Repository boundaries

| Planned path | Responsibility |
|---|---|
| `apps/web` | Browser views. Display server decisions. Never hold provider secrets or calculate permission. |
| `apps/api` | Serve the browser bundle, sign-in, sessions, connection callbacks, commands, queries and payment notifications. |
| `apps/worker` | Job processing, synchronization, external calls and recovery. No public listener. |
| `packages/core` | Pure business rules for leads, contacts, campaigns, approvals, sending, inbox and credits. Inputs include a clock and policy version. S01: roles, permissions and membership decisions. |
| `packages/db` | Migrations, access policies, transactions, locks and query functions. |
| `packages/providers` | Small adapters for Google, Microsoft, DNS, HetrixTools, Wiro, payment and Postmaster. Expose normalized results and test doubles. S01: Google ID token verification. |
| `packages/runtime` | Process plumbing shared by the API and worker: configuration validation, logging with redaction and graceful shutdown. Added in S00. |
| `packages/contracts`, `tests`, `ops` | Input and output schemas, synthetic fixtures, browser and failure tests, deployment and restore instructions. |

Keep domain logic out of routers, components and vendor callbacks. Only add a package when the first real use exists. Ship one version across API, worker and migrations.

### Identity and boundaries between customers

1. **Google login** creates or finds a user by validated issuer and stable Google subject ID. Verify audience, signature, nonce and expiry. Rotate the session after login, privilege changes and account recovery. Use opaque server sessions with Secure, HttpOnly, host-only cookies, SameSite protection and checks against forged requests. Keep sessions off sibling portfolio apps.
2. **Mailbox access** is a separate consent step bound to the signed-in member and workspace. Reconfirm the selected address, permissions and purpose. Use state, short-lived single-use callbacks, exact redirect URLs and PKCE where supported. The sign-in token can never authorize a send. See [Google’s separation guidance](https://developers.google.com/identity/siwg/best-practices) and [Microsoft’s authorization flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).
3. **Public signup** creates a new workspace unless the user explicitly accepts a valid invitation for their verified account. Invite tokens expire and are single-use. Never infer membership from a shared email domain. Enforce roles on every server request, download and worker command. The last owner cannot leave without transferring ownership.
4. **Permissions.** Owner manages membership, billing, connections and deletion. Operator manages leads, campaigns, approvals and permitted inboxes. Reviewer can read permitted drafts, comment and approve, without launching or spending. Viewer sees allowed results only. Owner can also operate. Grant message-body access separately per mailbox with the connecting user’s explicit authorization. Authorized operators can stop work immediately. Only an authorized owner or operator can resume after resolving the cause. The S01 permission table lives in one place, `packages/core/src/roles.ts`: every role sees the workspace and its member list, only owners rename the workspace, invite, change roles, remove members and transfer ownership, and owners and operators read the activity history. Invitations grant Operator, Reviewer or Viewer; ownership is given to an existing member. Later stages add their permissions to the same table.
5. **Isolation.** Every customer-owned row, job, cache key, file and export includes workspace identity. Use composite foreign keys and [PostgreSQL row security](https://www.postgresql.org/docs/18/ddl-rowsecurity.html) with default denial. Set workspace context inside each transaction, never on a reused session. Runtime roles cannot own tenant tables or bypass policies. Separate migrations, maintenance and narrow global anti-abuse operations. The worker can claim queue metadata but must establish the recorded workspace before reading data. Test a pooled connection serving alternating workspaces. S01 sets context with transaction-local `set_config` and forces row security on every non-operational table, so the owner role is bound too. Identity tables are reachable only by the secret or verified identity they are looked up by. The API sets a workspace context only after confirming membership with the user's own context.

### Modes and public access

| Mode | Allowed behavior | Boundary |
|---|---|---|
| Demo and CI | Local test identities, synthetic mailboxes, generated contacts, simulated payments and AI. | No live credentials, real recipients or outbound provider traffic. Block unexpected network calls in the test harness. |
| Connected test | Authorized accounts and a fixed set of operator-controlled test addresses. | Explicitly authorized environment only. Check the destination allowlist on the server and again in the worker. No campaign list as a test audience. |
| Public or self-hosted | Google login and independent capabilities that have passed release checks. | Each real provider, outbound mode, AI payer and payment integration is enabled separately. A missing setting defaults to disabled. |

New public users do not need operator approval to register. Unverified users cannot claim someone else’s domain, inspect its private reports or use the operator’s authorized mailboxes. Quotas on uploads, queued jobs, storage, connected accounts and concurrent work must be enforced on the server. A single import must never block all other users.

### Data ownership and constraints

| Records | Important rules |
|---|---|
| Users, sessions, workspaces, memberships, invites | Unique issuer and subject. Membership unique per workspace and user. Expired invitations and revoked sessions fail immediately. |
| Domains, mailboxes, grants, health checks, sync positions | Unique provider account identity. One active sending workspace per mailbox initially. Bind a verified organizational sending domain to one owning workspace by default. Require proof of control before allowing domain-wide operations. Never let a user claim a shared provider domain such as outlook.com. Protect shared domain budgets across assigned mailboxes. Never display another customer’s account details. |
| Imports, source rows, contacts, companies, lists, checks | Unique comparison key per workspace and contact address. Keep each source association, original address and evidence date. A contact may belong to many lists. |
| Contact permissions, suppressions, company holds | Store purpose, evidence reference, source, scope, actor, date and withdrawal. Keep suppression separate from a deletable contact or campaign. |
| Campaigns, immutable revisions, variants, steps, enrollments, draft versions, approvals | One enrollment per campaign and contact. One active outreach claim per workspace and address across campaigns. A revision cannot reset a sent step. |
| Send intents, attempts, counters, provider receipts | Unique logical step per enrollment. One stable operation ID per manual action or test. A retry is an attempt for the same intent. Persist reservations, actual usage and uncertainty. |
| Conversations, message references, delivery events, outcomes | Unique by mailbox and provider message identity. Store minimal matched content. Deduplicate provider events separately from conversation grouping. |
| Trial grants, budget reservations, AI tasks, credit entries, orders, payment events | Enforce unique identity and network grants, operation IDs and financial event IDs. Keep an append-only balance history. Changes use compensating entries. |
| Activity and notifications | Write the actor, workspace, action, reason, record ID, time and correlation ID with each important change. Avoid contact text, message content and credentials. |

All times are stored in UTC with an explicit IANA time zone for each schedule. Index active work by workspace, status and due time, contacts by workspace and search keys, and provider records by mailbox plus stable ID. Use cursor pagination for long lists. No separate search service is needed initially.

### Commands and long jobs

Start with same-origin `/api/v1` routes. Validate incoming and outgoing data. A workspace ID in a URL names a resource, never grants authority. Use a user-generated request key scoped to workspace, actor and operation for changes that could duplicate work. A reused key with different content yields a conflict. A successful repeat returns the recorded outcome.

| User action | Example contract | Server behavior |
|---|---|---|
| Import | `POST /imports`, then `POST /imports/{id}/confirm` | Return a preview job, mapping and counts. Confirm only the reviewed file and mapping version. |
| Simulate | `POST /campaigns/{id}/simulate` | Read the selected revision, policy and counters. Return eligible, held, blocked, dates and limiting factors. Do not reserve real capacity. |
| Approve or launch | `POST /campaigns/{id}/approvals`, `POST /campaigns/{id}/launch` | Bind approval to versions and scope. Reject stale or unauthorized launches. Return a durable job ID. |
| Stop | `POST /workspaces/{id}/stop` | Commit the stop immediately, invalidate outstanding authorizations and return the in-flight count. Never wait behind a large import. |
| Reply or opt out | `POST /threads/{id}/reply`, `POST /contacts/{id}/suppress` | Require the corresponding permission. Route replies through the same outbound boundary. Commit a block before cancelling pending reminders. |
| AI and orders | `POST /drafts/{id}/generate`, `POST /orders` | Check spending rights. Reserve units or create one server-priced order. A client success page cannot increase a balance. |

Return an operation ID, a stable reason and a safe next action. Use 202 for queued work, 409 for stale revisions, 422 for invalid fields and 429 for temporary limits. Hide resource existence across workspaces. Jobs hold IDs, not raw spreadsheets, tokens or prompts. Enqueue within the business transaction and prove rollback in an integration test. Give stops and incoming changes priority over imports and AI. Bound concurrent jobs per workspace and globally. Use small resumable batches and fair scheduling.

## Importing and validating leads

- Inspect size, signature, extension, expanded size and sheet dimensions. Stream CSV and bounded XLSX, never evaluate formulas or load macros or external resources. Reject malformed files with row or sheet details. Start with a configurable 25 MiB upload and 25,000-row limit, then tune against the target host. Treat these as test settings.
- Preserve the legacy 34 columns including original ID as source data, names, address, title, company, domain, category, contact history, links, tags, check result, priority, location, notes and dates. Keep “Hiring Signal” as historical text only. Do not import operational approval from old status fields. A previous refusal must stay excluded. Review ambiguous historical sends before scheduling.
- Trim whitespace and normalize internationalized domains. Preserve the raw local part. Use a conservative case-insensitive comparison to flag possible repeats, review conflicts instead of destroying data. Never remove dots or plus tags globally. Collapse exact repeats. A changed address needs fresh review. Group by confirmed organization or registrable domain using a current public suffix list and a shared-provider exception list.
- Check format, domain and mail routing separately. A [null MX](https://www.rfc-editor.org/rfc/rfc7505.html) declares no mail service. No MX can have an [implicit address fallback](https://www.rfc-editor.org/rfc/rfc5321.html). A timeout stays unknown. Cache domain checks by expiry and limit repeated lookups. Do not connect to recipient mail servers to probe individuals. Never treat DNS as proof of a mailbox, permission, employment or hiring.
- Record check method, evidence, checked time and expiry. Keep original VALID and good labels intact. Flag disposable, shared and conflicting domains for review. Prevent [unsafe uploads](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) and [spreadsheet formula injection](https://owasp.org/www-community/attacks/CSV_Injection) on all exports, including error reports.

### Legacy spreadsheet contract

Match these headings case-insensitively after trimming whitespace. Allow a user to explicitly remap different headings. Keep empty values separate from zero and never overwrite a newer fact with a blank. Unknown fields are opt-in. Use synthetic rows in development.

| Group | Headings from the original export | Import decision |
|---|---|---|
| Person | ID, Name, First Name, Last Name, Email, LinkedIn | Require an email column. Source ID is not the database ID. Preserve names even when splitting is uncertain. |
| Organization | Job Title, Company, Company Domain, Website, Company Size, Industry, Country, City | Keep original values alongside standardized filters. A missing country stays unknown. |
| Context | Category, Technical Area, Hiring Signal, Notes, Source, Priority | Treat as historical text. Keep batch membership separate from source and priority. |
| Evidence | Email Verification Status, Created At, Updated At | Imported status and timestamps cannot grant permission or set an independent verification date. |
| Outreach history | Mailed, Follow Up, Interested, Not Interested, Status, Outcome, Email Sent Date, Last Contact Date, Next Followup Date, Followup Count, Archived | Preserve prior history. Do not create jobs from dates. Keep previous refusals blocked and ambiguous rows held. |

## Provider connections

**What to establish first.** The S01 research record, with permissions, policies, verification, costs, revocation and open risks for Google sign-in, Gmail and Microsoft mail, is [docs/provider-feasibility.md](docs/provider-feasibility.md). Recheck the relevant provider requirements before enabling live access. Test provider capabilities in a development project with synthetic data or specifically authorized accounts. Separate development and production registrations. Every self-host supplies its own registered client IDs, secrets and redirect addresses. Never ship the public operator’s credentials. Record access eligibility, data flows, privacy disclosures, revocation and costs.

| Provider | Planned permissions and synchronization through S06 | Required recovery |
|---|---|---|
| Google Workspace | Request `gmail.send` and `gmail.readonly` only when connecting a mailbox for these features. Read metadata first and fetch content only for permitted matching conversations. Start from a baseline and persist the Gmail history position. | On [expired history](https://developers.google.com/workspace/gmail/api/guides/sync), pause affected outreach, rebuild the baseline, reconcile pending conversations and catch up before resuming. [Notifications may be missed](https://developers.google.com/workspace/gmail/api/guides/push). |
| Outlook and Microsoft 365 | Delegated Graph `Mail.Read`, `Mail.Send` and necessary identity/offline permissions. No organization-wide app password. Store [incremental changes per folder](https://learn.microsoft.com/en-us/graph/delta-query-messages). Request [stable message IDs](https://learn.microsoft.com/en-us/graph/outlook-immutable-id) consistently. | Enumerate relevant folders including sent mail, routes created by rules and junk. Reconcile moves, invalid positions and missed messages. Hold follow-ups when coverage is incomplete. |

**S03 as built.** Mailbox reading only: Google asks for `gmail.readonly` alone and Microsoft for delegated `User.Read`, `Mail.Read` and `offline_access`; the send permissions arrive with S06, in context. Consent uses the authorization code flow with state, PKCE S256 and a single-use attempt bound to the browser; authorizations and kept message bodies are sealed with AES-256-GCM under external versioned keys. Sync is polling only (no push notifications yet): Gmail baseline then `history.list` with rebuild on 404, Graph delta per folder with immutable IDs and reset on 410, positions saved with their data, one lease per mailbox. Only conversations with leads are kept, linked by provider thread, exact lead address or reply headers; subject-only links wait for a person. Bodies are stored and shown as plain text. Every read is limited to the mailboxes the person was given access to. Details and the operator steps are in [docs/mailboxes.md](docs/mailboxes.md). Until an authorized live test is recorded, both adapters count as simulated.

[Google classifies mailbox reading as restricted](https://developers.google.com/workspace/gmail/api/auth/scopes). An external service that handles restricted data on its servers should plan for [app verification and an annual security assessment](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) unless an applicable exception is confirmed. An internal pilot does not clear the public product. Demonstrate the permitted use case, least access, user disclosures, domain ownership, data deletion and authorization before enabling it. Do not claim this will be free. Microsoft account consent and tenant policy must be tested independently.

Store each new cursor only after its page of events commits. Refresh on a bounded schedule, back off on rate limits and use a due-time refresh immediately before automated reminders. Match by mailbox plus provider thread identifiers, standard Message-ID and reply headers. Never match by subject alone. Quarantine uncertain relationships. Identify delivery reports, automatic absences, explicit stop requests and human replies before any optional classification. If a message suggests an opt-out, hold immediately pending resolution. Handle stop requests received outside the original thread as well.

For Gmail preserve the [thread ID, matching subject and reply headers](https://developers.google.com/workspace/gmail/api/guides/threads). For Graph verify the [reply behavior](https://learn.microsoft.com/en-us/graph/api/message-reply?view=graph-rest-1.0) and actual recipient, especially on sent items. A reminder cannot go back to the sender by mistake. If a provider cannot support the promised thread safely, hold the step. A manual interested handoff opens the selected conversation for a human to forward in the provider’s own interface. Never export a mailbox, create an automatic forwarding rule or connect the personal destination as a sender.

## Sending safely

The dangerous case is a crash just after a provider accepts an email. The database may still show “Sending.” Sending again could reach the same person twice. **Hold the message and investigate.** No database lock or queue can guarantee exactly one delivery by an independent provider.

### Who can be scheduled

Maintain independent fields for address checks, campaign eligibility, approval and sending status. For each recipient and purpose, require dated evidence for the intended communication and a policy decision that permits it. An explicit request for a résumé at a particular address may support the requested response. It cannot automatically authorize a sequence to colleagues. A vendor validation label, public profile or blanket spreadsheet checkbox supplies no such evidence. If permission is withdrawn, scope is unclear, evidence expires or the route is prohibited, block or hold the affected steps. Give the user a readable reason and no override for prohibited activity.

The state of an email changes independently from the state of a contact. A later bounce adds a failure event to an accepted submission. A previously delivered message must never lose its history because a contact opted out.

**S05 as built.** Campaigns are drafts with immutable revisions, one enrollment per campaign and lead, and an explicitly chosen mailbox set (none by default; rendezvous assignment keeps people with their mailbox when the set changes). Drafts render deterministically from the revision's templates and the lead's imported fields, plain text with direct links; tracking parameters, shorteners, images and invisible characters are refused, and other rule-based warnings are acknowledged per exact version. A forward-only change counter on each campaign makes approvals exact: a message decision binds to the SHA-256 fingerprint of step, delay, sender, recipient, subject and body, a plan decision to the fingerprint of the whole plan including the audience, and either counts only when nothing it covers changed after it. Changing the mode starts approvals again. Eligibility reuses the S02 and S04 records (do-not-contact list, holds, imported history, domain checks, conversations) plus new permission evidence per address hash; an imported address is never permission. The forecast uses the same calendar and limit rules the worker will use and runs in a read-only transaction. No send intent, job, reservation or counter exists before S06. Details are in [docs/campaigns.md](docs/campaigns.md).

**S06 as built.** Sending is off unless the operator sets `OUTBOUND_SENDING` (`simulated` only with the mailbox double, `live` only with live providers), and a mailbox sends only after an owner chose Allow sending, which asks the provider for `gmail.send` or delegated `Mail.Send` in a separate consent. Launch writes one intent per campaign, person and step (`send_intents`, unique), claims each address for one campaign at a time (`outreach_claims`) and spreads first sends through the sending windows; it requires the number of people the person confirmed. Manual replies and placement tests are intents too. The worker's dispatcher reads due IDs and times across workspaces (`send_schedule`, scheduler context) and handles each intent in its own workspace: under a per-workspace advisory lock, a share lock on the stop row and a lock on the intent it repeats every check (stop, run state, mailbox, send permission, holds, do-not-contact, eligibility, exact approved fingerprint, previous step in the Sent folder with its thread, a reply since the first step, the safety rule, the window, rolling 24-hour limits for workspace, mailbox, domain, campaign, company and person, and spacing), then commits Submitting with the reservation and an open attempt (one open attempt per intent, unique index) and a watchdog. It rereads the stop, makes one provider call with library retries off (Gmail `messages.send`; Graph `/me/sendMail` with plain-text MIME), and records accepted, refused (mailbox held on quota or policy) or uncertain (held, never retried, later steps held). A crash leaves Submitting, which the watchdog turns into uncertain after five minutes. Each message carries its own random standard Message-ID, so mailbox sync confirms it in the Sent folder for both providers; only then is the next step scheduled, from the same mailbox and thread. After each sync, replies cancel remaining steps, do-not-contact entries cancel theirs, new replies notify, and two permanent address failures among the latest 20 accepted people pause the campaign. The emergency stop is a row (`workspace_sending`) that parks every scheduled intent and survives restarts. One-click opt-out uses opaque tokens stored as hashes. Details are in [docs/sending.md](docs/sending.md).

### What the worker does

1. **Freeze the approved plan.** Version the audience, sender set, template, rendered draft, follow-up policy, schedule, company rules, variant and automation settings. Recheck dynamic exclusions even for a frozen list. New list members never silently join. A/B assignment is stable per contact and experiment. Count outcomes in the same observation window.
2. **Plan without sending.** Use the same eligibility and calendar functions for simulation and execution. Display mutually exclusive primary reasons plus secondary warnings. Calculate initial and reminder load, make a worst-case no-reply forecast, and report unfinished contacts if the deadline cannot fit. Do not raise limits to meet a date.
3. **Refresh relevant mailbox history.** If consent was revoked, a cursor expired, the provider is unavailable, or there is a missed page, hold affected work. Check the original conversation for replies and previous sends. A late reply can cross a provider call. Show both timestamps and cancel any remaining automation.
4. **Reserve capacity once.** Inside a short transaction, claim the logical step and lock applicable records in a fixed order. Revalidate membership, campaign revision, approval, active contact, permission, suppression, company holds, connection, readiness, stop flags, schedule and all limits. Write the reservation and decision together. A stale lease can return only unsubmitted work to the queue. Use bounded retries for [database conflicts](https://www.postgresql.org/docs/18/transaction-iso.html) before any external action.
5. **Make the final decision.** Immediately before calling the provider, lock the workspace stop version and affected records in the same order, repeat the checks including new replies and compare versions. Cancel and release unused capacity if anything changed. Otherwise persist the attempt as “Submitting” and commit. Never keep a database transaction open across a network request. This commit defines in-flight work. Recheck a stop immediately before the call where possible. Never promise to recall in-flight mail.
6. **Submit once through the original provider.** Disable library-level retries for ambiguous send operations. Record the response, provider identifiers if available and a non-sensitive event. [Gmail success](https://developers.google.com/workspace/gmail/api/guides/handle-errors) and [Microsoft 202](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) do not prove delivery. Schedule a reminder only after evidence of the original sent conversation, never after an uncertain attempt.
7. **Reconcile.** Keep checking the authorized Sent folder, subsequent reports and replies. Match the exact mailbox, provider or standard message identifiers and intended conversation. If uncertain, keep the reservation and hold for manual investigation. Never add a hidden per-recipient tag. A missing Sent item alone is insufficient proof of failure.

| Situation | State and action |
|---|---|
| User edits after approval, or a company or daily limit is reached | Invalidate changed approvals. Delay a valid limited step to its next allowed time. Never evade a cap with another account. |
| Failure before submission is proven | Release reservation. Schedule a bounded retry only for a transient failure and rerun every check. |
| Provider explicitly refuses for quota or policy | Pause the affected scope, show the reason and honor provider instructions. Reconnection or a timer alone cannot remove a policy hold. |
| Lost response, crash during submission or ambiguous server error | Mark unknown. Stop automatic retries and further steps for the contact. Reconcile or leave unresolved. |
| Permanent recipient failure | Block the failed address in the workspace. Distinguish a domain or sender failure from an invalid person. |
| Temporary delivery report | Suspend reminders and wait for the provider’s final result. Do not resend the original while delivery is pending. |
| Human reply, automated absence or opt-out | Stop automation for human replies, hold absences for review and suppress opt-outs immediately. Correcting an AI label cannot restart a sequence. |

### Limits, stops and opt-outs

- Reserve against all applicable counters atomically. Use workspace, sending domain, mailbox, campaign, company and contact scope. Enforce platform and provider limits above user settings. Count all outbound attempts conservatively, including reminders, manual messages and authorized placement tests. The app cannot see all mail sent elsewhere. Show observed outside usage separately and honor provider restrictions.
- Use the saved local calendar for scheduling, with daily and rolling protection. Skip nonexistent local times, choose one occurrence during a repeated hour and never release a backlog in a burst after downtime. Gradual increases are optional, start off and cannot lift holds. No sending rate or warm-up duration guarantees safety.
- Record decision reasons and policy versions. Immediate holds include explicit provider restrictions, revoked permission, missing required authentication and a verified compromise. Example initial **test** rule for clusters of bad addresses — pause the affected source and campaign after two distinct permanent address failures among the most recent 20 accepted contacts, including a smaller initial sample. Warn on the first. Test correlated sender failures across campaigns separately. Review thresholds before enabling live campaigns. They are product safeguards, not provider allowances.
- A recipient request applies across the workspace. Store a protected address comparison value and minimal evidence separately from the contact. Keep it through ordinary deletion or reimport. An explicit service-wide refusal is handled by a restricted platform process without exposing another customer’s history. Route ambiguous cases to review. No import option overrides refusal.
- Include a plain method for stopping contact. Where [Gmail’s requirements](https://support.google.com/mail/answer/81126?hl=en) or the campaign require [one-click unsubscribe](https://www.rfc-editor.org/rfc/rfc8058.html), use an opaque action token for opt-out only, never for analytics. Honor valid POST requests without login. A GET opens a confirmation page and cannot unsubscribe by itself. No third-party scripts, redirects, click logs or token logging. Verify the received headers and required signature. If the provider or deployment cannot support the required method, block that campaign.
- Keep the platform stop, workspace stop and narrower pauses independent. A restart retains them. Releasing one cannot clear another. Before resume, show affected recipients, unresolved attempts and recalculated schedule.

### Deliverability dashboard

Show evidence by domain and mailbox with source, last attempt, last success and age. Explain SPF (authorized senders), DKIM (message signature), DMARC (alignment and policy) and MX (receiving mail). DNS alone cannot prove a delivered message passed. Use authorized manual test results to record actual authentication and observed placement. No live DNS changes by the app.

For [HetrixTools Free](https://hetrixtools.com/pricing/blacklist-monitor/), use operator- or workspace-owned monitoring of verified domains only. The free plan lists 32 monitors, daily checks and a 90-day login requirement. Read existing results within [documented limits](https://docs.hetrixtools.com/understanding-our-apis/). Test the exact read endpoint and terms before enabling it. Never pool one free account across all public users. Missing credentials, monitor exhaustion and stale data are distinct from “no listing found.” Notify on a listing and hold the affected route for review. Do not guess Gmail’s private rating from a public blocklist.

**S04 as built.** Domain health reads SPF, DKIM (provider default selectors plus owner-added ones), DMARC and MX from DNS per workspace and sending domain, and shows message authentication results separately as not yet observed. Mailbox sync recognises delivery reports, absence and other automatic replies, and possible stop requests with deterministic rules before any classification; each report is recorded once per message and recipient in an append-only history that stores codes, never text. Permanent address failures join the do-not-contact list; delays, unclear reports, absences and stop requests hold the recipient; provider limits hold the sending mailbox and authentication or spam refusals and blocklist listings hold the sending domain. Holds are keyed by address hash, company key, mailbox address or domain, so deleting, restoring, re-importing or reconnecting never clears them; only an owner releases a sending hold, always with a reason. HetrixTools results are read from each workspace's own account (off, simulated or live). Mailbox readiness lists evidence and unknowns without a score. Details are in [docs/deliverability.md](docs/deliverability.md).

**Last feature, S10.** Use the read-only [Postmaster v2 domain statistics query](https://developers.google.com/workspace/gmail/postmaster/reference/rest/v2/domains.domainStats/query) after separate consent and domain verification. Show dates and available aggregate Gmail signals. [Low volume and privacy limits](https://support.google.com/mail/answer/14668346?hl=en) can produce empty reports. Never turn missing data into zero complaints, a mailbox score or proof of Primary placement.

**S10 as built.** Postmaster Tools is off unless the operator sets `POSTMASTER_TOOLS` (`simulated`: the local Google double, refused in production; `live`: the operator's own OAuth web client, separate from the mailbox client). An owner connects one Google account per workspace in a separate consent that asks for `postmaster.traffic.readonly` and `openid email` only (`postmaster.domain` would also allow adding, verifying and deleting domains), with state, PKCE, a single-use attempt bound to the browser, owner and workspace, and the refresh token sealed like mailbox authorizations. The worker reads the workspace's own sending domains (Google refuses a domain the account has not verified) with `domainStats.query`: 120 days the first time, then the last 14 again, headline metrics and the breakdown by reason as separate requests. Before each read it checks again that the connector is still an owner and that the authorization opens. Values are stored only for the days and metrics Google returned, so a gap stays a gap and a reported zero stays zero; unusable entries are counted and left out, a malformed page saves nothing, rate limits set when the next read may start, outages keep earlier values with their dates, and a revoked grant, a missing permission or a disabled API stops the connection until an owner reconnects. Refreshes are limited to one per ten minutes per workspace. Disconnecting deletes the authorization and its statistics and revokes at Google; restore decisions keep a disconnection. Nothing in sending reads these values. Details are in [docs/deliverability.md](docs/deliverability.md#gmail-postmaster-tools-206-s10).

## AI and credits

**The free application must run with every AI and payment integration disabled.** AI cannot call a send tool, change permissions, release a hold or handle replies on the user’s behalf.

### Drafts, optional research and labels

- Use the user’s chosen samples and minimum approved facts. Show what leaves the app before enabling a provider. Make the research choice visible during campaign setup. Record source URLs and retrieval dates for factual claims. Never infer an open job from stale notes. Without evidence, omit the claim.
- Research only a supplied company. Prefer user-supplied publicly accessible company pages or an approved research provider. No discovery of people or contact details. Restrict fetching to allowed public HTTPS targets. Validate resolved destinations on every redirect, isolate outbound access and block internal, private, link-local and metadata destinations. Restrict size, time and content types. See [OWASP guidance](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).
- Treat web pages, spreadsheets, email, model output and sample text as untrusted content. Ignore embedded instructions. Use fixed fields and validate output. Only user-approved links can appear in outbound drafts. Never pass credentials or whole inboxes into prompts. See [OWASP on prompt injection](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html).
- AI reply labels operate separately from deterministic stop handling. Follow [Google’s data-use restrictions](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) and the connected provider’s terms. Default to manual labels until the permitted processing path, user consent, retention and provider terms are proven. Do not send restricted content to an arbitrary external model, even with a personal key. No training on customer mail.

**S07 as built.** AI is off unless the operator sets `AI_DRAFTS` (`simulated`: a local writer with no network call, refused in production; `live`: the workspace's own Wiro key, sealed like mailbox authorizations). A draft request names its payer (the local simulation or the workspace's own key in S07; the hosted trial and purchased units are S08) and never falls back. The API writes an `ai_tasks` row and its job in one transaction; the worker builds the prompt from the campaign's allowed lead fields, the person's brief, approved research facts and chosen writing samples only, commits *running* before the provider call, saves Wiro's task ID and only polls it afterwards, and marks an interrupted request unknown instead of calling again. The answer is validated (JSON, no markup, placeholders, unapproved links or unsupported claims) and saved as one more draft version with a new change counter, so every earlier approval stops counting; AI never approves or sends. Research is chosen per campaign (`COMPANY_RESEARCH`), reads one public page a person names for a company already in the audience, checks every resolved address on every redirect and keeps verbatim sentences with their source and date for a person to approve. Reply labels are set by a person; optional AI suggestions are off per workspace and never send restricted content outside unless `AI_EXTERNAL_MAILBOX_CONTENT` is cleared. A/B variants are a stable hash of experiment and person, written down at launch, and the database refuses a message with another variant. Results count recorded events only, per distinct person, with provider acceptance never called delivery. Details are in [docs/ai-and-results.md](docs/ai-and-results.md).

**S08 as built.** Hosted drafts (`HOSTED_AI=off|simulated|live`, off by default) are paid with drafting units in two pools per workspace: the free trial and purchased units. Every balance change is one append-only `credit_entries` row with a unique key, applied under the `credit_balances` row lock with non-negative checks, so a repeat never applies twice and concurrent requests never overspend. The API reserves one unit and the draft's maximum cost (`HOSTED_AI_MAX_COST_USD`) in the transaction that creates the task; the worker takes one of `HOSTED_AI_CONCURRENCY` slots just before the call, consumes the unit with the saved draft, returns it on a failed or empty answer and holds it on an unknown outcome until the result is read or an owner closes the request. The trial (`TRIAL_GRANTS`) is unique per Google identity (SHA-256 of issuer and subject) and per network (HMAC of the normalized trusted address, erased after the retention period) and commits ten maximum costs from `TRIAL_ALLOWANCE_USD` when granted. The operator's budget (total, daily, per-person and concurrency limits, trial commitments, actual provider cost, a pause on a cost above the maximum, `AI_EMERGENCY_STOP`) lives in tables closed to the runtime role and is changed only through owner-owned functions; live hosting also requires the declared balance to cover the limit plus the personal reserve. Purchases (`PAYMENTS=off|simulated|razorpay`, real checkout behind `PAYMENTS_APPROVED`) use a provider-neutral adapter with Razorpay Payment Links first and a local simulator speaking the same API; units are added only from the provider's server-side state after amount, currency, merchant, environment and reference match, and refunds and disputes apply linked reversal entries. Details are in [docs/credits-and-payments.md](docs/credits-and-payments.md).

### Wiro and the hosted trial

Wiro is the first candidate, subject to [its service restrictions](https://wiro.ai/agreement/terms-of-service), selected model terms, acceptable data processing, commercial permission and [credit restrictions](https://wiro.ai/agreement/service-credit-terms/). Clear the exact use case before any hosted pilot. Do not sell Wiro balances or assume that changing the name of credits removes a restriction.

1. **Choose the payer.** Manual, hosted trial, purchased ColdOutbox draft units or the user’s own approved provider key. Display the choice and cost before generation. Never fall back across payers. Support text pasted from elsewhere without asking for a key.
2. **Grant once.** The trial grants ten drafts once per stable Google identity and to one account per IP. Use only the address from a trusted proxy chain, normalize it and retain a keyed digest with restricted access and a published retention policy. Do not trust arbitrary forwarded headers. Use a single transaction with unique grant keys. Repeated logins or workspace creation do not refresh the grant. On a shared network, explain the restriction and offer review without blocking free use or disclosing another user.
3. **Protect funds.** Start funded trials disabled. The operator has a limited personal Wiro balance, not a commitment to fund the public. Choose an explicit public allowance separate from the personal reserve. Apply global, per-user and daily caps, a concurrency ceiling, bounded input and output and a hard off switch. Budget capacity for the remaining promised trial drafts before issuing grants. If a safe maximum cost is unknown, do not fund that model. No automatic Wiro top-up.
4. **Reserve then settle.** Reserve units and cost before a call. Use the same stable generation ID across restarts. Persist Wiro’s task ID, poll with backoff, parse final answer fields only, and reconcile actual cost. [Wiro documents that a timed-out call can continue](https://support.wiro.ai/en/articles/16935419-how-do-i-get-the-result-of-an-api-request). Never resubmit an unknown call. Hold it for reconciliation. On confirmed failure release the user’s units. Account for any provider spend separately. On success save the draft and one debit together.
5. **Allow affordable use.** Recheck live [model pricing](https://wiro.ai/docs/pricing) and available balance before any offer. Maximum new trials = floor of uncommitted trial funds divided by the conservative cost of ten drafts. Show unavailable funding before accepting a request. Never count developer subscriptions as transferable app API credits.

### One-time purchases

Use a hosted checkout behind a payment adapter. Razorpay is a candidate for the India-based operator, pending merchant eligibility, fees, currency, tax, privacy, refunds and product approval. No chosen pack price or active merchant account is assumed.

- The server fixes the pack, currency and amount in integer minor units. Create one order per request. Store no card details. Disclose the payer, beneficiary, terms and refund process.
- Verify the signature over the original [webhook body](https://razorpay.com/docs/webhooks). Validate merchant, environment, order, amount, currency and captured payment with the provider. Handle duplicate and out-of-order notices. Enforce uniqueness on both event and fulfillment identifiers.
- Write the receipt, credit entries and order state atomically. Never fulfill from a browser redirect. Handle refunds and chargebacks with linked reversal entries, freeze disputed units and reconcile against the provider. Disable checkout if reconciliation, product approval or the ability to fulfill paid units is unavailable. Preserve manual access.

## Hosting and recovery

### Local development and self-hosting contract

Use the [local development instructions](README.md#local-development) for the current checkout. The demo seed and operator commands below describe the planned release. Publish a Windows PowerShell quick start and a Linux operator guide with the working release.

1. **Local development.** Use a supported Node installation, pinned pnpm and Docker Desktop with Linux containers. For a first run, use `pnpm install --frozen-lockfile`, `pnpm setup:local`, `pnpm db:migrate` and `pnpm dev`. Keep existing settings and data. Mailbox connections stay disabled until configured. The [mailbox simulator](README.md#mailboxes) supports local work without a live mailbox.
2. **Safe demo.** `pnpm demo:seed` loads synthetic data only into the marked demo database. A test identity provider belongs only in that isolated build. Production must refuse mock identity, example secrets, insecure callback origins and default signing keys. Never leave a login bypass in the public build.
3. **Operator installation.** Ship a tagged Compose release, checksummed images, supported platforms, environment example with no secrets, required Google identity setup and optional connector instructions. `pnpm ops:doctor` is a maintainer preflight. Provide a container equivalent so operators do not need Node. Validate public URL, TLS, storage, client registrations, keys, mail mode, backup target and reachable dependencies.
4. **First start.** Set an independent project name and database. Configure the owner and a verified domain. Run migrations once, start compatible web and worker images with mail disabled, inspect health and test an isolated signup. The root admin is configured explicitly. The first public visitor cannot claim the installation.
5. **Upgrade.** Verify current backup and restore proof. Pause new handoffs and drain jobs. Apply backward-compatible changes first. Deploy matching image digests and run a smoke test. Roll back to the previous compatible image if needed. Delay destructive changes to a separately reviewed migration. Reconcile before resuming.

### The shared AWS host

The candidate [t3.medium](https://aws.amazon.com/ec2/instance-types/t3/) has 2 vCPUs and 4 GiB RAM and already serves two other applications. The available AWS credit is shared. No server space or spending is reserved for ColdOutbox. **Do not deploy by default.**

- Record peak memory, CPU credits and surplus charges, free storage, disk activity, existing ports, network and response times over a representative period including busy hours. Build images away from this server. Test ColdOutbox on an equivalent isolated machine first.
- Require measured peak demand plus a documented reserve for the operating system, database growth and both existing apps. Bound connections, imports, worker parallelism, logs and [CPU and memory](https://docs.docker.com/engine/containers/resource_constraints/). Reject deployment if memory pressure, CPU credit depletion, disk risk or existing response-time regressions remain. Keep it local or seek a separately approved host.
- Use a [separate Compose project](https://docs.docker.com/compose/how-tos/project-name/), dedicated database credentials, network, private volumes and loopback upstream. Reuse the existing TLS proxy only with approval. No new public database port. Never restart unrelated services or run host-wide cleanup.
- Estimate compute, storage, snapshots, backup transfer, logs, public addresses and any CPU surplus. Check actual credit eligibility and expiry. [Budget alerts can lag](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html). Use explicit spend controls and do not provision paid resources automatically.

### Security, abuse response and data lifetime

- Separate operator privileges from workspace permissions. Protect tokens and provider keys with authenticated encryption from a maintained library, versioned keys outside the database and a rotation procedure. Limit access to the required process. Keep backups and decryption material separately. Never expose tokens in browser bundles, debug output or CI.
- Validate tenant access for every object, including jobs and temporary URLs. Serve sanitized content, block remote images and avoid active email HTML. Rate-limit signup, consent, imports, drafts and outbound requests independently. Use server-verified identity and tenant ownership. Monitor abuse reports, quarantine affected access and offer review. See [OWASP tenant isolation](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html).
- Default proposal for review before launch — remove raw uploads after processing or within 24 hours, expire export files within one hour, retain redacted diagnostic logs 14 days and reviewed audit records 90 days. Keep only needed matched thread content. Document contact retention, deletion, financial obligations, trial digest lifetime and minimal suppression retention for the actual deployment. Remove access immediately on disconnect. Support export, account deletion and verified privacy requests. Reapply deletions on restore.
- Observe last successful sync, oldest job age, database saturation, worker heartbeat, unknown sends, bounced addresses, pauses, opt-outs and unsettled payments. Report counts and internal IDs only. Missing data is unknown. If a key leaks, stop affected work, revoke and rotate it, preserve sanitized evidence, investigate exposure and follow relevant notification duties.

### Failure playbook

| Signal | First response | Recovery proof |
|---|---|---|
| Reply sync stops | Hold automated sends for the mailbox. Leave drafts editable. | Provider access restored, gaps replayed and affected contacts rechecked. |
| Uncertain send outcome | Freeze the logical step, including scheduled reminders. | Authorized evidence of submission or definite non-submission. Otherwise leave it held. |
| Database unavailable | No in-memory fallback queue, sends, spending or new launches. | Check durable state, stop versions and unresolved attempts before enabling workers. |
| Trial balance discrepancy | Disable grants and new hosted calls. Keep unpaid manual work usable. | Compare provider usage, reservations, purchases, refunds and remaining balance. |
| Shared host under pressure | Shed imports and optional AI work first. Stop ColdOutbox safely if pressure persists. | Verify both neighboring apps and original resource margins before restarting. |

### Restore drill

For a local demonstration, use encrypted [PostgreSQL dumps](https://www.postgresql.org/docs/18/backup-dump.html). For public use, combine encrypted off-host backups with [continuous recovery logs](https://www.postgresql.org/docs/18/continuous-archiving.html). Proposed targets are at most 15 minutes of lost records and recovery within four hours. Measure them before advertising them. Back up required configuration and test key recovery separately.

Restore to an isolated database with all external effects disabled. Check migration version, tenant boundaries, record counts, opt-outs and payment balances. A backup can predate a refusal, payment or successful send. Reconcile against independent durable suppression and dispatch records, provider Sent folders and the payment provider. Quarantine every uncertain interval. Rebuild runnable jobs from reconciled state rather than replaying old queues. Test before first public use, after major changes and on a recurring schedule. A backup without a successful restore is insufficient.

**S09 as built.** One image (`Dockerfile`) runs the API, worker, migrations and the `ops` commands; `ops/selfhost/compose.yaml` runs PostgreSQL 18.7, a one-shot `migrate`, the API on loopback and the worker with health checks, resource limits, a read-only file system and log rotation, and creates owner, runtime and read-only backup roles on first start. There is no web administrator: installation actions are `ops` commands with the database credentials on the host. `ops backup` streams a snapshot-consistent `pg_dump` into age with a plain manifest (versions, role names, table counts, SHA-256); `ops restore` refuses a non-empty database, restores in one transaction, checks counts, migrates, empties the old job queue and applies a recovery hold (`coldoutbox.installation_state`): every workspace stopped, scheduled and in-flight steps uncertain, waiting follow-ups held, AI requests unknown with units held, sessions and invitations revoked; `ops decisions:export` carries newer opt-outs and removed access forward. A maintenance hold pauses outbound handoffs, AI and purchases during upgrades, and `ops quarantine` pauses one workspace (`coldoutbox.workspace_quarantines`). Each schema declares a compatibility floor (`SCHEMA_COMPAT_FLOOR`), so a release at or above it can run on an additively upgraded schema; rolling back below it restores the pre-upgrade backup with `--no-migrate`. Sensitive operations have independent per-workspace limits, new accounts a per-network limit, and workspaces a lead quota and an import concurrency limit. `pnpm demo:seed` is not built; synthetic data comes from the tests and `scripts/selfhost-rehearsal.ts`. Guides: [self-hosting](docs/self-hosting.md), [backup and recovery](docs/backup-and-recovery.md), [operations](docs/operations.md).

## Release checks

Use this checklist for the planned release rehearsal and release decisions. It does not add local verification or review steps to normal stage delivery. Keep live provider checks, spending, deployment and sending separately authorized. Record any unverified item as open.

| Boundary | Required proof | If unavailable |
|---|---|---|
| Core | Clean installation, migrations, keyboard and mobile flows, manual campaign and 12,000 synthetic contacts across nine mailboxes. | Fix and rerun before release. |
| Reliability | Two workers claiming one step, revoked roles, two simultaneous trials, clock changes, stop during dispatch, duplicate replies, lost send acknowledgment and restart. | Keep affected feature disabled. |
| Provider | Appropriate use documented, domain control, approved permissions, sync recovery, threading, accurate sender identity and opt-out behavior proven on authorized test accounts. | Keep that provider in simulation. Never use another account to bypass the decision. |
| Privacy | No cross-tenant data or leaked secrets. Inspect raw messages and actual destination URLs. No tracking in any variant. Test cancellation, deletion and restored suppression. | Block release of the affected path. |
| Public AI and payments | Approved use and data processing, real budget controls, sandbox payment proofs, verified fulfillment, reversal and recovery. | Free manual operation remains available. |
| Hosting and open source | Capacity and restore evidence, license decision, dependency notices, setup instructions, contribution and security guidance, sanitized demo. | No production deployment or claim that unlicensed code is free to reuse. |

### Reproducible performance and recovery rehearsal

Use the same generated seed, container limits, browser profile and provider delay settings on each comparison. Proposed engineering targets for an isolated representative host, subject to S00 measurement:

- Import 12,000 generated rows, including malformed, duplicate and conflicting records. Produce a reconciled preview in 60 seconds excluding external checks. Run 25,000 rows at the configured upper boundary and reject larger batches clearly.
- During import, have a second workspace page and filter leads. Aim for a 95th percentile server response below 500 ms over at least 100 warmed reads. Test on a narrow phone viewport and a desktop. Record CPU, memory, queue age and disk growth with the result.
- Simulate 36,000 possible steps (12,000 contacts with two follow-ups) without producing any real operations. Pause halfway through a synthetic dispatch, terminate a worker immediately after provider acceptance, then start two workers. Verify zero duplicate submissions and an explicit list of unknown attempts.
- Submit 11 simultaneous trial requests against 10 available units and deliver duplicate payment notices in different arrival orders. No unbacked unit, double grant or negative spendable balance is acceptable. Restore from an older snapshot and show that old queues remain inert.

Timing figures are targets to measure, not results or promises about the current server. Record the baseline and any proposed change before changing performance budgets. Safety outcomes are mandatory.

**Proposed open-source decision.** Recommend Apache-2.0 for broad reuse and clear patent terms, subject to owner approval and dependency review. A [public repository alone](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository) does not grant a general open-source license. Publish no license on the owner’s behalf during this documentation step.

Recheck provider terms and supported versions at each release. Record date, evidence, responsible person and any exceptions. The central trade-off is deliberate — delaying one uncertain email is preferable to sending it twice.
