import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import {
  DIAGNOSTIC_QUEUE,
  findJob,
  createBoss,
  createDatabase,
  createDiagnosticRun,
  createPool,
  diagnosticRuns,
  enqueueDiagnosticRun,
  type Database,
  type PgBoss,
} from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let pool: pg.Pool;
let db: Database;
let boss: PgBoss;

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  pool = createPool({ connectionString: database.url, max: 8, applicationName: 'test', logger: silentLogger });
  db = createDatabase(pool);
  boss = createBoss({ connectionString: database.url, role: 'api', logger: silentLogger, max: 4 });
  await boss.start();
});

afterAll(async () => {
  await boss.stop({ graceful: false });
  await pool.end();
  await database.drop();
});

const key = () => `test-${randomUUID()}`;

async function jobCountFor(runId: string): Promise<number> {
  const result = await pool.query<{ n: string }>(
    `select count(*) as n from pgboss.job where name = $1 and data->>'runId' = $2`,
    [DIAGNOSTIC_QUEUE, runId],
  );
  return Number(result.rows[0]?.n);
}

describe('enqueue inside a business transaction', () => {
  it('commits the run and its job together', async () => {
    const result = await createDiagnosticRun(db, boss, { requestKey: key(), outcome: 'succeed', holdMs: 0 });
    expect(result.kind).toBe('created');
    if (result.kind !== 'created') return;
    const job = await findJob(boss, DIAGNOSTIC_QUEUE, result.run.id);
    expect(job).toMatchObject({ id: result.run.id, state: 'created', data: { runId: result.run.id } });
  });

  it('leaves neither a run nor a job when the transaction rolls back after enqueueing', async () => {
    const requestKey = key();
    let runId: string | undefined;
    await expect(
      db.transaction(async (tx) => {
        const result = await enqueueDiagnosticRun(tx, boss, { requestKey, outcome: 'succeed', holdMs: 0 });
        if (result.kind === 'created') runId = result.run.id;
        // The job is visible inside the transaction before the rollback.
        const inside = await tx.execute(sql`select count(*)::int as n from pgboss.job where id = ${runId ?? null}`);
        expect(inside.rows[0]).toEqual({ n: 1 });
        throw new Error('simulated failure after enqueue');
      }),
    ).rejects.toThrow('simulated failure after enqueue');

    expect(runId).toBeDefined();
    expect(await db.select().from(diagnosticRuns).where(eq(diagnosticRuns.requestKey, requestKey))).toEqual([]);
    expect(await findJob(boss, DIAGNOSTIC_QUEUE, runId!)).toBeNull();
    expect(await jobCountFor(runId!)).toBe(0);
  });

  it('rejects invalid input before writing anything', async () => {
    const requestKey = key();
    await expect(createDiagnosticRun(db, boss, { requestKey, outcome: 'succeed', holdMs: -1 })).rejects.toThrow(
      RangeError,
    );
    expect(await db.select().from(diagnosticRuns).where(eq(diagnosticRuns.requestKey, requestKey))).toEqual([]);
  });
});

describe('request keys prevent duplicate work', () => {
  it('returns the recorded run for a repeated request and creates one job', async () => {
    const request = { requestKey: key(), outcome: 'succeed' as const, holdMs: 0 };
    const first = await createDiagnosticRun(db, boss, request);
    const second = await createDiagnosticRun(db, boss, request);
    expect(first.kind).toBe('created');
    expect(second.kind).toBe('existing');
    if (first.kind !== 'created' || second.kind !== 'existing') return;
    expect(second.run.id).toBe(first.run.id);
    expect(await jobCountFor(first.run.id)).toBe(1);
  });

  it('reports a conflict when a key is reused with different content', async () => {
    const requestKey = key();
    await createDiagnosticRun(db, boss, { requestKey, outcome: 'succeed', holdMs: 0 });
    const reused = await createDiagnosticRun(db, boss, { requestKey, outcome: 'fail', holdMs: 0 });
    expect(reused).toEqual({ kind: 'conflict' });
  });

  it('creates exactly one run and one job under concurrent identical requests', async () => {
    const request = { requestKey: key(), outcome: 'succeed' as const, holdMs: 0 };
    const results = await Promise.all(Array.from({ length: 6 }, () => createDiagnosticRun(db, boss, request)));
    const created = results.filter((r) => r.kind === 'created');
    expect(created).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'existing')).toHaveLength(5);
    const ids = new Set(results.map((r) => (r.kind === 'conflict' ? null : r.run.id)));
    expect(ids.size).toBe(1);
    const [runId] = [...ids];
    expect(await jobCountFor(runId!)).toBe(1);
  });

  it('cannot enqueue a second job with the same job ID', async () => {
    const result = await createDiagnosticRun(db, boss, { requestKey: key(), outcome: 'succeed', holdMs: 0 });
    if (result.kind !== 'created') throw new Error('expected a new run');
    const again = await boss.send(DIAGNOSTIC_QUEUE, { runId: result.run.id }, { id: result.run.id });
    expect(again).toBeNull();
    expect(await jobCountFor(result.run.id)).toBe(1);
  });
});
