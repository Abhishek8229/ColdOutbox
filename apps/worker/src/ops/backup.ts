import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  applyDecisions,
  applyRecoveryHold,
  createBoss,
  createPool,
  ensureDatabase,
  exportDecisions,
  getMigrationStatus,
  runMigrations,
  tableCounts,
  type Decisions,
  type DecisionReport,
  type RecoveryHoldReport,
} from '@coldoutbox/db';
import type { Logger } from '@coldoutbox/runtime';
import {
  backupManifest,
  backupNames,
  countDifferences,
  decisionsFile,
  decisionsManifest,
  parseRecipients,
  selectExpired,
  type BackupManifest,
  type DecisionsManifest,
} from './manifest.ts';
import {
  OpsError,
  assertDatabaseName,
  databaseOf,
  finished,
  pgEnvironment,
  requireSetting,
  sha256File,
  toolEnvironment,
  userOf,
  withDatabase,
  type OpsSettings,
} from './settings.ts';

/**
 * S09 backup and restore (1.58). Encrypted PostgreSQL dumps with age
 * (https://age-encryption.org), a maintained, audited file encryption tool:
 * the backup host holds only the public recipient, the identity that can
 * decrypt stays elsewhere (ARCHITECTURE.md, "Restore drill").
 */

const newId = () => randomBytes(6).toString('hex');

/** The connection that reads everything for a backup: the backup role, or the administrator. */
export function readerUrl(s: OpsSettings, purpose: string): string {
  return requireSetting(
    s.DATABASE_BACKUP_URL ?? s.DATABASE_ADMIN_URL,
    'DATABASE_BACKUP_URL (or DATABASE_ADMIN_URL)',
    purpose,
  );
}

async function recipientArgs(s: OpsSettings): Promise<{ args: string[]; recipients: string[] }> {
  const parsed = parseRecipients(s.BACKUP_AGE_RECIPIENTS);
  if (parsed.problems.length > 0) throw new OpsError(parsed.problems.join(' '));
  const args = parsed.recipients.flatMap((r) => ['-r', r]);
  if (s.BACKUP_AGE_RECIPIENTS_FILE) {
    const text = await readFile(s.BACKUP_AGE_RECIPIENTS_FILE, 'utf8').catch(() => {
      throw new OpsError('BACKUP_AGE_RECIPIENTS_FILE cannot be read.');
    });
    const fromFile = parseRecipients(text.replace(/^#.*$/gm, ''));
    if (fromFile.problems.length > 0)
      throw new OpsError(fromFile.problems.join(' ').replace('BACKUP_AGE_RECIPIENTS', 'BACKUP_AGE_RECIPIENTS_FILE'));
    args.push('-R', s.BACKUP_AGE_RECIPIENTS_FILE);
    parsed.recipients.push(...fromFile.recipients);
  }
  if (args.length === 0)
    throw new OpsError(
      'Set BACKUP_AGE_RECIPIENTS (an age public key, age1...) so backups are encrypted. Backups are never written unencrypted.',
    );
  return { args, recipients: parsed.recipients };
}

/** Encrypt a stream to `path` with age, returning the SHA-256 and size of what was written. */
async function encryptTo(s: OpsSettings, source: NodeJS.ReadableStream, path: string, args: string[]) {
  const age = spawn(s.AGE, [...args], { stdio: ['pipe', 'pipe', 'pipe'], env: toolEnvironment() });
  const ageDone = finished(age, 'age');
  const hash = createHash('sha256');
  let bytes = 0;
  age.stdout.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    bytes += chunk.length;
  });
  const out = createWriteStream(path, { mode: 0o600 });
  await Promise.all([pipeline(source, age.stdin), pipeline(age.stdout, out)]);
  const result = await ageDone;
  if (result.code !== 0) throw new OpsError(`age failed (exit ${String(result.code)}): ${result.stderr}`);
  return { sha256: hash.digest('hex'), bytes };
}

export interface BackupResult {
  manifest: BackupManifest;
  dataPath: string;
  manifestPath: string;
}

/**
 * One consistent, encrypted backup. A read-only repeatable-read transaction
 * exports its snapshot; the row counts and migration state are read in it
 * and pg_dump dumps exactly that snapshot, so the manifest describes the
 * archive. Written as `.partial`, renamed only when complete.
 */
