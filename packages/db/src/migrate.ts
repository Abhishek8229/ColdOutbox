import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import pg from 'pg';
import type { Logger } from '@coldoutbox/runtime';
import { assertIdentifier, quoteIdent } from './identifiers.ts';
import { QUEUE_SCHEMA, createBoss, ensureQueues } from './queue.ts';

/**
 * Applies reviewed SQL migrations, installs or upgrades the job queue schema and
 * grants the runtime role exactly the access it needs. Runs as the owner role.
 *
 * Safety rules:
 * - An advisory lock serialises concurrent migrators.
 * - Before and after applying, the recorded history must match the files on
 *   disk byte for byte (SHA-256). An edited or unknown applied migration stops
 *   the process. Applied migrations are never rewritten; add a new file.
 */

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));
export const MIGRATIONS_SCHEMA = 'drizzle';
export const MIGRATIONS_TABLE = '__drizzle_migrations';
export const APP_SCHEMA = 'coldoutbox';
const MIGRATION_LOCK_KEY = 'coldoutbox:migrate';

export class MigrationIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationIntegrityError';
  }
}

export interface MigrationFile {
  tag: string;
  hash: string;
  createdAt: number;
}

const journalCache = new Map<string, MigrationFile[]>();

/** The migration files this release ships, with their SHA-256 hashes. Read once per folder. */
export function readMigrationJournal(folder = MIGRATIONS_FOLDER): MigrationFile[] {
  const cached = journalCache.get(folder);
  if (cached) return cached;
  const journal = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8')) as {
    entries: { tag: string; when: number }[];
  };
  const files = readMigrationFiles({ migrationsFolder: folder });
  if (files.length !== journal.entries.length)
    throw new MigrationIntegrityError('Migration journal and files disagree');
  const result = files.map((file, index) => ({
    tag: journal.entries[index]?.tag ?? `#${String(index)}`,
    hash: file.hash,
    createdAt: file.folderMillis,
  }));
  journalCache.set(folder, result);
  return result;
}

export interface AppliedMigration {
  hash: string;
  createdAt: number;
}

/** The one query shape the migration helpers need. A pg Pool or PoolClient satisfies it. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export async function readAppliedMigrations(db: Queryable): Promise<AppliedMigration[] | null> {
  const exists = await db.query<{ present: boolean }>(`select to_regclass($1) is not null as present`, [
    `${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`,
  ]);
  if (!exists.rows[0]?.present) return null;
  const result = await db.query<{ hash: string; created_at: string }>(
    `select hash, created_at from ${quoteIdent(MIGRATIONS_SCHEMA)}.${quoteIdent(MIGRATIONS_TABLE)} order by created_at asc, id asc`,
  );
  return result.rows.map((row) => ({ hash: row.hash, createdAt: Number(row.created_at) }));
}

/** Compare recorded history with the files. Returns problems; empty means consistent. */
export function compareHistory(files: readonly MigrationFile[], applied: readonly AppliedMigration[]): string[] {
  const problems: string[] = [];
  if (applied.length > files.length) {
    problems.push(
      `The database records ${String(applied.length)} migrations but only ${String(files.length)} exist in this release. The database is newer than the code.`,
    );
  }
  applied.forEach((row, index) => {
    const file = files[index];
    if (!file) return;
    if (row.hash !== file.hash || row.createdAt !== file.createdAt) {
      problems.push(`Applied migration ${file.tag} does not match its file. Applied migrations must never be edited.`);
    }
  });
  return problems;
}

/**
 * S09: the number of migrations an application release must know to run
 * against a schema migrated by this release. `db:migrate` records it in
 * coldoutbox.installation_state. Additive (expand) migrations keep it, so the
 * previous compatible release can still run after an upgrade and a rollback
 * needs no restore; a migration that older code cannot live with (contract)
 * raises it to the new migration count in the same release. 54 = migrations
 * 0000 to 0053. Earlier releases ignore rules added since they shipped (mailbox
 * and domain limits, Compose and resumed messages, plan approval fingerprints,
 * refusal handling), so they must not run on this schema: rolling back to them
 * means restoring the pre-upgrade backup (docs/backup-and-recovery.md).
 * 58 = migrations 0000 to 0057: 0057 drops the warm-up structures, which the release that added them needs.
 */
export const SCHEMA_COMPAT_FLOOR = 58;

export interface MigrationStatus {
  expected: number;
  applied: number;
  pending: number;
  /** Applied migrations this release does not know, accepted because the schema declares itself compatible. */
  ahead: number;
  latestApplied: string | null;
  consistent: boolean;
  problems: string[];
}

