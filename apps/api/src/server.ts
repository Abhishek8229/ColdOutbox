import { createBoss, createDatabase, createPool, recordSendingServerMode } from '@coldoutbox/db';
import { mailboxSettings, type Logger } from '@coldoutbox/runtime';
import { buildApp, type ApiApp } from './app.ts';
import { DEFAULT_WEB_DIST, type ApiConfig } from './config.ts';

export interface RunningServer {
  app: ApiApp;
  address: string;
  stop(): Promise<void>;
}

/**
 * How long in-flight responses get to finish before remaining connections are
 * closed. A client that stops reading a response would otherwise hold the
 * graceful close open until the whole shutdown budget runs out.
 */
export function httpCloseGraceMs(shutdownTimeoutMs: number): number {
  return Math.max(500, Math.min(5_000, Math.floor(shutdownTimeoutMs / 3)));
}

/** Open connections, build the app and listen. `stop()` drains requests then closes connections. */
export async function startServer(config: ApiConfig, logger: Logger): Promise<RunningServer> {
  const pool = createPool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    applicationName: 'coldoutbox-api',
    logger,
  });
  const db = createDatabase(pool);
  // The API only enqueues and reads jobs. It never migrates or supervises the queue.
  const boss = createBoss({ connectionString: config.DATABASE_URL, role: 'api', logger, max: 3 });
  try {
    await boss.start({ attempts: 3 });
  } catch (err) {
    await pool.end();
    throw err;
  }

  // Sending turned on again later needs a person's resume (see recordSendingServerMode).
  if (mailboxSettings(config).outbound === 'off')
    await recordSendingServerMode(db, 'off').catch((err: unknown) => {
      logger.warn({ err }, 'could not record that sending is off; the worker records it too');
    });
  const app = await buildApp({ config, logger, pool, db, boss, webDist: config.WEB_DIST_DIR ?? DEFAULT_WEB_DIST });
  let address: string;
  try {
    address = await app.listen({ host: config.API_HOST, port: config.API_PORT });
  } catch (err) {
    await boss.stop({ graceful: false });
    await pool.end();
    throw err;
  }

  const graceMs = httpCloseGraceMs(config.SHUTDOWN_TIMEOUT_MS);
  let stopping: Promise<void> | undefined;
  return {
    app,
    address,
    stop() {
      stopping ??= (async () => {
        // Stop accepting connections, let in-flight responses finish, then cut what is left.
        const closed = app.close();
        let timer: NodeJS.Timeout | undefined;
        const graceExpired = new Promise<'expired'>((resolve) => {
          timer = setTimeout(() => {
            resolve('expired');
          }, graceMs);
        });
        if ((await Promise.race([closed.then(() => 'closed' as const), graceExpired])) === 'expired') {
          const open = await new Promise<number>((resolve) => {
            app.server.getConnections((err, count) => {
              resolve(err ? -1 : count);
            });
          });
          logger.warn({ graceMs, openConnections: open }, 'closing HTTP connections that did not finish in time');
          app.server.closeAllConnections();
        }
        clearTimeout(timer);
        await closed;
        logger.info('http server closed');
        await boss.stop({ graceful: true, timeout: 5_000 });
        logger.info('job queue client stopped');
        await pool.end();
        logger.info('database pool closed');
      })();
      return stopping;
    },
  };
}
