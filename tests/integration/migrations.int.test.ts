import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import {
  DIAGNOSTIC_QUEUE,
  MigrationIntegrityError,
  createBoss,
  getMigrationStatus,
  readMigrationJournal,
  runMigrations,
} from '../support/workspace.ts';

const cluster = inject('testCluster');

async function query<T extends pg.QueryResultRow>(url: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query<T>(text, values);
  } finally {
    await client.end();
  }
}

describe('migrations on a fresh database', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase(cluster, { migrated: false });
  });
  afterAll(() => database.drop());

  it('reports pending migrations before anything is applied', async () => {
    const status = await getMigrationStatus({
      query: (text: string, values?: unknown[]) => query(database.migrationUrl, text, values),
    });
    expect(status).toMatchObject({
      applied: 0,
      pending: readMigrationJournal().length,
      consistent: true,
      latestApplied: null,
    });
  });

  it('installs the schema, the job queue and runtime grants', async () => {
    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report).toMatchObject({
      appliedBefore: 0,
      appliedAfter: readMigrationJournal().length,
      latest: '0000_s00_foundation',
    });

    const tables = await query<{ table_name: string }>(
      database.url,
      `select table_name from information_schema.tables where table_schema = 'coldoutbox' order by table_name`,
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(['diagnostic_runs', 'service_heartbeats']);

    const boss = createBoss({ connectionString: database.url, role: 'api', logger: silentLogger, max: 2 });
    await boss.start();
    try {
      const queue = await boss.getQueue(DIAGNOSTIC_QUEUE);
      expect(queue).toMatchObject({ name: DIAGNOSTIC_QUEUE, retryLimit: 2, expireInSeconds: 60, heartbeatSeconds: 10 });
    } finally {
      await boss.stop({ graceful: false });
    }
  });

  it('is a no-op when run again (upgrade path with nothing new)', async () => {
    const report = await runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    expect(report.appliedBefore).toBe(report.appliedAfter);
    const count = await query<{ n: string }>(
      database.migrationUrl,
      `select count(*) as n from drizzle.__drizzle_migrations`,
    );
    expect(Number(count.rows[0]?.n)).toBe(readMigrationJournal().length);
  });
});

describe('concurrent migrators', () => {
  it('serialise on the advisory lock and apply each migration once', async () => {
    const database = await createTestDatabase(cluster, { migrated: false });
    try {
      const run = () =>
        runMigrations({ migrationUrl: database.migrationUrl, runtimeRole: cluster.runtime.name, logger: silentLogger });
      const reports = await Promise.all([run(), run(), run()]);
      expect(reports.map((r) => r.appliedAfter)).toEqual([1, 1, 1]);
      expect(reports.filter((r) => r.appliedBefore === 0)).toHaveLength(1);
      const count = await query<{ n: string }>(
        database.migrationUrl,
        `select count(*) as n from drizzle.__drizzle_migrations`,
      );
      expect(Number(count.rows[0]?.n)).toBe(1);
    } finally {
      await database.drop();
    }
  });
});

describe('migration history integrity', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase(cluster);
  });
  afterAll(() => database.drop());

  it('refuses to run when an applied migration no longer matches its file', async () => {
    await query(
      database.migrationUrl,
      `update drizzle.__drizzle_migrations set hash = 'edited' where id = (select min(id) from drizzle.__drizzle_migrations)`,
    );
    const run = runMigrations({
      migrationUrl: database.migrationUrl,
      runtimeRole: cluster.runtime.name,
      logger: silentLogger,
    });
    await expect(run).rejects.toBeInstanceOf(MigrationIntegrityError);
    await expect(run).rejects.toThrow(/must never be edited/);
    const status = await getMigrationStatus({
      query: (text: string, values?: unknown[]) => query(database.url, text, values),
    });
    expect(status.consistent).toBe(false);
  });

  it('refuses to run when the database records a migration this release does not know', async () => {
    const original = readMigrationJournal()[0]!;
    await query(database.migrationUrl, `update drizzle.__drizzle_migrations set hash = $1`, [original.hash]);
    await query(
      database.migrationUrl,
      `insert into drizzle.__drizzle_migrations (hash, created_at) values ('future', $1)`,
      [original.createdAt + 1],
    );
    await expect(
      runMigrations({ migrationUrl: database.migrationUrl, runtimeRole: cluster.runtime.name, logger: silentLogger }),
    ).rejects.toThrow(/newer than the code/);
  });
});

describe('runtime role privileges', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase(cluster);
  });
  afterAll(() => database.drop());

  it('can read and write application rows', async () => {
    await query(
      database.url,
      `insert into coldoutbox.diagnostic_runs (request_key, outcome) values ('privilege-check', 'succeed')`,
    );
    const rows = await query<{ n: string }>(database.url, `select count(*) as n from coldoutbox.diagnostic_runs`);
    expect(Number(rows.rows[0]?.n)).toBe(1);
  });

  it.each([
    ['create a table in the application schema', `create table coldoutbox.not_allowed (id int)`],
    ['alter an application table', `alter table coldoutbox.diagnostic_runs add column x int`],
    ['create a schema', `create schema not_allowed`],
    ['change migration history', `delete from drizzle.__drizzle_migrations`],
    ['queue a job queue migration command', `insert into pgboss.bam (name) values ('x')`],
  ])('cannot %s', async (_label, statement) => {
    await expect(query(database.url, statement)).rejects.toThrow(/permission denied|must be owner/);
  });

  it('shares the application database with no one through PUBLIC', async () => {
    const result = await query<{ public_access: boolean }>(
      database.migrationUrl,
      `select exists (select 1 from pg_database d, aclexplode(d.datacl) a where d.datname = $1 and a.grantee = 0) as public_access`,
      [database.name],
    );
    expect(result.rows[0]?.public_access).toBe(false);
  });

  it('enforces table constraints', async () => {
    await expect(
      query(
        database.url,
        `insert into coldoutbox.diagnostic_runs (request_key, outcome) values ('constraint-check', 'explode')`,
      ),
    ).rejects.toThrow(/diagnostic_runs_outcome_check/);
    await expect(
      query(
        database.url,
        `insert into coldoutbox.diagnostic_runs (request_key, outcome, hold_ms) values ('constraint-check', 'succeed', 999999)`,
      ),
    ).rejects.toThrow(/diagnostic_runs_hold_ms_check/);
    await expect(
      query(
        database.url,
        `insert into coldoutbox.diagnostic_runs (request_key, outcome, status) values ('constraint-check', 'succeed', 'completed')`,
      ),
    ).rejects.toThrow(/diagnostic_runs_completion_check/);
  });
});
