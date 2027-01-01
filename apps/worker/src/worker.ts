import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
  AI_TASK_QUEUE,
  RESEARCH_QUEUE,
  BLOCKLIST_QUEUE,
  DIAGNOSTIC_QUEUE,
  SENDER_DOMAIN_QUEUE,
  DOMAIN_CHECK_QUEUE,
  LEAD_IMPORT_QUEUE,
  MAILBOX_SYNC_QUEUE,
  POSTMASTER_QUEUE,
  createBoss,
  createDatabase,
  createPool,
  getMigrationStatus,
  markStopped,
  allWorkspaceIds,
  purgeStaleImports,
  pruneHeartbeats,
  pruneTrialNetworks,
  confirmSendingServerMode,
  recordHeartbeat,
  recordSendingServerMode,
  useGenuineRecordsOnly,
  withDbContext,
  type PgBoss,
} from '@coldoutbox/db';
import {
  aiSettings,
  blocklistSettings,
  genuineRecordsOnly,
  mailboxSettings,
  postmasterSettings,
  type Logger,
} from '@coldoutbox/runtime';
import type pg from 'pg';
import type { WorkerConfig } from './config.ts';
import { createDiagnosticRunHandler } from './jobs/diagnostic-run.ts';
import { createDomainCheckHandler } from './jobs/domain-checks.ts';
import { createLeadImportHandler } from './jobs/lead-import.ts';
import {
  createMailProviders,
  fixtureResolver,
  hetrixToolsMonitor,
  livePageReader,
  simulatedBlocklistMonitor,
  simulatedPageReader,
  systemResolver,
} from '@coldoutbox/providers';
import { createBlocklistHandler } from './jobs/blocklist-refresh.ts';
import { createSenderDomainHandler } from './jobs/sender-domain-health.ts';
import { createMailboxSyncHandler, startMailboxScheduler } from './jobs/mailbox-sync.ts';
import { afterMailboxSync, startDispatcher } from './jobs/dispatch.ts';
import { createAiTaskHandler, requeueOpenAiTasks } from './jobs/ai-task.ts';
import { createResearchHandler } from './jobs/company-research.ts';
import { createPostmasterSyncHandler } from './jobs/postmaster-sync.ts';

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

/**
 * Time active jobs get to finish when the process has `totalMs` to shut down.
 * The rest is kept for failing unfinished jobs back to the queue, recording the
 * stop and closing connections, so the outer timeout never cuts that short.
 */
export function jobStopBudgetMs(totalMs: number): number {
  return Math.max(500, Math.min(totalMs - 3_000, Math.floor(totalMs * 0.6)));
}

