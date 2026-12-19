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

export function readMigrationJournal(folder = MIGRATIONS_FOLDER): MigrationFile[] {
  const journal = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8')) as {
    entries: { tag: string; when: number }[];
  };
  const files = readMigrationFiles({ migrationsFolder: folder });
  if (files.length !== journal.entries.length)
    throw new MigrationIntegrityError('Migration journal and files disagree');
  return files.map((file, index) => ({
    tag: journal.entries[index]?.tag ?? `#${String(index)}`,
    hash: file.hash,
    createdAt: file.folderMillis,
  }));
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

export interface MigrationStatus {
  expected: number;
  applied: number;
  pending: number;
  latestApplied: string | null;
  consistent: boolean;
  problems: string[];
}

export async function getMigrationStatus(db: Queryable, folder = MIGRATIONS_FOLDER): Promise<MigrationStatus> {
  const files = readMigrationJournal(folder);
  const applied = (await readAppliedMigrations(db)) ?? [];
  const problems = compareHistory(files, applied);
  return {
    expected: files.length,
    applied: applied.length,
    pending: Math.max(0, files.length - applied.length),
    latestApplied: applied.length > 0 ? (files[applied.length - 1]?.tag ?? null) : null,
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
    `revoke insert, update on ${queue}.bam from ${role}`,
    `revoke update on ${queue}.version from ${role}`,
    `grant update (cron_on, flow_on, reindex_on, monitor_backoff_on) on ${queue}.version to ${role}`,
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

export async function runMigrations(options: MigrateOptions): Promise<MigrateReport> {
  const folder = options.folder ?? MIGRATIONS_FOLDER;
  const files = readMigrationJournal(folder);
  const pool = new pg.Pool({ connectionString: options.migrationUrl, max: 2, application_name: 'coldoutbox-migrate' });
  pool.on('error', (err) => {
    options.logger.error({ err }, 'idle migration client error');
  });
  const lockClient = await pool.connect();
  try {
    await lockClient.query('select pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);

    const before = (await readAppliedMigrations(lockClient)) ?? [];
    const problemsBefore = compareHistory(files, before);
    if (problemsBefore.length > 0) throw new MigrationIntegrityError(problemsBefore.join(' '));

    await migrate(drizzle({ client: pool }), {
      migrationsFolder: folder,
      migrationsSchema: MIGRATIONS_SCHEMA,
      migrationsTable: MIGRATIONS_TABLE,
    });

    const after = (await readAppliedMigrations(lockClient)) ?? [];
    const problemsAfter = compareHistory(files, after);
    if (problemsAfter.length > 0 || after.length !== files.length) {
      throw new MigrationIntegrityError(problemsAfter.join(' ') || 'Not every migration was applied.');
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

    for (const statement of runtimeGrantStatements(options.runtimeRole)) await lockClient.query(statement);
    options.logger.info({ runtimeRole: options.runtimeRole }, 'runtime role grants applied');

    return {
      appliedBefore: before.length,
      appliedAfter: after.length,
      expected: files.length,
      latest: files.at(-1)?.tag ?? null,
    };
  } finally {
    await lockClient.query('select pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    lockClient.release();
    await pool.end();
  }
}
