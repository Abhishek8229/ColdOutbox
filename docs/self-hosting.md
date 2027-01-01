# Self-hosting ColdOutbox

This guide installs and runs your own ColdOutbox with Docker Compose. It needs none of the original operator's accounts, servers, keys, AI balance or merchant account: you bring your own Google sign-in client and, if you want them, your own mailbox, monitoring and analytics accounts. A fresh installation supports import, campaigns, exact drafts, approvals and pre-launch checks with no AI or payment settings. Real mailboxes and sending are off until you [turn them on](#turning-on-integrations).

**Status.** The hosted service at <https://coldoutbox.abhishekt.dev> is in public production (owner decision, 1 January 2027). No image is published: you build it yourself. The installation was rehearsed in S09 with synthetic data on Windows (Docker Desktop) and in Linux CI. Before you open yours to others, work through [the deployment checklist](#production-readiness-checklist).

Related guides: [backup, restore, upgrade and rollback](backup-and-recovery.md), [operations and incidents](operations.md), [mailboxes](mailboxes.md), [sending](sending.md), [deliverability](deliverability.md), [website analytics](website-attribution.md), [AI and research](ai-and-results.md), [credits and payments](credits-and-payments.md), [dependency licences](dependency-licenses.md).

## What runs

| Service    | What it does                                                                                                                                                 | Limits in `compose.yaml`        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- |
| `postgres` | PostgreSQL 18.7 (pinned by digest). Its data volume is private to this installation; no port is published.                                                   | 1 CPU, 768 MiB, 40 connections  |
| `migrate`  | Applies migrations once per start as the owner role, then exits. The API and worker wait for it.                                                             | 0.5 CPU, 256 MiB                |
| `api`      | Sign-in, every request, payment notices and the built web app. Listens on `127.0.0.1:<COLDOUTBOX_HTTP_PORT>` only, for your TLS reverse proxy.               | 0.75 CPU, 448 MiB, 256 MiB heap |
| `worker`   | Imports, checks, mailbox sync, dispatch and AI tasks. No listener; its health check reads a heartbeat file written after each successful database heartbeat. | 0.75 CPU, 448 MiB, 256 MiB heap |
| `ops`      | Operator commands, started only with `docker compose run --rm ops <command>`.                                                                                | none                            |

Every service runs from one image, so they always share a version. Containers run as the unprivileged `node` user with a read-only file system, no Linux capabilities and `no-new-privileges`; logs rotate at 10 MB × 5 files per service. Redis, Kubernetes, a managed database or a paid monitoring service are not needed.

The database has three roles, created on first start by [ops/selfhost/initdb](../ops/selfhost/initdb/10-coldoutbox-roles.sh):

- **owner** (`coldoutbox_owner`) owns the schema and runs migrations. Not a superuser and bound by row security.
- **runtime** (`coldoutbox_app`) is what the API and worker use: data access only, bound by forced row security in every workspace table, unable to change history, holds or quarantines.
- **backup** (`coldoutbox_backup`) is read-only and may bypass row security, so a backup holds every workspace. Only the `ops` container receives it.

## Requirements

