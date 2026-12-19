import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadWorkerConfig } from '../../apps/worker/src/config.ts';
import { SchemaNotReadyError, startWorker, type RunningWorker } from '../../apps/worker/src/worker.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { waitFor } from '../support/processes.ts';
import {
  DIAGNOSTIC_QUEUE,
  findJob,
  classifyWorker,
  createBoss,
  createDatabase,
  createDiagnosticRun,
  createPool,
  getDiagnosticRun,
  latestHeartbeat,
  type Database,
  type PgBoss,
} from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let pool: pg.Pool;
let db: Database;
let boss: PgBoss;
const workers: RunningWorker[] = [];

function workerConfig(overrides: Record<string, string> = {}) {
  return loadWorkerConfig({
    APP_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: database.url,
    WORKER_POLL_INTERVAL_SECONDS: '0.5',
    WORKER_HEARTBEAT_SECONDS: '1',
    WORKER_MONITOR_INTERVAL_SECONDS: '2',
    ...overrides,
  });
}

async function launch(overrides: Record<string, string> = {}): Promise<RunningWorker> {
  const worker = await startWorker(workerConfig(overrides), silentLogger);
  workers.push(worker);
  return worker;
}

async function request(outcome: 'succeed' | 'fail', holdMs = 0) {
  const result = await createDiagnosticRun(db, boss, { requestKey: `test-${randomUUID()}`, outcome, holdMs });
  if (result.kind !== 'created') throw new Error('expected a new diagnostic run');
  return result.run.id;
}

const viewOf = (id: string) => getDiagnosticRun(db, id);

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  pool = createPool({ connectionString: database.url, max: 4, applicationName: 'test', logger: silentLogger });
  db = createDatabase(pool);
  boss = createBoss({ connectionString: database.url, role: 'api', logger: silentLogger, max: 3 });
  await boss.start();
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop(5_000)));
});

afterAll(async () => {
  await boss.stop({ graceful: false });
  await pool.end();
  await database.drop();
});

describe('worker processing', () => {
  it('processes a submitted job exactly once and records the result', async () => {
    await launch();
    const id = await request('succeed');
    const view = await waitFor(
      async () => {
        const v = await viewOf(id);
        return v?.job?.state === 'completed' ? v : undefined;
      },
      20_000,
      'job completion',
    );
    expect(view.run).toMatchObject({ status: 'completed', effectCount: 1 });
    expect(view.run.completedAt).toBeInstanceOf(Date);
    const job = await findJob(boss, DIAGNOSTIC_QUEUE, id);
    expect(job?.output).toEqual({ applied: true });
  });

  it('records a heartbeat while running and a clean stop afterwards', async () => {
    const worker = await launch();
    const live = await latestHeartbeat(db, 'worker');
    expect(live?.instanceId).toBe(worker.instanceId);
    expect(classifyWorker(live, 5)).toBe('online');

    await worker.stop(5_000);
    const stopped = await latestHeartbeat(db, 'worker');
    expect(stopped?.instanceId).toBe(worker.instanceId);
    expect(stopped?.stoppedAt).toBeInstanceOf(Date);
    expect(classifyWorker(stopped, 5)).toBe('stopped');
  });

  it('keeps jobs submitted while no worker runs and processes them after a restart', async () => {
    const first = await launch();
    await first.stop(5_000);

    const id = await request('succeed');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await viewOf(id))?.job?.state).toBe('created');

    await launch();
    await waitFor(async () => (await viewOf(id))?.job?.state === 'completed', 20_000, 'job completion after restart');
    expect((await viewOf(id))?.run.effectCount).toBe(1);
  });

  it('retries a failing job, then marks it failed with a visible reason and no effect', async () => {
    await launch();
    const id = await request('fail');
    const view = await waitFor(
      async () => {
        const v = await viewOf(id);
        return v?.job?.state === 'failed' ? v : undefined;
      },
      30_000,
      'job failure',
    );
    expect(view.job).toMatchObject({ state: 'failed', retryCount: 2, retryLimit: 2 });
    expect(view.job?.failureMessage).toBe('Synthetic failure requested by the diagnostic run.');
    expect(view.run).toMatchObject({ status: 'queued', effectCount: 0, completedAt: null });
  });

  it('never reports a completed job without its effect while the worker is committing', async () => {
    // Regression: the run row and the job state used to be read separately, so a
    // read could land between them and show "completed" with no effect.
    await launch({ WORKER_CONCURRENCY: '4' });
    const ids = await Promise.all(Array.from({ length: 20 }, () => request('succeed')));
    let observations = 0;
    await waitFor(
      async () => {
        const views = await Promise.all(ids.map(viewOf));
        for (const view of views) {
          observations += 1;
          if (view?.job?.state === 'completed') expect(view.run).toMatchObject({ status: 'completed', effectCount: 1 });
          else expect(view?.run.effectCount).toBe(0);
        }
        return views.every((v) => v?.job?.state === 'completed');
      },
      30_000,
      'all runs to complete',
    );
    expect(observations).toBeGreaterThan(ids.length);
  });

  it('applies the effect once when the same run is delivered by two jobs', async () => {
    const id = await request('succeed');
    // A second, independent job for the same run, as a duplicated message would be.
    const duplicateJobId = await boss.send(DIAGNOSTIC_QUEUE, { runId: id });
    expect(duplicateJobId).toBeTruthy();

    await launch({ WORKER_CONCURRENCY: '2' });
    await waitFor(
      async () => {
        const [a, b] = await Promise.all([
          findJob(boss, DIAGNOSTIC_QUEUE, id),
          findJob(boss, DIAGNOSTIC_QUEUE, duplicateJobId!),
        ]);
        return a?.state === 'completed' && b?.state === 'completed';
      },
      20_000,
      'both deliveries to complete',
    );
    const outputs = await Promise.all([
      findJob(boss, DIAGNOSTIC_QUEUE, id),
      findJob(boss, DIAGNOSTIC_QUEUE, duplicateJobId!),
    ]);
    expect(outputs.map((job) => (job?.output as { applied: boolean }).applied).sort()).toEqual([false, true]);
    expect((await viewOf(id))?.run.effectCount).toBe(1);
  });
});

describe('worker start-up safety', () => {
  it('refuses to start against a database with pending migrations', async () => {
    const empty = await createTestDatabase(cluster, { migrated: false });
    try {
      const config = loadWorkerConfig({ APP_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: empty.url });
      await expect(startWorker(config, silentLogger)).rejects.toBeInstanceOf(SchemaNotReadyError);
    } finally {
      await empty.drop();
    }
  });
});