async function release(log: Logger, pool: pg.Pool, boss: PgBoss | null): Promise<void> {
  await boss?.stop({ graceful: false, close: true }).catch((err: unknown) => {
    log.error({ err }, 'could not stop the job queue client after a failed start');
  });
  await pool.end().catch(() => undefined);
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
  let boss: PgBoss | null = null;
  let timer: NodeJS.Timeout | undefined;
  let scheduler: { stop(): Promise<void> } | null = null;
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let dispatcher: { stop(): Promise<void> } | null = null;

  try {
    // Refuse to process jobs against a schema this release does not expect.
    const migrations = await getMigrationStatus(pool);
    if (!migrations.consistent || migrations.pending > 0) {
      throw new SchemaNotReadyError(
        migrations.problems.join(' ') ||
          `${String(migrations.pending)} migration(s) are pending. Run pnpm db:migrate first.`,
      );
    }

    const settings = mailboxSettings(config);
    // Production and live servers report and read no record a simulator made.
    useGenuineRecordsOnly(db, genuineRecordsOnly(config.APP_ENV, settings.mode));
    // Before any dispatcher starts: turning real sending on stops workspaces with waiting mail until resumed.
    const activation = await recordSendingServerMode(db, settings.outbound);
    if (activation.stopped > 0)
      log.warn({ workspaces: activation.stopped }, 'real sending turned on: waiting mail is stopped until resumed');

    boss = createBoss({
      connectionString: config.DATABASE_URL,
      role: 'worker',
      logger: log,
      max: config.WORKER_CONCURRENCY + 3,
      monitorIntervalSeconds: config.WORKER_MONITOR_INTERVAL_SECONDS,
    });
    await boss.start({ attempts: 3 });

    const identity = { instanceId, service: 'worker' as const, version: config.COLDOUTBOX_VERSION };
    // S09: the container health check reads this file's time; it is written only after the database answered.
    const touch = () =>
      config.WORKER_HEARTBEAT_FILE
        ? writeFile(config.WORKER_HEARTBEAT_FILE, `${new Date().toISOString()}\n`).catch((err: unknown) => {
            log.warn({ err }, 'could not write the heartbeat file');
          })
        : Promise.resolve();
    await recordHeartbeat(db, identity);
    await touch();
    const pruned = await pruneHeartbeats(db, 7);
    if (pruned > 0) log.info({ pruned }, 'removed old heartbeat rows');

    // One heartbeat write at a time, and stop() waits for the one in flight so a
    // late write can never land after the clean stop is recorded.
    let beating = true;
    let inFlight: Promise<void> = Promise.resolve();
    timer = setInterval(() => {
      if (!beating) return;
      inFlight = inFlight.then(() =>
        beating
          ? recordHeartbeat(db, identity)
              .then(() => confirmSendingServerMode(db))
              .then(touch)
              .catch((err: unknown) => {
                log.error({ err }, 'heartbeat write failed');
              })
          : undefined,
      );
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
    // One import at a time per worker process: each holds one connection for its whole transaction.
    await boss.work(
      LEAD_IMPORT_QUEUE,
      { localConcurrency: 1, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
      createLeadImportHandler(db, log, { boss, domainChecks: config.DOMAIN_CHECKS !== 'off' }),
    );
    if (config.DOMAIN_CHECKS !== 'off') {
      const resolver = config.DOMAIN_CHECKS === 'fixture' ? fixtureResolver() : systemResolver();
      await boss.work(
        DOMAIN_CHECK_QUEUE,
        { localConcurrency: 1, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
        createDomainCheckHandler(db, boss, resolver, log),
      );
      // S04: SPF, DKIM, DMARC and MX of the sending domains, with the same DNS setting.
      await boss.work(
        SENDER_DOMAIN_QUEUE,
        { localConcurrency: 1, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
        createSenderDomainHandler(db, resolver, log),
      );
    }
    const blocklist = blocklistSettings(config);
    if (config.APP_ENV === 'production' && blocklist.mode === 'simulated')
      throw new Error('Simulated blocklist results cannot be used in production.');
    if (blocklist.mode !== 'off') {
      await boss.work(
        BLOCKLIST_QUEUE,
        { localConcurrency: 1, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
        createBlocklistHandler(
          db,
          blocklist,
          blocklist.mode === 'simulated' ? simulatedBlocklistMonitor() : hetrixToolsMonitor(),
          log,
        ),
      );
    }
    // S10: Google Postmaster Tools, read-only. Without its client or keys it stays idle and says so.
    const postmaster = postmasterSettings(config);
    if (config.APP_ENV === 'production' && postmaster.mode === 'simulated')
      throw new Error('Simulated Postmaster Tools cannot be used in production.');
    if (postmaster.mode !== 'off' && !postmaster.configured)
      log.warn('POSTMASTER_TOOLS is on but its client or encryption keys are missing; run ops doctor');
    if (postmaster.configured) {
      await boss.work(
        POSTMASTER_QUEUE,
        { localConcurrency: 1, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
        createPostmasterSyncHandler({ db, settings: postmaster, logger: log.child({ component: 'postmaster' }) }),
      );
    }
    const providers = createMailProviders(settings);
    // S07: optional AI and company research, each off unless the operator turned it on.
    const ai = aiSettings(config);
    if (
      config.APP_ENV === 'production' &&
      (ai.mode === 'simulated' || ai.research === 'simulated' || ai.hosted.mode === 'simulated')
    )
      throw new Error('Simulated AI and research cannot be used in production.');
    // S08: hosted drafts (free trial and purchased units) use the same queue and handler. It runs with AI off
    // too, where it calls no provider: tasks left from before are released or held for an owner.
    await boss.work(
      AI_TASK_QUEUE,
      { localConcurrency: 2, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
      createAiTaskHandler({ db, boss, ai, mailKeyring: settings.keyring, logger: log.child({ component: 'ai' }) }),
    );
    if (ai.research !== 'off') {
      await boss.work(
        RESEARCH_QUEUE,
        { localConcurrency: 1, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
        createResearchHandler(
          db,
          ai.research === 'simulated' ? simulatedPageReader() : livePageReader(),
          log.child({ component: 'research' }),
        ),
      );
    }
    if (config.APP_ENV === 'production' && settings.mode === 'simulated')
      throw new Error('Simulated mailbox providers cannot be used in production.');
    if (config.APP_ENV === 'production' && settings.outbound === 'simulated')
      throw new Error('Simulated sending cannot be used in production.');
    if (providers) {
      const mailDeps = {
        db,
        boss,
        providers,
        settings,
        logger: log,
        afterSync: (workspaceId: string, mailboxId: string) =>
          afterMailboxSync({ db, logger: log }, workspaceId, mailboxId),
      };
      // Mail sync waits on providers, not on the database; two mailboxes at a time per process.
      await boss.work(
        MAILBOX_SYNC_QUEUE,
        { localConcurrency: 2, pollingIntervalSeconds: config.WORKER_POLL_INTERVAL_SECONDS, batchSize: 1 },
        createMailboxSyncHandler(mailDeps),
      );
      scheduler = startMailboxScheduler(mailDeps, config.MAILBOX_SCHEDULER_SECONDS);
      // S06: outbound dispatch runs only when the operator turned it on (OUTBOUND_SENDING).
      if (settings.outbound !== 'off') {
        dispatcher = startDispatcher(
          {
            db,
            boss,
            providers,
            settings,
            logger: log.child({ component: 'dispatch' }),
            workerId: instanceId,
            publicOrigin:
              config.PUBLIC_ORIGIN?.startsWith('https://') ||
              (config.APP_ENV !== 'production' &&
                /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(config.PUBLIC_ORIGIN ?? ''))
                ? (config.PUBLIC_ORIGIN ?? null)
                : null,
            sync: mailDeps,
            domainChecks: config.DOMAIN_CHECKS !== 'off',
          },
          config.DISPATCH_SECONDS,
        );
      }
    }
    // S08: erase trial network digests whose retention ended, hourly. The grants themselves stay.
    const prune = () =>
      void withDbContext(db, {}, (tx) => pruneTrialNetworks(tx))
        .then((n) => {
          if (n > 0) log.info({ erased: n }, 'trial network digests past retention erased');
        })
        .catch((err: unknown) => {
          log.warn({ err }, 'could not erase expired trial network digests');
        });
    // Staged import files live at most 24 hours, whether or not anyone uploads again.
    const pruneImports = () =>
      void (async () => {
        const workspaces = await withDbContext(db, { scheduler: 'on' }, (tx) => allWorkspaceIds(tx));
        let removed = 0;
        for (const workspaceId of workspaces)
          removed += await withDbContext(db, { workspaceId }, (tx) => purgeStaleImports(tx, workspaceId));
        if (removed > 0) log.info({ imports: removed }, 'staged import files past retention removed');
      })().catch((err: unknown) => {
        log.warn({ err }, 'could not remove staged import files past retention');
      });
    // AI tasks whose job is gone: every submitted one at startup (also those an earlier release left), then
    // only ones long past the give-up time.
    const queue = boss;
    const requeueAiTasks = (olderThanSeconds: number) =>
      void requeueOpenAiTasks({ db, boss: queue }, olderThanSeconds)
        .then((n) => {
          if (n > 0) log.info({ tasks: n }, 'unfinished AI requests queued to be read again');
        })
        .catch((err: unknown) => {
          log.warn({ err }, 'could not queue unfinished AI requests');
        });
    prune();
    pruneImports();
    requeueAiTasks(0);
    pruneTimer = setInterval(() => {
      prune();
      pruneImports();
      requeueAiTasks(2 * 60 * 60);
    }, 60 * 60_000);
    pruneTimer.unref();
    log.info(
      {
        queues: [DIAGNOSTIC_QUEUE, LEAD_IMPORT_QUEUE, ...(providers ? [MAILBOX_SYNC_QUEUE] : [])],
        concurrency: config.WORKER_CONCURRENCY,
        mailboxes: settings.mode,
        outbound: settings.outbound,
        ai: ai.mode,
        hostedAi: ai.hosted.mode,
        research: ai.research,
        postmaster: postmaster.configured ? postmaster.mode : 'off',
      },
      'worker started',
    );

    const started = boss;
    let stopping: Promise<void> | undefined;
    return {
      instanceId,
      stop(timeoutMs) {
        stopping ??= (async () => {
          log.info({ timeoutMs }, 'worker stopping, waiting for active jobs');
          try {
            await dispatcher?.stop();
            await scheduler?.stop();
            await started.stop({ graceful: true, timeout: timeoutMs, close: true });
          } finally {
            beating = false;
            clearInterval(timer);
            clearInterval(pruneTimer);
            await inFlight;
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
  } catch (err) {
    clearInterval(timer);
    clearInterval(pruneTimer);
    await dispatcher?.stop();
    await scheduler?.stop();
    await release(log, pool, boss);
    throw err;
  }
}