export async function createBackup(s: OpsSettings, log: Logger): Promise<BackupResult> {
  const dir = resolve(requireSetting(s.BACKUP_DIR, 'BACKUP_DIR', 'write backups'));
  const runtimeUrl = requireSetting(s.DATABASE_URL, 'DATABASE_URL', 'name the runtime role in the manifest');
  const url = readerUrl(s, 'read the database for a backup');
  const { args, recipients } = await recipientArgs(s);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const started = performance.now();
  const pool = createPool({ connectionString: url, max: 1, applicationName: 'coldoutbox-backup', logger: log });
  const client = await pool.connect();
  const id = newId();
  try {
    await client.query('begin isolation level repeatable read read only');
    const meta = await client.query<{ snapshot: string; now: string; version: string; owner: string }>(
      `select pg_export_snapshot() as snapshot, now()::text as now, current_setting('server_version') as version,
              pg_get_userbyid(d.datdba) as owner
         from pg_database d where d.datname = current_database()`,
    );
    const m = meta.rows[0];
    if (!m) throw new OpsError('The database did not describe itself.');
    const tables = await tableCounts(client);
    const migrations = await getMigrationStatus(client);
    const createdAt = new Date(m.now);
    const names = backupNames('backup', createdAt, id);
    const partial = join(dir, `${names.data}.partial`);
    const dump = spawn(
      s.PG_DUMP,
      ['--format=custom', `--snapshot=${m.snapshot}`, '--no-password', '--quote-all-identifiers'],
      { stdio: ['ignore', 'pipe', 'pipe'], env: toolEnvironment(pgEnvironment(url)) },
    );
    // Both sides always finish: the encryption outcome is kept as a value, so a pg_dump failure is
    // reported first (it usually causes the encryption error) and nothing is left unhandled.
    const [encrypted, dumped] = await Promise.all([
      encryptTo(s, dump.stdout, partial, args).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      finished(dump, 'pg_dump'),
    ]);
    if (dumped.code !== 0) {
      await rm(partial, { force: true });
      throw new OpsError(`pg_dump failed (exit ${String(dumped.code)}): ${dumped.stderr}`);
    }
    if (!encrypted.ok) {
      await rm(partial, { force: true });
      throw encrypted.error instanceof Error ? encrypted.error : new OpsError('Encryption failed.');
    }
    const file = encrypted.value;
    await rename(partial, join(dir, names.data));
    const manifest: BackupManifest = backupManifest.parse({
      kind: 'coldoutbox-backup',
      version: 1,
      id,
      createdAt: createdAt.toISOString(),
      snapshotAt: createdAt.toISOString(),
      app: { version: s.COLDOUTBOX_VERSION },
      database: { name: databaseOf(url), serverVersion: m.version, owner: m.owner, runtime: userOf(runtimeUrl) },
      migrations: { applied: migrations.applied, latest: migrations.latestApplied },
      format: 'pg_dump-custom',
      encryption: { tool: 'age', recipients },
      file: { name: names.data, bytes: file.bytes, sha256: file.sha256 },
      tables,
      durationMs: Math.round(performance.now() - started),
    });
    const manifestPath = join(dir, names.manifest);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await client.query('commit');
    return { manifest, dataPath: join(dir, names.data), manifestPath };
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

export function manifestPathFor(dataPath: string): string {
  return dataPath.replace(/\.(dump|json)\.age$/, '.manifest.json');
}

export async function readBackupManifest(dataPath: string): Promise<BackupManifest> {
  const text = await readFile(manifestPathFor(dataPath), 'utf8').catch(() => {
    throw new OpsError(`No manifest next to ${basename(dataPath)}. Keep each backup's .manifest.json with it.`);
  });
  const parsed = backupManifest.safeParse(JSON.parse(text));
  if (!parsed.success) throw new OpsError('The manifest is not a ColdOutbox backup manifest.');
  if (parsed.data.file.name !== basename(dataPath)) throw new OpsError('The manifest describes another file.');
  return parsed.data;
}

/** Size and SHA-256 match the manifest. Never decrypts. */
export async function checkIntegrity(dataPath: string, expected: { bytes: number; sha256: string }) {
  const actual = await sha256File(dataPath);
  if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256)
    throw new OpsError('The backup file does not match its manifest (size or SHA-256). Do not restore it.');
  return actual;
}

/**
 * Verify a backup: the checksum always; with the identity, also decrypt it
 * and have pg_restore read the whole archive's table of contents, without
 * restoring anything.
 */
export async function verifyBackup(s: OpsSettings, dataPath: string, identity: string | null) {
  const manifest = await readBackupManifest(dataPath);
  await checkIntegrity(dataPath, manifest.file);
  if (!identity) return { manifest, decrypted: false, archiveEntries: null };
  const age = spawn(s.AGE, ['--decrypt', '-i', identity, dataPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: toolEnvironment(),
  });
  const list = spawn(s.PG_RESTORE, ['--list'], { stdio: ['pipe', 'pipe', 'pipe'], env: toolEnvironment() });
  const ageDone = finished(age, 'age');
  const listDone = finished(list, 'pg_restore');
  let out = '';
  list.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  // pg_restore --list stops reading once it has the table of contents; the rest is still read here, so
  // age authenticates the whole file (a damaged or truncated file makes it fail).
  let listening = true;
  list.stdin.on('error', () => {
    listening = false;
  });
  list.stdin.on('close', () => {
    listening = false;
  });
  age.stdout.on('data', (chunk: Buffer) => {
    if (listening) list.stdin.write(chunk);
  });
  age.stdout.on('end', () => {
    if (listening) list.stdin.end();
  });
  const [a, l] = await Promise.all([ageDone, listDone]);
  if (a.code !== 0) throw new OpsError(`age could not decrypt the backup: ${a.stderr}`);
  if (l.code !== 0) throw new OpsError(`pg_restore could not read the archive: ${l.stderr}`);
  const entries = out.split('\n').filter((line) => /^\d+;/.test(line)).length;
  if (entries === 0) throw new OpsError('The archive holds no objects.');
  return { manifest, decrypted: true, archiveEntries: entries };
}

export async function listBackups(dir: string): Promise<(BackupManifest & { manifestPath: string })[]> {
  const files = await readdir(dir).catch(() => [] as string[]);
  const out: (BackupManifest & { manifestPath: string })[] = [];
  for (const name of files) {
    if (!name.startsWith('coldoutbox-') || name.startsWith('coldoutbox-decisions-') || !name.endsWith('.manifest.json'))
      continue;
    const parsed = backupManifest.safeParse(JSON.parse(await readFile(join(dir, name), 'utf8').catch(() => '{}')));
    if (parsed.success) out.push({ ...parsed.data, manifestPath: join(dir, name) });
  }
  return out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** Retention: the newest BACKUP_KEEP_MIN stay, others older than BACKUP_RETENTION_DAYS go. Dry run unless `apply`. */
export async function pruneBackups(s: OpsSettings, apply: boolean) {
  const dir = resolve(requireSetting(s.BACKUP_DIR, 'BACKUP_DIR', 'find backups'));
  const all = await listBackups(dir);
  const { keep, remove } = selectExpired(all, {
    keepMin: s.BACKUP_KEEP_MIN,
    retentionDays: s.BACKUP_RETENTION_DAYS,
    now: new Date(),
  });
  if (apply) {
    for (const b of remove) {
      await rm(join(dir, b.file.name), { force: true });
      await rm(b.manifestPath, { force: true });
    }
  }
  return { keep: keep.map((b) => b.file.name), remove: remove.map((b) => b.file.name), applied: apply };
}

/** Export the privacy and access decisions a restore must not undo, encrypted like a backup. */
export async function exportDecisionsFile(s: OpsSettings, log: Logger) {
  const dir = resolve(requireSetting(s.BACKUP_DIR, 'BACKUP_DIR', 'write the decisions export'));
  const { args } = await recipientArgs(s);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pool = createPool({
    connectionString: readerUrl(s, 'read decisions'),
    max: 1,
    applicationName: 'coldoutbox-decisions',
    logger: log,
  });
  let decisions: Decisions;
  try {
    const client = await pool.connect();
    try {
      await client.query('begin isolation level repeatable read read only');
      decisions = await exportDecisions(client);
      await client.query('commit');
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
  const id = newId();
  const names = backupNames('decisions', new Date(decisions.exportedAt), id);
  const partial = join(dir, `${names.data}.partial`);
  const file = await encryptTo(s, Readable.from([JSON.stringify(decisions)]), partial, args);
  await rename(partial, join(dir, names.data));
  const manifest: DecisionsManifest = decisionsManifest.parse({
    kind: 'coldoutbox-decisions',
    version: 1,
    id,
    createdAt: new Date(decisions.exportedAt).toISOString(),
    counts: {
      workspaces: decisions.workspaces.length,
      suppressions: decisions.suppressions.length,
      mailboxes: decisions.mailboxes.length,
      aiCredentials: decisions.aiCredentials.length,
      removedSamples: decisions.removedSamples.length,
      memberships: decisions.memberships.length,
    },
    file: { name: names.data, bytes: file.bytes, sha256: file.sha256 },
  });
  await writeFile(join(dir, names.manifest), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { manifest, path: join(dir, names.data) };
}

async function readDecisions(s: OpsSettings, path: string, identity: string): Promise<Decisions> {
  const manifestText = await readFile(manifestPathFor(path), 'utf8').catch(() => {
    throw new OpsError(`No manifest next to ${basename(path)}.`);
  });
  const manifest = decisionsManifest.parse(JSON.parse(manifestText));
  await checkIntegrity(path, manifest.file);
  const age = spawn(s.AGE, ['--decrypt', '-i', identity, path], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: toolEnvironment(),
  });
  const done = finished(age, 'age');
  const chunks: Buffer[] = [];
  age.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  const result = await done;
  if (result.code !== 0) throw new OpsError(`age could not decrypt ${basename(path)}: ${result.stderr}`);
  const parsed = decisionsFile.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if (!parsed.success) throw new OpsError(`${basename(path)} is not a ColdOutbox decisions export.`);
  return parsed.data;
}

export interface RestoreReport {
  backupId: string;
  database: string;
  snapshotAt: string;
  migrations: { inBackup: number; afterRestore: number };
  countsMatched: boolean;
  hold: RecoveryHoldReport;
  jobsRemoved: number;
  decisions: DecisionReport[];
  timingsMs: { verify: number; restore: number; migrate: number; hold: number; total: number };
}

/**
 * Restore a backup into an empty database, then hold everything (ARCHITECTURE.md,
 * "Restore drill"): migrations bring it to this release, the old job queue is
 * emptied, the recovery hold stops every outbound handoff, AI request and
 * purchase, and newer decisions (opt-outs, removed access) are applied. It
 * refuses a database that already holds ColdOutbox data, so a live
 * installation is never overwritten.
 */
export async function restoreBackup(
  s: OpsSettings,
  log: Logger,
  input: { dataPath: string; identity: string; database: string; decisions: string[]; migrate?: boolean },
): Promise<RestoreReport> {
  const t0 = performance.now();
  const adminUrl = requireSetting(s.DATABASE_ADMIN_URL, 'DATABASE_ADMIN_URL', 'restore into a new database');
  const migrationUrl = requireSetting(
    s.DATABASE_MIGRATION_URL,
    'DATABASE_MIGRATION_URL',
    'bring the restored schema up to date',
  );
  const runtimeUrl = requireSetting(s.DATABASE_URL, 'DATABASE_URL', 'grant the runtime role its access');
  const database = assertDatabaseName(input.database);
  const owner = userOf(migrationUrl);
  const runtime = userOf(runtimeUrl);

  const manifest = await readBackupManifest(input.dataPath);
  await checkIntegrity(input.dataPath, manifest.file);
  if (manifest.database.owner !== owner)
    throw new OpsError(
      `The backup's objects belong to the role ${manifest.database.owner}, but DATABASE_MIGRATION_URL uses ${owner}. Create the restore installation with the same owner role name.`,
    );
  const decisions: Decisions[] = [];
  for (const path of input.decisions) decisions.push(await readDecisions(s, path, input.identity));
  const tVerify = performance.now();

  // The target must be empty: never overwrite an installation.
  const adminPool = createPool({
    connectionString: adminUrl,
    max: 1,
    applicationName: 'coldoutbox-restore',
    logger: log,
  });
  try {
    const exists = await adminPool.query<{ n: number }>(
      `select count(*)::int as n from pg_database where datname = $1`,
      [database],
    );
    if ((exists.rows[0]?.n ?? 0) > 0) {
      const probe = createPool({
        connectionString: withDatabase(adminUrl, database),
        max: 1,
        applicationName: 'coldoutbox-restore',
        logger: log,
      });
      try {
        const used = await probe.query<{ n: number }>(
          `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ('coldoutbox', 'pgboss', 'drizzle') and c.relkind in ('r', 'p')`,
        );
        if ((used.rows[0]?.n ?? 0) > 0)
          throw new OpsError(
            `The database ${database} already holds ColdOutbox data. Restore into a new, empty database; ColdOutbox never overwrites one.`,
          );
      } finally {
        await probe.end();
      }
    }
  } finally {
    await adminPool.end();
  }
  await ensureDatabase({
    adminUrl,
    database,
    owner: { name: owner, password: 'unused' },
    runtime: { name: runtime, password: 'unused' },
  });

  const targetAdmin = withDatabase(adminUrl, database);
  const age = spawn(s.AGE, ['--decrypt', '-i', input.identity, input.dataPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: toolEnvironment(),
  });
  // Object owners are kept (the same role names exist); grants are applied again by the migrations.
  const restore = spawn(
    s.PG_RESTORE,
    ['--exit-on-error', '--single-transaction', '--no-acl', '--no-password', `--dbname=${database}`],
    {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: toolEnvironment(pgEnvironment(targetAdmin)),
    },
  );
  const ageDone = finished(age, 'age');
  const restoreDone = finished(restore, 'pg_restore');
  await pipeline(age.stdout, restore.stdin).catch(() => undefined);
  const [a, r] = await Promise.all([ageDone, restoreDone]);
  if (a.code !== 0) throw new OpsError(`age could not decrypt the backup: ${a.stderr}`);
  if (r.code !== 0) throw new OpsError(`pg_restore failed and rolled back (exit ${String(r.code)}): ${r.stderr}`);
  const tRestore = performance.now();

  const prepared = await prepareRestoredDatabase(log, {
    adminUrl: targetAdmin,
    migrationUrl: withDatabase(migrationUrl, database),
    runtimeRole: runtime,
    backupId: manifest.id,
    snapshotAt: manifest.snapshotAt,
    expectedCounts: manifest.tables,
    decisions,
    migrate: input.migrate ?? true,
  });
  const tEnd = performance.now();
  return {
    backupId: manifest.id,
    database,
    snapshotAt: manifest.snapshotAt,
    migrations: { inBackup: manifest.migrations.applied, afterRestore: prepared.migrationsAfter },
    countsMatched: true,
    hold: prepared.hold,
    jobsRemoved: prepared.jobsRemoved,
    decisions: prepared.decisions,
    timingsMs: {
      verify: Math.round(tVerify - t0),
      restore: Math.round(tRestore - tVerify),
      migrate: prepared.migrateMs,
      hold: prepared.holdMs,
      total: Math.round(tEnd - t0),
    },
  };
}

export interface PreparedRestore {
  migrationsAfter: number;
  jobsRemoved: number;
  hold: RecoveryHoldReport;
  decisions: DecisionReport[];
  migrateMs: number;
  holdMs: number;
}

/**
 * Everything after the data is back (also used by the recovery tests): check
 * the row counts against the manifest, bring the schema to this release
 * (unless `migrate` is false, for a rollback to the previous release, whose
 * own migrate step then applies its grants), remove every old job, and apply
 * the recovery hold and the newer decisions in one transaction.
 */
export async function prepareRestoredDatabase(
  log: Logger,
  input: {
    adminUrl: string;
    migrationUrl: string;
    runtimeRole: string;
    backupId: string;
    snapshotAt: string | null;
    expectedCounts: Record<string, number> | null;
    decisions: Decisions[];
    migrate: boolean;
  },
): Promise<PreparedRestore> {
  const pool = createPool({
    connectionString: input.adminUrl,
    max: 1,
    applicationName: 'coldoutbox-restore',
    logger: log,
  });
  try {
    if (input.expectedCounts) {
      const differences = countDifferences(input.expectedCounts, await tableCounts(pool));
      if (differences.length > 0)
        throw new OpsError(`Restored row counts differ from the manifest: ${differences.slice(0, 5).join('; ')}`);
    }
    const t0 = performance.now();
    let migrationsAfter = (await getMigrationStatus(pool).catch(() => null))?.applied ?? 0;
    if (input.migrate) {
      const report = await runMigrations({
        migrationUrl: input.migrationUrl,
        runtimeRole: input.runtimeRole,
        logger: log,
      });
      migrationsAfter = report.appliedAfter;
    }
    const t1 = performance.now();

    // The old queue never resumes: every job is removed and runnable work is rebuilt from the held state.
    const boss = createBoss({ connectionString: input.migrationUrl, role: 'migrate', logger: log, max: 1 });
    let jobsRemoved = 0;
    await boss.start();
    try {
      for (const q of await boss.getQueues()) jobsRemoved += (await boss.deleteAllJobs(q.name)) ?? 0;
    } finally {
      await boss.stop({ graceful: false, close: true });
    }

    const client = await pool.connect();
    let hold: RecoveryHoldReport;
    const applied: DecisionReport[] = [];
    try {
      await client.query('begin');
      hold = await applyRecoveryHold(client, { backupId: input.backupId, snapshotAt: input.snapshotAt });
      for (const d of input.decisions) applied.push(await applyDecisions(client, d));
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return {
      migrationsAfter,
      jobsRemoved,
      hold,
      decisions: applied,
      migrateMs: Math.round(t1 - t0),
      holdMs: Math.round(performance.now() - t1),
    };
  } finally {
    await pool.end();
  }
}
/** Age of the newest backup in BACKUP_DIR, in hours, or null when there is none. */
export async function newestBackupAgeHours(dir: string): Promise<number | null> {
  const newest = (await listBackups(dir))[0];
  if (!newest) return null;
  const s = await stat(join(dir, newest.file.name)).catch(() => null);
  if (!s) return null;
  return (Date.now() - Date.parse(newest.createdAt)) / 3_600_000;
}