/** The compatibility floor a migrated schema declares, or null when it declares none (before S09). */
export async function readSchemaCompatFloor(db: Queryable): Promise<number | null> {
  const exists = await db.query<{ present: boolean }>(`select to_regclass($1) is not null as present`, [
    `${APP_SCHEMA}.installation_state`,
  ]);
  if (!exists.rows[0]?.present) return null;
  const rows = await db.query<{ floor: number }>(
    `select schema_compat_floor as floor from ${quoteIdent(APP_SCHEMA)}.installation_state where id = 1`,
  );
  const floor = rows.rows[0]?.floor;
  return typeof floor === 'number' && floor > 0 ? floor : null;
}

/**
 * Like compareHistory, but a database ahead of this release is accepted when
 * every migration this release knows matches and the schema's declared floor
 * is at most the number of migrations this release ships.
 */
export function compareHistoryForRuntime(
  files: readonly MigrationFile[],
  applied: readonly AppliedMigration[],
  floor: number | null,
): { problems: string[]; ahead: number } {
  if (applied.length <= files.length) return { problems: compareHistory(files, applied), ahead: 0 };
  const known = compareHistory(files, applied.slice(0, files.length));
  if (known.length > 0) return { problems: known, ahead: 0 };
  if (floor !== null && files.length >= floor) return { problems: [], ahead: applied.length - files.length };
  return { problems: compareHistory(files, applied), ahead: 0 };
}

export async function getMigrationStatus(db: Queryable, folder = MIGRATIONS_FOLDER): Promise<MigrationStatus> {
  const files = readMigrationJournal(folder);
  const applied = (await readAppliedMigrations(db)) ?? [];
  const floor = applied.length > files.length ? await readSchemaCompatFloor(db) : null;
  const { problems, ahead } = compareHistoryForRuntime(files, applied, floor);
  return {
    expected: files.length,
    applied: applied.length,
    pending: Math.max(0, files.length - applied.length),
    ahead,
    latestApplied: applied.length > 0 ? (files[Math.min(applied.length, files.length) - 1]?.tag ?? null) : null,
    consistent: problems.length === 0,
    problems,
  };
}