- A Linux host with Docker Engine 24+ and Docker Compose 2.24+ (or Docker Desktop on Windows or macOS for trying it out). The host needs no Node.js.
- About 1.5 GiB of free memory for the four containers under the limits above, plus room for the database and backups (the rehearsal measured a 24 MiB database and a 1.4 MiB encrypted backup for 12,050 leads; see [Capacity](#capacity-and-the-shared-aws-host)).
- A domain with HTTPS through a reverse proxy you already run (Caddy, nginx, Traefik). ColdOutbox does not terminate TLS.
- A Google Cloud project for the sign-in client ID.
- Build the image on a development machine or CI, not on a busy production host.

## First installation (Linux)

```bash
git clone https://github.com/Abhishek8229/ColdOutbox.git
cd ColdOutbox/ops/selfhost
cp .env.example .env            # Compose settings and database passwords
cp app.env.example app.env      # application settings, no database passwords
chmod 600 .env app.env
```

1. **Passwords.** In `.env`, replace every `REPLACE-...` value with its own generated password, for example `openssl rand -hex 24`. Choose a `COLDOUTBOX_PROJECT` name of your own: it keeps this installation's containers, network and volumes apart from every other Compose project on the host.
2. **Public address.** In `app.env`, set `PUBLIC_ORIGIN` to the exact `https://` origin your proxy serves, and `TRUST_PROXY` to the proxy's address as the containers see it (the Docker bridge range is often `172.16.0.0/12`), so rate limits apply per visitor.
3. **Google sign-in.** In your own Google Cloud project create an OAuth client of type _Web application_, add `PUBLIC_ORIGIN` as an Authorized JavaScript origin, and put its client ID in `GOOGLE_CLIENT_ID`. No client secret is used. Signing in never grants mailbox access.
4. **Backups.** On another machine run `age-keygen -o identity.txt`; keep `identity.txt` offline (a password manager or an encrypted USB key) and put only its public key (`age1...`) in `BACKUP_AGE_RECIPIENTS`. See [backup keys](backup-and-recovery.md#keys).
5. **Build and start.**

   ```bash
   docker compose build
   docker compose up -d --wait
   docker compose run --rm ops doctor
   ```

   `ops doctor` checks the settings, database, roles, forced row security, the worker heartbeat, the backup target and tools, and prints the exact sign-in origin and mailbox redirect URIs to register. It exits with 1 while anything must be fixed and never prints a secret.

6. **Reverse proxy.** Send your domain to `http://127.0.0.1:4310` (or your `COLDOUTBOX_HTTP_PORT`), preserve the `Host` and `X-Forwarded-For` headers, and allow request bodies of at least 30 MiB so CSV/XLSX imports up to `IMPORT_MAX_MB` (default 25 MiB) are not rejected by the proxy (for example `client_max_body_size 30m;` in nginx). Example for Caddy: `coldoutbox.example.com { reverse_proxy 127.0.0.1:4310 }`. Verify that `TRUST_PROXY` includes the IP address the `api` container actually sees from the proxy (commonly `172.16.0.0/12` on Docker bridge networks, or the host/proxy CIDR if Docker uses a different subnet).
7. **Check.** Open your domain, sign in with Google and confirm you land in an empty private workspace of your own. Then run the first backup: `docker compose run --rm ops backup`.

### There is no web administrator

The first person to sign in gets an ordinary private workspace, exactly like everyone after them. Nobody becomes the installation's administrator through the web app. Installation actions (quarantining a workspace, the maintenance and recovery holds, restores) are `ops` commands that need the database credentials on the host, so they stay separate from workspace owner, operator, reviewer and viewer roles.

## Configuration

`app.env` holds the application settings. The full list, with defaults, is in the repository's [.env.example](../.env.example). In the code, every optional capability except DNS domain checks is off until you set it.

| Area                   | Settings                                                                                                                                                                                                     | Default                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| Required               | `APP_ENV=production`, `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`                                                                                                                                                    | none                                           |
| Mailboxes and sending  | `MAILBOX_PROVIDERS`, `OUTBOUND_SENDING`, your own Google Workspace and Microsoft 365 registrations, `MAILBOX_TOKEN_KEYS`, `MAILBOX_TOKEN_KEY_ID` ([docs/mailboxes.md](mailboxes.md))                         | `off`                                          |
| Domain checks          | `DOMAIN_CHECKS` (`dns` or `off`)                                                                                                                                                                             | `dns`                                          |
| Blocklist monitoring   | `BLOCKLIST_MONITOR` (workspace-owned HetrixTools keys, [docs/deliverability.md](deliverability.md#blocklist-monitoring-with-hetrixtools-free-205))                                                           | `off`                                          |
| Website analytics      | `WEBSITE_ANALYTICS` (workspace-owned Simple Analytics keys, [docs/website-attribution.md](website-attribution.md))                                                                                           | `off`                                          |
| Company research       | `COMPANY_RESEARCH` (no AI, [docs/ai-and-results.md](ai-and-results.md#optional-company-research-210))                                                                                                        | `off`                                          |
| Postmaster Tools       | `POSTMASTER_TOOLS`, `POSTMASTER_GOOGLE_CLIENT_ID`, `POSTMASTER_GOOGLE_CLIENT_SECRET` (read-only, its own OAuth client) ([docs/deliverability.md](deliverability.md#gmail-postmaster-tools-206-s10))          | `off`                                          |
| AI, trial and payments | `AI_DRAFTS`, `HOSTED_AI`, `TRIAL_GRANTS`, `PAYMENTS`, `PAYMENTS_APPROVED` ([docs/ai-and-results.md](ai-and-results.md), [docs/credits-and-payments.md](credits-and-payments.md)). Off on the hosted service. | `off`                                          |
| Abuse controls         | `LIMIT_*_PER_HOUR`, `SIGNUP_LIMIT_PER_HOUR`, `WORKSPACE_MAX_LEADS`, `WORKSPACE_MAX_ACTIVE_IMPORTS`, `OPERATOR_CONTACT`                                                                                       | see [operations](operations.md#abuse-controls) |
| Backups                | `BACKUP_AGE_RECIPIENTS`, `BACKUP_RETENTION_DAYS`, `BACKUP_KEEP_MIN`, `BACKUP_MAX_AGE_HOURS`                                                                                                                  | encrypted, 14 days, 7 kept, 26 h               |

Production refuses unsafe settings at start-up, naming the setting: every developer test double (a `simulated` value) and fixed test answer, test sign-in keys, a missing or non-https `PUBLIC_ORIGIN`, and placeholder or short database passwords. Hosted AI and real payments also need their own approval flags after the checks in [ARCHITECTURE.md](../ARCHITECTURE.md#release-checks).

## Turning on integrations

Turn on only what you have registered and are allowed to use. Email only people you have permission to contact, and follow the [Google Workspace](https://developers.google.com/workspace/workspace-api-user-data-developer-policy), [Microsoft](https://learn.microsoft.com/en-us/defender-office-365/outbound-spam-protection-about) and [AWS](https://aws.amazon.com/aup/) acceptable use rules.

1. **Sealing keys.** Generate one 32-byte key and keep it outside the database and backups:

   ```bash
   docker run --rm node:24-alpine node -e "console.log('k1:' + require('crypto').randomBytes(32).toString('base64'))"
   ```

2. **Mailbox apps.** Register your own Google Cloud OAuth client and Microsoft Entra app as described in [docs/mailboxes.md](mailboxes.md#setting-up-real-google-workspace-mailboxes). Google or Microsoft may require verification or admin consent before people outside your organization can connect. You can configure only one of the two providers.
3. **Postmaster Tools (optional).** Create a separate OAuth client as in [docs/deliverability.md](deliverability.md#google-cloud-setup-live). Without it, `POSTMASTER_TOOLS=live` shows the page as not fully configured and everything else runs.
4. **Add the settings** to `app.env`:

   ```dotenv
   MAILBOX_TOKEN_KEYS=k1:<output of step 1>
   MAILBOX_TOKEN_KEY_ID=k1
   MAILBOX_PROVIDERS=live
   GOOGLE_MAILBOX_CLIENT_ID=
   GOOGLE_MAILBOX_CLIENT_SECRET=
   MICROSOFT_MAILBOX_CLIENT_ID=
   MICROSOFT_MAILBOX_CLIENT_SECRET=
   OUTBOUND_SENDING=live
   DOMAIN_CHECKS=dns
   COMPANY_RESEARCH=live
   BLOCKLIST_MONITOR=live
   WEBSITE_ANALYTICS=live
   POSTMASTER_TOOLS=live
   POSTMASTER_GOOGLE_CLIENT_ID=
   POSTMASTER_GOOGLE_CLIENT_SECRET=
   AI_DRAFTS=off
   HOSTED_AI=off
   TRIAL_GRANTS=off
   PAYMENTS=off
   ```

   Set each client ID and secret together, or leave both out. Mailbox settings apply to the API and the worker; Compose gives both the same `app.env`.

5. **Apply and check.**

   ```bash
   docker compose up -d --wait
   docker compose run --rm ops doctor
   ```

   An invalid setting stops the process with a message naming it. `ops doctor` prints the redirect URIs to register.

6. **In the app.** An owner connects each mailbox and chooses **Allow sending**, sets a daily limit for each sending mailbox or its domain, and, for blocklists and analytics, saves the workspace's own HetrixTools and Simple Analytics API keys. Live sending is refused from a domain with neither SPF nor DKIM. Send a [manual placement test](sending.md#manual-placement-tests-204) before your first campaign. Nothing is sent until a person approves the messages and launches. The first time the worker starts live, any workspace with mail already waiting is put on emergency stop until someone resumes it ([docs/sending.md](sending.md#turning-sending-on)).

## Everyday operation

| Task           | Command (from `ops/selfhost`)                                                                       |
| -------------- | --------------------------------------------------------------------------------------------------- |
| Health         | `docker compose ps` (health of each service), `curl -fsS http://127.0.0.1:4310/api/v1/health/ready` |
| Preflight      | `docker compose run --rm ops doctor`                                                                |
| Status         | `docker compose run --rm ops status` (or `status --json`)                                           |
| Backup         | `docker compose run --rm ops backup`, then copy it off the host ([details](backup-and-recovery.md)) |
| Logs           | `docker compose logs --tail 200 api worker` (structured JSON, secrets redacted)                     |
| Resource use   | `docker stats --no-stream`                                                                          |
| Stop and start | `docker compose stop` (graceful, waits for active jobs) and `docker compose up -d --wait`           |

`ops status` reports counts only: database size and connections, worker heartbeat, each queue's backlog and oldest waiting job, due messages, uncertain and held messages, mailbox sync health, stopped and quarantined workspaces, safety pauses, opt-outs and delivery failures in the last day, unsettled orders, open disputes, AI requests in progress or unknown, reserved drafting units and the largest tables. It never shows addresses, names, message text or credentials. Monitoring, alerts and incident steps are in [operations](operations.md).

## Windows (trying it locally)

The same files work with Docker Desktop and Linux containers, from PowerShell:

```powershell
cd ops\selfhost
Copy-Item .env.example .env
Copy-Item app.env.example app.env
# Edit both files, then:
docker compose build
docker compose up -d --wait
docker compose run --rm ops doctor
```

For development (hot reload, tests and the local provider test doubles) use the [local development instructions](../README.md#local-development) instead; `pnpm ops:doctor`, `pnpm ops:status` and `pnpm ops backup` run the same commands from a checkout with `.env`. A self-hosted installation and the development database are separate Compose projects and never share data.

## Troubleshooting

| Symptom                                                        | Cause and fix                                                                                                                                                                                              |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `up` fails with "Set ... in .env"                              | A required password is missing in `.env`.                                                                                                                                                                  |
| `migrate` exits 1                                              | Read `docker compose logs migrate`. "Applied migration ... does not match" means a migration file was edited or the database is newer than the image: never edit migrations; use the matching image.       |
| `api` unhealthy, logs say "Invalid configuration"              | The message names each wrong setting. Fix `app.env`, then `docker compose up -d`.                                                                                                                          |
| `api` ready returns 503 `"migrations":"mismatch"`              | The image is older than the schema and the schema does not declare it compatible. Use the newer image, or roll back with the pre-upgrade backup ([rollback](backup-and-recovery.md#upgrade-and-rollback)). |
| `worker` unhealthy                                             | It cannot reach the database or is stuck. `docker compose logs worker`; the worker refuses to start against pending migrations.                                                                            |
| Sign-in says it is not set up                                  | `GOOGLE_CLIENT_ID` is empty or malformed, or the Authorized JavaScript origin is not exactly `PUBLIC_ORIGIN`.                                                                                              |
| Everyone is rate limited at once                               | `TRUST_PROXY` does not match the proxy, so all visitors share one address.                                                                                                                                 |
| "This server was restored from a backup" or "is being updated" | A recovery or maintenance hold is on. `ops recovery:check` / `ops maintenance:off`.                                                                                                                        |
| `ops backup` says recipients are missing                       | Set `BACKUP_AGE_RECIPIENTS` to the age public key in `app.env`.                                                                                                                                            |

## Capacity and the shared AWS host

Measured in S09 on a Windows 11 development machine (Docker Desktop, PostgreSQL limited to 1 CPU and 512 MiB in the development container, the API and worker in one Node.js process for the test), synthetic data only. Full numbers are in [PROGRESS.md](../PROGRESS.md):

- 12,000-row import: about 10 s end to end; a second workspace's warmed lead reads during the import had a p95 of 74 ms over 192 reads.
- Planning a two-follow-up schedule over 11,321 eligible people on nine mailboxes (33,963 steps): under 1 s (measured with an earlier planning tool).
- In the self-hosting rehearsal (production images, 12,050 leads), the containers at rest used about 195 MiB together (API 80 MiB, worker 48 MiB, PostgreSQL 66 MiB). A clean installation was ready in 22 s, a backup took 2.4 s, and a restore into an isolated installation 1.9 s (3.7 s with the container start).

These measurements come from a development machine and say nothing about your host. If it is shared, such as a t3.medium (2 vCPUs, 4 GiB) that already runs other applications, measure it over a representative busy period (memory, CPU credit balance and surplus charges, free disk, disk activity, ports, the other apps' response times), keep a reserve for the operating system, database growth and the other apps, and test ColdOutbox on an equivalent isolated machine first ([ARCHITECTURE.md](../ARCHITECTURE.md#the-shared-aws-host)). The Compose limits above total 2.5 CPUs and about 1.6 GiB for the three steady-state containers (`postgres`, `api`, `worker`), or 3.0 CPUs and about 1.9 GiB while one-shot `migrate` runs at startup; lower them for that host only after measuring. Never run host-wide Docker cleanup or restart the other apps' services there.

## Production readiness checklist

Keep recorded evidence for each item on any installation you open to other people; S09 provides the tooling and the local rehearsal, not these decisions.

- [x] Licence chosen and published: [MIT](../LICENSE).
- [ ] Third-party notices published with any distributed image ([dependency licences](dependency-licenses.md)).
- [ ] Host capacity measured and approved (above).
- [ ] TLS reverse proxy, `PUBLIC_ORIGIN`, `TRUST_PROXY` and Google sign-in verified on the real domain; `ops doctor` passes.
- [ ] Encrypted off-host backups copied automatically, the identity kept offline, and a restore drill recorded on that host ([restore drill](backup-and-recovery.md#restore-drill)); continuous WAL archiving if the 15-minute recovery point is promised.
- [ ] Privacy notice, data retention and deletion process approved (proposals in [operations](operations.md#data-lifetime)).
- [ ] An abuse contact published (`OPERATOR_CONTACT`) and the review procedure staffed ([abuse response](operations.md#abuse-response)).
- [ ] Each live provider you turn on (Google Workspace, Microsoft 365, Google Postmaster Tools, HetrixTools, Simple Analytics) cleared and tested on authorized accounts. The same applies to Wiro and Razorpay if you ever enable them.
- [ ] Release checks in [ARCHITECTURE.md](../ARCHITECTURE.md#release-checks) repeated on the release candidate, including S10 (Postmaster Tools); the S10 readiness matrix is in [PROGRESS.md](../PROGRESS.md#s10-implementation-and-local-checks).
