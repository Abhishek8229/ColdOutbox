import { randomUUID } from 'node:crypto';
import {
  DIAGNOSTIC_QUEUE,
  createBoss,
  createDatabase,
  createPool,
  getMigrationStatus,
  markStopped,
  pruneHeartbeats,
  recordHeartbeat,
} from '@coldoutbox/db';
import type { Logger } from '@coldoutbox/runtime';
import type { WorkerConfig } from './config.ts';
import { createDiagnosticRunHandler } from './jobs/diagnostic-run.ts';

export interface RunningWorker {
  instanceId: string;
  /** Stop fetching, let active jobs finish within `timeoutMs`, record a clean stop. */
  stop(timeoutMs: number): Promise<void>;
}

export class SchemaNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaNotReadyError';
  }
}

export async function startWorker(config: WorkerConfig, logger: Logger): Promise<RunningWorker> {
  const instanceId = randomUUID();
  const log = logger.child({ instanceId });
  const pool = createPool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    applicationName: 'coldoutbox-worker',
    logger: log,
  });
  const db = createDatabase(pool);

  // Refuse to process jobs against a schema this release does not expect.
  const migrations = await getMigrationStatus(pool).catch(async (err: unknown) => {
    await pool.end();
    throw err;
  });
  if (!migrations.consistent || migrations.pending > 0) {
    await pool.end();
    throw new SchemaNotReadyError(
      migrations.problems.join(' ') ||
        `${String(migrations.pending)} migration(s) are pending. Run pnpm db:migrate first.`,
    );
  }

  const boss = createBoss({
    connectionString: config.DATABASE_URL,
    role: 'worker',
    logger: log,
    max: config.WORKER_CONCURRENCY + 3,
    monitorIntervalSeconds: config.WORKER_MONITOR_INTERVAL_SECONDS,
  });
  try {
    await boss.start({ attempts: 3 });
  } catch (err) {
    await pool.end();
    throw err;
  }

  const identity = { instanceId, service: 'worker' as const, version: config.COLDOUTBOX_VERSION };
  await recordHeartbeat(db, identity);
  const pruned = await pruneHeartbeats(db, 7);
  if (pruned > 0) log.info({ pruned }, 'removed old heartbeat rows');

  let beating = true;
  const timer = setInterval(() => {
    if (!beating) return;
    recordHeartbeat(db, identity).catch((err: unknown) => {
      log.error({ err }, 'heartbeat write failed');
    });
  }, config.WORKER_HEARTBEAT_SECONDS * 1000);
  timer.unref();

  await boss.work(
    DIAGNOSTIC_QUEUE,
    {
      transactional: true,
      localConcurrency: config.WORKER_CONCURRENCY,
      pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS,
      batchSize: 1,
    },
    createDiagnosticRunHandler(log),
  );
  log.info({ queue: DIAGNOSTIC_QUEUE, concurrency: config.WORKER_CONCURRENCY }, 'worker started');

  let stopping: Promise<void> | undefined;
  return {
    instanceId,
    stop(timeoutMs) {
      stopping ??= (async () => {
        log.info({ timeoutMs }, 'worker stopping, waiting for active jobs');
        try {
          await boss.stop({ graceful: true, timeout: timeoutMs, close: true });
        } finally {
          beating = false;
          clearInterval(timer);
          await markStopped(db, instanceId).catch((err: unknown) => {
            log.error({ err }, 'could not record clean stop');
          });
          await pool.end();
        }
        log.info('worker stopped');
      })();
      return stopping;
    },
  };
}