/** Least-privilege grants for the runtime role. Idempotent. */
export function runtimeGrantStatements(runtimeRole: string): string[] {
  const role = quoteIdent(assertIdentifier('Runtime role', runtimeRole));
  const app = quoteIdent(APP_SCHEMA);
  const queue = quoteIdent(QUEUE_SCHEMA);
  const meta = quoteIdent(MIGRATIONS_SCHEMA);
  return [
    `grant usage on schema ${app} to ${role}`,
    `grant select, insert, update, delete on all tables in schema ${app} to ${role}`,
    `grant usage, select on all sequences in schema ${app} to ${role}`,
    `grant usage on schema ${meta} to ${role}`,
    `grant select on ${meta}.${quoteIdent(MIGRATIONS_TABLE)} to ${role}`,
    `grant usage on schema ${queue} to ${role}`,
    `grant select, insert, update, delete on all tables in schema ${queue} to ${role}`,
    `grant usage, select on all sequences in schema ${queue} to ${role}`,
    `grant execute on all functions in schema ${queue} to ${role}`,
    // pg-boss runtime-role guidance: no writes to bam, only four columns of version.
    // The runtime role never creates queues or schema objects, so it also gets no
    // DELETE on bam and no INSERT or DELETE on version.
    `revoke insert, update, delete on ${queue}.bam from ${role}`,
    `revoke insert, update, delete on ${queue}.version from ${role}`,
    `grant update (cron_on, flow_on, reindex_on, monitor_backoff_on) on ${queue}.version to ${role}`,
    // The activity history is append-only (1.57). Row security already has no
    // update or delete policy; the privileges are withdrawn too.
    `do $$ begin if to_regclass('${APP_SCHEMA}.activity_events') is not null then revoke update, delete, truncate on ${app}.activity_events from ${role}; end if; end $$`,
    // S02: evidence of where a lead came from is append-only, and do-not-contact
    // entries are withdrawn, never deleted.
    `do $$ begin if to_regclass('${APP_SCHEMA}.lead_source_rows') is not null then revoke update, delete, truncate on ${app}.lead_source_rows from ${role}; end if; end $$`,
    `do $$ begin if to_regclass('${APP_SCHEMA}.suppressions') is not null then revoke delete, truncate on ${app}.suppressions from ${role}; end if; end $$`,
    // S02 cleanup: links from bulk changes to each lead are part of the history, so append-only too.
    `do $$ begin if to_regclass('${APP_SCHEMA}.lead_activity') is not null then revoke update, delete, truncate on ${app}.lead_activity from ${role}; end if; end $$`,
    // S04: recipient history from mail is append-only, and holds are released, never deleted.
    `do $$ begin if to_regclass('${APP_SCHEMA}.recipient_events') is not null then revoke update, delete, truncate on ${app}.recipient_events from ${role}; end if; end $$`,
    `do $$ begin if to_regclass('${APP_SCHEMA}.protection_holds') is not null then revoke delete, truncate on ${app}.protection_holds from ${role}; end if; end $$`,
    // S05: campaign history is append-only; campaigns, enrollments and permission evidence are never deleted.
    ...[
      'campaign_revisions',
      'campaign_draft_edits',
      'campaign_decisions',
      'campaign_plan_drafts',
      'campaign_acknowledgments',
      // A website code's owner never changes (past visits keep their mailbox).
      'attribution_code_history',
    ].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke update, delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    ...['campaigns', 'campaign_enrollments', 'contact_permissions'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    // S06: sending history is kept. Intents, attempts, claims, notifications, placement tests and
    // tokens are never deleted, and interested handoffs are append-only. Only the schedule's rows
    // (IDs and due times) are removed when an intent is parked or finished.
    ...[
      'workspace_sending',
      'send_intents',
      'send_attempts',
      'outreach_claims',
      'notifications',
      'placement_test_addresses',
      'placement_tests',
      'opt_out_tokens',
    ].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    `do $$ begin if to_regclass('${APP_SCHEMA}.conversation_handoffs') is not null then revoke update, delete, truncate on ${app}.conversation_handoffs from ${role}; end if; end $$`,
    // S07: variant assignments and reply labels are append-only; samples, AI settings and tasks,
    // research and outcomes are kept (removal deletes a sample's text, an outcome is withdrawn).
    // Only a workspace's own AI provider key may be deleted, which removes the sealed value.
    ...['campaign_variant_assignments', 'reply_labels'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke update, delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    ...['writing_samples', 'ai_settings', 'ai_tasks', 'company_research', 'research_facts', 'contact_outcomes'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    // Final revamp: saved structures are removed by marking them, and External AI batches are kept.
    ...['email_structures', 'campaign_external_batches'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    // After a large import the worker refreshes planner statistics (ANALYZE) on the lead tables,
    // so the first searches do not run on empty statistics. It calls an owner-owned function for
    // that (migration 0013) instead of holding MAINTAIN, which would also allow VACUUM FULL,
    // CLUSTER, REINDEX and LOCK TABLE. Installations that granted MAINTAIN before lose it here.
    ...['leads', 'lead_source_rows', 'lead_tags', 'tags', 'sources', 'import_rows'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke maintain on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    `do $$ begin if to_regprocedure('${APP_SCHEMA}.refresh_lead_statistics()') is not null then grant execute on function ${app}.refresh_lead_statistics() to ${role}; end if; end $$`,
    `do $$ begin if to_regprocedure('${APP_SCHEMA}.refresh_send_statistics()') is not null then grant execute on function ${app}.refresh_send_statistics() to ${role}; end if; end $$`,
    // S08: the credit ledger, payment notices and refunds are append-only; balances, orders,
    // disputes and trial grants are never deleted, and a trial grant is never changed by the
    // runtime role (its network digest is erased by an owner-owned function). The operator's
    // budget tables are reachable only through owner-owned functions.
    ...['credit_entries', 'payment_events', 'payment_refunds', 'trial_grants'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke update, delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    ...['credit_balances', 'payment_orders', 'payment_disputes'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    ...['ai_budget_totals', 'ai_budget_days', 'ai_budget_reservations'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke all on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    ...[
      'trial_grant_conflict(text, text)',
      'trial_prune_networks()',
      'ai_budget_grant_trial(integer, bigint, bigint, bigint)',
      'ai_budget_reserve(uuid, uuid, uuid, text, bigint, bigint, bigint, integer)',
      'ai_budget_start(uuid, uuid, integer)',
      'ai_budget_finish(uuid, uuid, text, bigint)',
      'ai_budget_status()',
    ].map(
      (f) =>
        `do $$ begin if to_regprocedure('${APP_SCHEMA}.${f}') is not null then grant execute on function ${app}.${f} to ${role}; end if; end $$`,
    ),
    // S09: installation holds and quarantines are set and released by operator commands only;
    // the API and worker read them before every outbound handoff, AI request and purchase.
    ...['installation_state', 'workspace_quarantines'].map(
      (t) =>
        `do $$ begin if to_regclass('${APP_SCHEMA}.${t}') is not null then revoke insert, update, delete, truncate on ${app}.${quoteIdent(t)} from ${role}; end if; end $$`,
    ),
    // No table in the application schema may be emptied wholesale by the runtime role.
    `revoke truncate on all tables in schema ${app} from ${role}`,
  ];
}

export interface MigrateOptions {
  /** Owner-role connection URL. */
  migrationUrl: string;
  /** Runtime role that receives data access. */
  runtimeRole: string;
  logger: Logger;
  folder?: string;
}

export interface MigrateReport {
  appliedBefore: number;
  appliedAfter: number;
  expected: number;
  latest: string | null;
}

const LOCK_WAIT_MS = 60_000;

/** Take the migration lock, or fail after `waitMs` instead of waiting forever behind a stuck migrator. */
async function acquireLock(client: pg.PoolClient, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>('select pg_try_advisory_lock(hashtext($1)) as locked', [
      MIGRATION_LOCK_KEY,
    ]);
    if (rows[0]?.locked) return;
    if (Date.now() > deadline) {
      throw new Error(
        `Another migration has held the lock for more than ${String(waitMs / 1000)} s. Check for a stuck db:migrate.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Every step is idempotent, so a failed run is fixed by correcting the cause and
 * running db:migrate again. Application migrations apply in one transaction:
 * either all pending files apply or none do.
 */
export async function runMigrations(options: MigrateOptions & { lockWaitMs?: number }): Promise<MigrateReport> {
  const folder = options.folder ?? MIGRATIONS_FOLDER;
  const files = readMigrationJournal(folder);
  const pool = new pg.Pool({ connectionString: options.migrationUrl, max: 1, application_name: 'coldoutbox-migrate' });
  pool.on('error', (err) => {
    options.logger.error({ err }, 'idle migration client error');
  });
  // One connection holds the lock and runs the migration, so the lock cannot be
  // lost while the migration transaction is still open.
  const client = await pool.connect();
  let locked = false;
  try {
    await acquireLock(client, options.lockWaitMs ?? LOCK_WAIT_MS);
    locked = true;

    const before = (await readAppliedMigrations(client)) ?? [];
    const problemsBefore = compareHistory(files, before);
    if (problemsBefore.length > 0) throw new MigrationIntegrityError(problemsBefore.join(' '));

    await migrate(drizzle({ client }), {
      migrationsFolder: folder,
      migrationsSchema: MIGRATIONS_SCHEMA,
      migrationsTable: MIGRATIONS_TABLE,
    });

    const after = (await readAppliedMigrations(client)) ?? [];
    const problemsAfter = compareHistory(files, after);
    if (problemsAfter.length > 0 || after.length !== files.length) {
      throw new MigrationIntegrityError(
        problemsAfter.join(' ') ||
          'Not every migration was applied. A new migration may be dated earlier than one already applied; regenerate it.',
      );
    }
    options.logger.info(
      { applied: after.length - before.length, total: after.length },
      'application migrations up to date',
    );

    const boss = createBoss({
      connectionString: options.migrationUrl,
      role: 'migrate',
      logger: options.logger,
      max: 2,
    });
    await boss.start();
    try {
      await ensureQueues(boss);
    } finally {
      await boss.stop({ graceful: false, close: true });
    }
    options.logger.info('job queue schema and queues up to date');

    for (const statement of runtimeGrantStatements(options.runtimeRole)) await client.query(statement);
    options.logger.info({ runtimeRole: options.runtimeRole }, 'runtime role grants applied');
    // S09: declare which releases may run on this schema (see SCHEMA_COMPAT_FLOOR).
    if (after.length >= SCHEMA_COMPAT_FLOOR)
      await client.query(
        `update ${quoteIdent(APP_SCHEMA)}.installation_state set schema_compat_floor = $1, updated_at = now() where id = 1`,
        [SCHEMA_COMPAT_FLOOR],
      );

    return {
      appliedBefore: before.length,
      appliedAfter: after.length,
      expected: files.length,
      latest: files.at(-1)?.tag ?? null,
    };
  } finally {
    if (locked)
      await client.query('select pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
    await pool.end();
  }
}
