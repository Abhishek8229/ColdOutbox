import { createBoss, createDatabase, createPool } from '@coldoutbox/db';
import type { Logger } from '@coldoutbox/runtime';
import { buildApp, type ApiApp } from './app.ts';
import { DEFAULT_WEB_DIST, type ApiConfig } from './config.ts';

export interface RunningServer {
  app: ApiApp;
  address: string;
  stop(): Promise<void>;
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

  const app = await buildApp({ config, logger, pool, db, boss, webDist: config.WEB_DIST_DIR ?? DEFAULT_WEB_DIST });
  let address: string;
  try {
    address = await app.listen({ host: config.API_HOST, port: config.API_PORT });
  } catch (err) {
    await boss.stop({ graceful: false });
    await pool.end();
    throw err;
  }

  let stopping: Promise<void> | undefined;
  return {
    app,
    address,
    stop() {
      stopping ??= (async () => {
        await app.close();
        await boss.stop({ graceful: true, timeout: 5_000 });
        await pool.end();
      })();
      return stopping;
    },
  };
}
