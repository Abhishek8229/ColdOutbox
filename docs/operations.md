# Operations, abuse response and incidents

For people running a ColdOutbox installation ([self-hosting](self-hosting.md)). Commands run from `ops/selfhost` as `docker compose run --rm ops <command>`, or `pnpm ops <command>` from a checkout. Every command reports counts, internal IDs and setting names only.

## Monitoring

| Indicator                                | Where                                                                                               | Act when                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| API readiness (database and migrations)  | `GET /api/v1/health/ready`, the `api` health check                                                  | Not 200 for more than a minute                                |
| Database availability, size, connections | `ops status`, `ops doctor`                                                                          | Unreachable, or connections near the 40 limit                 |
| Worker heartbeat                         | the `worker` health check (heartbeat file, 90 s), `ops status`                                      | Unhealthy, or no live instance                                |
| Queue backlog and oldest waiting job     | `ops status` (per queue)                                                                            | The oldest waiting job is older than about 15 minutes         |
| Messages due and the oldest overdue      | `ops status` (dispatch)                                                                             | Overdue for more than a few minutes while sending runs        |
| Uncertain sends                          | `ops status` (`unknown`, `accepted`)                                                                | Any: a person checks the Sent folder                          |
| Mailbox sync health                      | `ops status` (stale, failing, failures in a row)                                                    | Stale for more than 30 minutes; follow-ups wait automatically |
| Safety pauses and stops                  | `ops status` (stopped, quarantined, campaigns paused by a safety rule, urgent notifications)        | New safety pauses                                             |
| Opt-outs and delivery failures           | `ops status` (last 24 h)                                                                            | A sudden rise                                                 |
| Unsettled payments and AI reservations   | `ops status` (orders, disputes, AI requests, units reserved, budget reservations), `pnpm ai:budget` | Anything unsettled for more than a day                        |
| Resource pressure                        | `docker stats --no-stream`, `df -h`, `ops status` (largest tables)                                  | Memory near a container limit, disk above 80%                 |

A cron job can run `ops status --json` and alert on these thresholds with whatever the host already uses; no monitoring subscription is needed. Missing data stays missing (null), never zero.

## Abuse controls

The server enforces these per workspace, independently of the per-address request limits (`API_RATE_LIMIT_PER_MINUTE`, `AUTH_RATE_LIMIT_PER_MINUTE`), so one busy or abusive workspace cannot use up another's share:

