# Backup, restore, upgrade and rollback

Requirement 1.58 (backup and restore) and 1.60 (self-hosting: install, update, back up and roll back without the original operator's credentials). Commands run from `ops/selfhost` with the self-hosting images ([self-hosting](self-hosting.md)), or from a checkout as `pnpm ops <command>` with `.env`.

**Status.** Built and rehearsed in S09 with synthetic data: a clean installation, an encrypted backup, verification, a restore into an isolated installation, the recovery hold, an upgrade from the S08 release and a rollback to it ([PROGRESS.md](../PROGRESS.md) has the measurements). The recovery targets below are proposals; they are not yet measured on a production host.

## What a backup is

`ops backup` writes two files to `BACKUP_DIR` (the `backups` volume, `/backups` in the container):

- `coldoutbox-<UTC time>-<id>.dump.age`: a `pg_dump` custom-format archive of the whole database (every workspace, the job queue schema and the migration history), streamed straight into [age](https://age-encryption.org) and never written unencrypted. age is a maintained, audited tool with authenticated, streaming encryption.
- `coldoutbox-<UTC time>-<id>.manifest.json`: plain text with no secrets and no customer data. The backup ID, snapshot time, ColdOutbox and PostgreSQL versions, the owner and runtime role names, the migration count and latest migration, the age recipients, the encrypted file's size and SHA-256, and the row count of every table.

The dump and the manifest come from one consistent snapshot: a read-only repeatable-read transaction exports its snapshot, the counts are read in it and `pg_dump --snapshot` dumps exactly that state. The backup reads with the read-only backup role, so it never writes to the database and needs no application downtime.

### Keys

- Backups are encrypted to the **public** key in `BACKUP_AGE_RECIPIENTS` (`age1...`; age 1.4 makes post-quantum hybrid `age1pq1...` keys by default, and both work). Several recipients may be listed, for example one per person who may restore.
- The **identity** (the private key) never belongs on the ColdOutbox host. `ops doctor` fails if any setting holds one. Keep it offline in two places, for example a password manager and an encrypted USB key, and test it at every restore drill.
- **Configuration is a separate secret.** A restore also needs the `.env` and `app.env` secrets, above all `MAILBOX_TOKEN_KEYS`, which seal mailbox and AI credentials inside the database. Without them the data restores but mailboxes must be reconnected and workspace AI keys entered again. Store both files in the same offline vault as the identity, never next to the backups. `ops recovery:check` reports how many sealed credentials the configured keys can open, as a key recovery test.

### Off-host copies, retention and continuous archiving

- `BACKUP_DIR` is on the same host. Copy each new pair of files off the host after every backup, for example with `restic`, `rclone` or `rsync` to storage you control. They are already encrypted. ColdOutbox provisions no external storage.
- Schedule backups with the host's cron or a systemd timer, for example daily: `cd /srv/coldoutbox/ops/selfhost && docker compose run --rm ops backup`. `ops doctor` warns when the newest backup is older than `BACKUP_MAX_AGE_HOURS` (26 h).
- Retention: `ops backup:prune` lists what is past retention (keep the newest `BACKUP_KEEP_MIN`, 7, and everything newer than `BACKUP_RETENTION_DAYS`, 14); `ops backup:prune --apply` deletes those local files. Nothing is pruned automatically. Off-host retention is set in your copy tool.
- The proposed public targets are at most 15 minutes of lost records and recovery within four hours. A daily dump alone cannot meet the first. For that, add [continuous WAL archiving](https://www.postgresql.org/docs/18/continuous-archiving.html) with a maintained tool such as pgBackRest or WAL-G to encrypted off-host storage, alongside these dumps. That is operator infrastructure and is not configured by ColdOutbox.
- Between backups, `ops decisions:export` writes a small encrypted file of the privacy and access decisions a restore must not undo (below). Run it often, for example every 15 minutes, and copy it off the host with the backups.

## Verify a backup

```bash
docker compose run --rm ops backup:verify /backups/<file>.dump.age
```

checks the size and SHA-256 against the manifest without decrypting. With the identity it also decrypts the whole file (age authenticates every chunk, so damage or truncation fails) and has `pg_restore` read the archive's table of contents:

```bash
docker compose run --rm -v /secure/identity.txt:/run/keys/identity.txt:ro ops \
  backup:verify /backups/<file>.dump.age --identity /run/keys/identity.txt
```

The identity file must be readable by user ID 1000 inside the container (`chmod 0400` and `chown 1000` on a copy, removed afterwards). A backup is proven only by a successful restore.

## Restore

A restore always goes into a **new, empty database** in an **isolated installation** with every external effect off. `ops restore` refuses a database that already holds ColdOutbox data, so it can never overwrite a live installation.

1. Create the isolated installation: a copy of `ops/selfhost` with its own `COLDOUTBOX_PROJECT`, port and passwords, the **same role names** as the backup (the manifest's `database.owner`), `MAILBOX_PROVIDERS=off`, `OUTBOUND_SENDING=off`, and every AI and payment setting off. Make the backup files available in its `backups` volume (copy them in, or share the volume by setting `COLDOUTBOX_BACKUP_VOLUME`).
2. Start only the database: `docker compose up -d --wait postgres`.
3. Restore, with the newest decisions export made after the backup if there is one:

   ```bash
   docker compose run --rm -v /secure/identity.txt:/run/keys/identity.txt:ro ops restore \
     /backups/<file>.dump.age --identity /run/keys/identity.txt --database coldoutbox \
     --decisions /backups/<decisions file>.json.age
   ```

   It verifies the checksum, decrypts into `pg_restore --single-transaction` (all or nothing), checks every table's row count against the manifest, runs this release's migrations and grants, removes every old job from the queue, then in one transaction applies the **recovery hold** and the decisions. It prints a JSON report with the time each step took.

4. Start the installation: `docker compose up -d --wait`, then `docker compose run --rm ops recovery:check`.

### The recovery hold

A restored backup can predate a send, an opt-out, a removed access or a payment. Nothing resumes on its own:

- An installation hold pauses every outbound handoff, AI request and purchase (the API answers 503 with a plain explanation; reading, editing, imports, opt-outs, do-not-contact entries and resolving uncertain messages keep working).
- Every workspace is stopped with the emergency stop and its schedule emptied. After the hold ends, each workspace stays stopped until its owner or operator resumes it.
- Messages that were scheduled or being handed over become **uncertain** ("restored from a backup"). They are never resent automatically: a person checks the mailbox's Sent folder and records "sent" or "not sent" in Sending, exactly as for any uncertain message. Follow-ups that waited for an earlier step, or were already held, are held as restored from a backup. They may have left after the backup was made, so Sent folder sync, resume and Apply approvals never put them back. Only a person can, through the review below, which also covers scheduled follow-ups that had never been handed over.
- AI requests that were queued, running or submitted become unknown with their drafting unit and the operator's budget held, never resubmitted. Queued imports are marked failed (retry them) and queued research is closed.
- The old job queue is emptied, and runnable work is rebuilt from the held state, not replayed.
- Every session and pending invitation is revoked, so everyone signs in again against the current state.
- Each workspace gets an urgent notification and an activity entry.

### Newer decisions

The decisions export carries the current do-not-contact list, mailboxes and their status, workspaces with an AI key, removed writing samples, memberships and (S10) each workspace's Google Postmaster Tools authorization with whether it still works (hashes and IDs only). Applying it after a restore only ever **adds blocks and removes access**: missing do-not-contact entries are added, a mailbox that is not connected now is disconnected and its sealed credential deleted, AI keys and writing samples removed since are removed, members removed or lowered since lose that access, a Postmaster Tools authorization disconnected since is deleted with its statistics, and one that lost access since has its sealed token erased. A decisions file exported before S10 leaves Postmaster Tools as restored. It never adds a mailbox, key or member, and never changes an owner; ownership differences are counted for a person to resolve.

Mail that arrived after the backup (replies, delivery reports, stop requests in replies) comes back when mailbox sync catches up from the restored position, once mailboxes are live again. A sync cycle the backup caught half-read is not resumed
page by page: it starts again from the last completed position, so Sent mail is read anew.

### Reconcile, then release

`ops recovery:check` lists what is left: uncertain messages to check against each Sent folder, accepted messages awaiting the Sent folder, unknown AI requests to compare with the provider's usage, unsettled orders and open disputes to compare with the payment provider, and sealed credentials the configured keys cannot open. Payments and refunds are never changed by a restore; reconcile each against the provider's dashboard before turning payments on. Then:

```bash
docker compose run --rm ops recovery:release --confirm
```

### Release held follow-ups

After `recovery:release`, connect and sync the mailboxes and resume sending. An owner or operator then opens each campaign's Sending page, **Held after a restore**. It lists held follow-ups, and uncertain ones that the backup had scheduled and never handed over. Do not record such a follow-up as "not sent" if you want to release it, because that cancels it. A follow-up can be released only when all of this holds:

- the previous step is confirmed in the Sent folder with its conversation, or is a held follow-up released together with it;
- the sending mailbox is connected, was refreshed cleanly since the restore and within the last ten minutes, and its history is complete;
- the previous confirmed step is within `MAILBOX_LOOKBACK_DAYS`, so sync covers everything sent since;
- the synced mail holds no other message after that step in its conversation or to that person that could be the follow-up, and no submission of the follow-up is recorded;
- the campaign is running, sending is not stopped, and the person is still eligible: no reply, opt-out, bounce, refusal or hold, and the same sending mailbox.

Anything else stays held, and the review says why. A held initial email is never released: a restored backup has no earlier conversation to check it against. A released follow-up keeps its approved text, waits its delay after the previous step and passes every worker check, including approval and limits. The release is recorded in Activity, and repeating it sends nothing twice. The review cannot see a sent message that was permanently deleted from the mailbox, so the person confirms that they checked. Shut down the old installation before releasing, or it could still send after the check.

## Restore drill

Before first public use, after major changes and on a schedule (proposed: monthly), restore the latest backup into an isolated installation as above, run `ops recovery:check`, compare the manifest's counts, sign in, and record the date, the backup ID, the measured duration of each step and who ran it in your operations log. `scripts/selfhost-rehearsal.ts` performs the whole drill with synthetic data and disposable Compose projects:

```powershell
docker build -t coldoutbox:rehearsal .
node scripts/selfhost-rehearsal.ts --image coldoutbox:rehearsal
```

## Upgrade and rollback

### Upgrade

1. **Prepare.** Build the new image under a new tag (`docker compose build` after setting `COLDOUTBOX_IMAGE` and `COLDOUTBOX_VERSION` in a copy of `.env`, or `docker build -t coldoutbox:<new> ../..`). Keep the previous tag. Read the release notes for any migration that raises the compatibility floor.
2. **Check.** `docker compose run --rm ops doctor` and `ops backup:verify` on the newest backup; a restore drill should be recent.
3. **Pause new outbound handoffs.** `docker compose run --rm ops maintenance:on --note "Upgrade to <new>"`. Sending, AI requests and purchases wait; everything else keeps working. (Upgrading from a release before S09: the hold does not exist yet; stopping the worker in the next step is the pause.)
4. **Drain the worker.** `docker compose stop worker` waits up to 40 s for active jobs. A message whose hand-over was interrupted becomes uncertain and is never resent.
5. **Back up.** `docker compose run --rm ops backup`, and copy it off the host.
6. **Deploy.** Set `COLDOUTBOX_IMAGE` to the new tag in `.env`, then `docker compose up -d --wait`. The `migrate` service applies the new migrations once (in one transaction, under an advisory lock, refusing any edited migration) before the API and worker start.
7. **Check.** `curl -fsS http://127.0.0.1:4310/api/v1/health/ready`, `ops doctor`, `ops status`, a sign-in.
8. **Resume.** `docker compose run --rm ops maintenance:off`. Check uncertain messages before people resume their workspaces.

### Rollback

Applied migrations are never edited, and destructive changes go into a separately reviewed later migration. Each schema records a **compatibility floor**, the number of migrations a release must know to run on it (`SCHEMA_COMPAT_FLOOR` in `packages/db/src/migrate.ts`, now 58). A release whose migration count reaches the floor runs on a newer schema; an older one reports `migrations: mismatch` and the worker refuses to start. A release raises the floor whenever an older one would ignore a rule it adds, so most rollbacks across releases restore the pre-upgrade backup.

- **Previous release at or above the floor** (it shipped the migration count named by the floor or more): `ops maintenance:on`, set `COLDOUTBOX_IMAGE` back to the previous tag, then `docker compose up -d --wait --no-deps api worker`, check readiness and `ops maintenance:off`. No restore is needed. Use `--no-deps`: the older `migrate` service refuses a newer schema and exits with an error, and without it Compose would not start the API and worker.
  Migration 0057 removes the warm-up structures of 0055 and 0056 and raises the floor to 58, because the release that added them cannot run without them.
  Migration 0059 adds one operational table (`sending_server_mode`) and keeps the floor at 58. After an image-only rollback to the release before it, that release's `ops doctor` reports the unknown table; the application itself is unaffected.

- **Previous release below the floor** (any release before this one, whose floor is 58): restore the pre-upgrade backup into a new database **without migrations**, then point the previous release at it:

  ```bash
  docker compose run --rm -v /secure/identity.txt:/run/keys/identity.txt:ro ops restore \
    /backups/<pre-upgrade file>.dump.age --identity /run/keys/identity.txt \
    --database coldoutbox_rollback --no-migrate
  # In .env: COLDOUTBOX_IMAGE=<previous tag>, COLDOUTBOX_DB_NAME=coldoutbox_rollback
  docker compose up -d --wait
  ```

  The previous release's `migrate` service applies its own grants. The restore still stops every workspace and marks interrupted messages uncertain; a release before S09 has no installation hold table, so that part is skipped. Anything recorded after the pre-upgrade backup is not in the rolled-back data: export decisions first and reconcile as after any restore.

- To roll forward again, set the new image and `docker compose up -d --wait`; the new migrations apply to the rolled-back database.
