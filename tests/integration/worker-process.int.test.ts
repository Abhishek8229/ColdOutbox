import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import {
  crash,
  requestStop,
  startProcess,
  waitFor,
  waitForReady,
  type StartedProcess,
  type StopMethod,
} from '../support/processes.ts';
import {
  DIAGNOSTIC_QUEUE,
  findJob,
  createBoss,
  createDatabase,
  createDiagnosticRun,
  createPool,
  getDiagnosticRun,
  latestHeartbeat,
  type Database,
  type PgBoss,
} from '../support/workspace.ts';

/**
 * These tests run the worker as a real operating-system process, so shutdown
 * and crash behaviour is exercised end to end rather than through mocks.
 */

const cluster = inject('testCluster');

let database: TestDatabase;
let pool: pg.Pool;
let db: Database;
let boss: PgBoss;
const running: StartedProcess[] = [];

function startWorkerProcess(env: Record<string, string> = {}): StartedProcess {
  const started = startProcess({
    entry: 'apps/worker/src/main.ts',
    source: true,
    env: {
      APP_ENV: 'test',
      LOG_LEVEL: 'info',
      DATABASE_URL: database.url,
      WORKER_POLL_INTERVAL_SECONDS: '0.5',
      WORKER_HEARTBEAT_SECONDS: '1',
      WORKER_MONITOR_INTERVAL_SECONDS: '2',
      SHUTDOWN_TIMEOUT_MS: '15000',
      ...env,
    },
  });
  running.push(started);
  return started;
}

async function request(holdMs: number) {
  const result = await createDiagnosticRun(db, boss, {
    requestKey: `test-${randomUUID()}`,
    outcome: 'succeed',
    holdMs,
  });
  if (result.kind !== 'created') throw new Error('expected a new diagnostic run');
  return result.run.id;
}

const stateOf = async (id: string) => (await getDiagnosticRun(db, id))?.job?.state;

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  pool = createPool({ connectionString: database.url, max: 3, applicationName: 'test', logger: silentLogger });
  db = createDatabase(pool);
  boss = createBoss({ connectionString: database.url, role: 'api', logger: silentLogger, max: 3 });
  await boss.start();
});

afterEach(async () => {
  for (const started of running.splice(0)) {
    if (started.child.exitCode === null && started.child.signalCode === null) crash(started);
    await started.exited;
  }
});

afterAll(async () => {
  await boss.stop({ graceful: false });
  await pool.end();
  await database.drop();
});

describe.each<[string, StopMethod]>([
  [process.platform === 'win32' ? 'IPC message (Windows has no SIGTERM for child processes)' : 'SIGTERM', 'signal'],
  ['IPC shutdown message', 'ipc'],
])('graceful shutdown via %s', (_label, method) => {
  it('finishes the in-flight job, records a clean stop and exits 0', async () => {
    const worker = startWorkerProcess();
    const ready = await waitForReady(worker);
    const id = await request(2_000);
    await waitFor(async () => (await stateOf(id)) === 'active', 15_000, 'job to become active');

    requestStop(worker, method);
    expect(await worker.exited).toBe(0);

    const view = await getDiagnosticRun(db, id);
    expect(view?.job?.state).toBe('completed');
    expect(view?.run.effectCount).toBe(1);
    // The stop arrived while the job was still running, and the worker waited for it.
    const log = worker.output();
    expect(log.indexOf('worker stopping')).toBeGreaterThan(-1);
    expect(log.indexOf('worker stopping')).toBeLessThan(log.indexOf('diagnostic run processed'));
    const heartbeat = await latestHeartbeat(db, 'worker');
    expect(heartbeat?.instanceId).toBe(ready.instanceId);
    expect(heartbeat?.stoppedAt).toBeInstanceOf(Date);
    expect(worker.output()).toContain('shutdown finished');
  });
});

describe('shutdown with work that outlasts the timeout', () => {
  it('returns the interrupted job for retry instead of losing it', async () => {
    // Overall budget 6 s leaves the job 1 s to finish; it needs 4 s.
    const first = startWorkerProcess({ SHUTDOWN_TIMEOUT_MS: '6000' });
    await waitForReady(first);
    const id = await request(4_000);
    await waitFor(async () => (await stateOf(id)) === 'active', 15_000, 'job to become active');

    requestStop(first, 'ipc');
    expect(await first.exited).toBe(0);
    const interrupted = await getDiagnosticRun(db, id);
    expect(interrupted?.job?.state).toBe('retry');
    expect(interrupted?.run).toMatchObject({ status: 'queued', effectCount: 0 });

    const second = startWorkerProcess();
    await waitForReady(second);
    await waitFor(async () => (await stateOf(id)) === 'completed', 30_000, 'retried job to complete');
    expect((await getDiagnosticRun(db, id))?.run.effectCount).toBe(1);
  });
});

describe('crash recovery', () => {
  it('recovers a job from a worker killed mid-job and applies its effect once', async () => {
    const doomed = startWorkerProcess();
    await waitForReady(doomed);
    const id = await request(3_000);
    await waitFor(async () => (await stateOf(id)) === 'active', 15_000, 'job to become active');

    crash(doomed);
    await doomed.exited;
    // Nothing was applied, and the job still looks claimed by the dead worker.
    expect((await getDiagnosticRun(db, id))?.run).toMatchObject({ status: 'queued', effectCount: 0 });
    expect(await stateOf(id)).toBe('active');

    // A new worker's supervisor sees the missed heartbeat, fails the stale claim and retries it.
    const rescuer = startWorkerProcess();
    await waitForReady(rescuer);
    await waitFor(async () => (await stateOf(id)) === 'completed', 60_000, 'stale job to be recovered and completed');
    const job = await findJob(boss, DIAGNOSTIC_QUEUE, id);
    expect(job?.retryCount).toBeGreaterThanOrEqual(1);
    expect((await getDiagnosticRun(db, id))?.run.effectCount).toBe(1);
  });
});

describe('database connection loss', () => {
  it('keeps running, retries the interrupted job once and resumes heartbeats', async () => {
    const worker = startWorkerProcess();
    const ready = await waitForReady(worker);
    const id = await request(3_000);
    await waitFor(async () => (await stateOf(id)) === 'active', 15_000, 'job to become active');
    const before = await latestHeartbeat(db, 'worker');

    // Cut every connection the worker holds, as a database restart would.
    const admin = new pg.Client({ connectionString: cluster.adminUrl });
    await admin.connect();
    try {
      const { rows } = await admin.query<{ ok: boolean }>(
        `select pg_terminate_backend(pid) as ok from pg_stat_activity where datname = $1 and application_name like 'coldoutbox-worker%'`,
        [database.name],
      );
      expect(rows.length).toBeGreaterThan(0);
    } finally {
      await admin.end();
    }

    await waitFor(
      async () => (await stateOf(id)) === 'completed',
      60_000,
      'interrupted job to be retried and completed',
    );
    expect((await getDiagnosticRun(db, id))?.run.effectCount).toBe(1);
    await waitFor(
      async () => {
        const after = await latestHeartbeat(db, 'worker');
        return (
          after !== null &&
          after.instanceId === ready.instanceId &&
          before !== null &&
          after.lastSeenAt > before.lastSeenAt
        );
      },
      15_000,
      'heartbeats to resume',
    );
    expect(worker.child.exitCode).toBeNull();

    requestStop(worker, 'ipc');
    expect(await worker.exited).toBe(0);
  });
});