| Setting                            | Default                          | Applies to                                                                                                                                        |
| ---------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LIMIT_IMPORTS_PER_HOUR`           | 30                               | upload, confirm and retry of imports                                                                                                              |
| `WORKSPACE_MAX_ACTIVE_IMPORTS`     | 2                                | imports waiting or running at once, so one workspace cannot fill the import queue                                                                 |
| `IMPORT_MAX_MB`, `IMPORT_MAX_ROWS` | 25 MiB, 25,000                   | one file                                                                                                                                          |
| `LIMIT_EXPORTS_PER_HOUR`           | 30                               | lead exports (also at most two at a time and 100,000 leads each)                                                                                  |
| `WORKSPACE_MAX_LEADS`              | 100,000                          | leads one workspace holds, checked when adding and before an import                                                                               |
| `LIMIT_NEW_LEADS_PER_HOUR`         | 300                              | leads added by hand                                                                                                                               |
| `LIMIT_MAILBOX_CONSENT_PER_HOUR`   | 20                               | mailbox connections started (the mailbox count per workspace is limited separately)                                                               |
| `LIMIT_INVITATIONS_PER_DAY`        | 100                              | invitations                                                                                                                                       |
| `LIMIT_MANUAL_SENDS_PER_HOUR`      | 120                              | launches, resumes, manual replies and placement tests (mailbox, domain, campaign and workspace daily sending limits still apply to every message) |
| `LIMIT_AI_REQUESTS_PER_HOUR`       | 300                              | AI drafts, batches, reply suggestions and research (batches hold at most 25; hosted AI has its own budget and concurrency)                        |
| `LIMIT_PURCHASES_PER_HOUR`         | 20                               | trial claims and checkouts                                                                                                                        |
| `SIGNUP_LIMIT_PER_HOUR`            | 20 (10,000 under `APP_ENV=test`) | new accounts per client network (IPv6 grouped by /64); existing accounts always sign in                                                           |

A refusal is a 429 with a plain message saying when to try again. Counters are kept in memory per API process. The emergency stop, opt-outs, do-not-contact entries, disconnecting a mailbox and resolving uncertain messages are never limited by these. Each person also has at most one private workspace of their own.

## Abuse response

1. **Receive.** Set `OPERATOR_CONTACT`: it is public, shown on the sign-in, Help and Account pages for help, privacy, deletion and abuse requests, and in the message of a paused workspace. Publish an abuse address on your site too. A recipient's own opt-out always works through the link in each message and needs nobody.
2. **Contain.** `ops quarantine <workspace ID> --reason "Report 2026-12-19: bulk unsolicited mail" --reference <ticket>`. In one transaction it stops the workspace's sending (every scheduled message parked), records who and why, notifies the workspace and writes an activity entry. While quarantined, imports, exports, new leads, mailbox connections, invitations, launches, resumes, manual replies, placement tests, AI requests and purchases are refused (423); reading, editing, opt-outs, do-not-contact entries and the emergency stop keep working, and other workspaces are not affected. The workspace ID is in its address (`/w/<ID>/...`).
3. **Review.** Look at counts, the workspace's activity history and sending results with the workspace owner. Do not read mail content you have no basis to read.
4. **Recover.** `ops quarantine:release <workspace ID> --note "What the review found"`. Sending stays stopped until an owner or operator resumes it. If access was abused, also revoke the affected mailbox grants with the provider and ask the owner to reconnect. `ops quarantine:list` shows what is open.

## Secrets and rotation

| Secret                                                                                       | Where     | Rotate                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database passwords                                                                           | `.env`    | `ALTER ROLE ... PASSWORD` as the administrator (`docker compose exec postgres psql -U postgres`), update `.env`, `docker compose up -d`                                                                        |
| `MAILBOX_TOKEN_KEYS` (seals mailbox data and every stored integration credential)            | `app.env` | Add a new key ID, make it current with `MAILBOX_TOKEN_KEY_ID`, restart, run `pnpm mailbox:rotate-keys` (or the same from a checkout against the database), then remove the old key ([mailboxes](mailboxes.md)) |
| Google sign-in client ID                                                                     | `app.env` | Public, not a secret; replace it in Google Cloud and `app.env`                                                                                                                                                 |
| Mailbox client secrets, `POSTMASTER_GOOGLE_CLIENT_SECRET`, `WIRO_OPERATOR_KEY`, `RAZORPAY_*` | `app.env` | Create a new one with the provider, update, restart, revoke the old one.                                                                                                                                       |
| `TRIAL_NETWORK_KEY`                                                                          | `app.env` | Changing it starts fresh network digests (one more trial per network is possible)                                                                                                                              |
| Backup identity                                                                              | offline   | Make a new key pair, add the new recipient, keep the old identity until every backup made with it has expired                                                                                                  |

Logs redact tokens, cookies, keys and URLs with credentials. The compose files start PostgreSQL with `log_parameter_max_length=0`, `log_parameter_max_length_on_error=0` and `log_error_verbosity=terse`, so a failed statement does not copy addresses or message text into the database log; keep those settings if you run PostgreSQL yourself. Logs written before this change may still contain such values. Keep `.env` and `app.env` mode 600, owned by the deploying user, and out of any repository.

**If a secret leaks:** stop the affected work (the emergency stop in affected workspaces, `ops maintenance:on`, `AI_EMERGENCY_STOP=true` or `PAYMENTS=off` as fits), revoke and rotate it at the provider, preserve sanitized logs, find what it could reach, and follow any notification duties that apply.

## Data lifetime

Implemented now: staged import rows are removed 24 hours after an import finishes; exports are streamed and never stored; trial network digests are erased after `TRIAL_NETWORK_RETENTION_DAYS` (90); disconnecting a mailbox deletes its sealed credential; removing a writing sample deletes its text; container logs rotate (10 MB × 5 per service); temporary files live in a 16 MiB in-memory `/tmp`.

Proposed, **not implemented, awaiting the owner's decision** (ARCHITECTURE.md): audit records kept 90 days, redacted diagnostic logs 14 days, contact retention and deletion rules, account deletion and verified privacy requests, and the minimal suppression retention. Until decided, nothing is deleted automatically beyond the list above; handle a verified deletion request by hand with the owner and keep the do-not-contact entry (a hash), which a restore re-applies through the decisions export.

## Failure playbook

| Failure                     | First response                                                                                                                                            | Recovery and proof                                                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database outage             | Nothing sends, spends or launches: there is no in-memory fallback. The API reports not ready; the worker stops claiming work.                             | Restore the database service (or restore a backup). Check `ops status` for `submitting` and `unknown` messages and resolve each from the Sent folder before people resume. |
| Worker crash                | Restart policy brings it back; `docker compose logs worker`.                                                                                              | A hand-over without a recorded outcome becomes uncertain after its stale time and is never resent. Check `ops status`.                                                     |
| Interrupted mail submission | The message is held as uncertain with its follow-ups.                                                                                                     | A person checks the Sent folder and records sent or not sent. Never send it again by hand to "be sure".                                                                    |
| Failed mailbox sync         | Automated follow-ups for that mailbox wait (they need fresh replies).                                                                                     | Reconnect or fix the provider issue; sync replays from its saved position or rebuilds after expired history; follow-ups re-check before going out.                         |
| Leaked credential           | See [Secrets and rotation](#secrets-and-rotation).                                                                                                        | Rotated, revoked, exposure reviewed and recorded.                                                                                                                          |
| Payment discrepancy         | `PAYMENTS=off` for new checkouts (existing balances stay visible and usable).                                                                             | Compare orders, refunds and disputes with the provider dashboard; a notice is processed once; correct with a compensating ledger entry, never by editing history.          |
| AI budget discrepancy       | `AI_EMERGENCY_STOP=true`; hosted AI pauses itself when a cost exceeds the maximum.                                                                        | Compare `pnpm ai:budget` with the provider's usage, then `pnpm ai:budget --resume`. Manual writing keeps working.                                                          |
| Resource exhaustion         | Shed optional work first: `AI_DRAFTS=off`, lower the import limits, quarantine an abusive workspace. If pressure persists, `docker compose stop` cleanly. | Check memory, CPU credits, disk and the neighbouring apps before restarting.                                                                                               |
| Failed upgrade              | Leave the maintenance hold on.                                                                                                                            | Roll back ([rollback](backup-and-recovery.md#upgrade-and-rollback)), check, then investigate.                                                                              |
| Restoring a backup          | [Restore](backup-and-recovery.md#restore) into an isolated installation.                                                                                  | `ops recovery:check` clean, reconciliation recorded, `ops recovery:release --confirm`.                                                                                     |
