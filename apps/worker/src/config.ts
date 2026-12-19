import { z } from 'zod';
import { commonEnvShape, databaseUrlRules, parseEnv, positiveInt, postgresUrl } from '@coldoutbox/runtime';

export const workerEnvShape = {
  ...commonEnvShape,
  DATABASE_URL: postgresUrl(),
  DB_POOL_MAX: positiveInt(3, 20),
  WORKER_CONCURRENCY: positiveInt(2, 8),
  WORKER_HEARTBEAT_SECONDS: positiveInt(10, 60),
  WORKER_POLL_INTERVAL_SECONDS: z.coerce.number().min(0.5).max(30).default(2),
  WORKER_MONITOR_INTERVAL_SECONDS: positiveInt(30, 600),
};

export type WorkerConfig = ReturnType<typeof loadWorkerConfig>;

export function loadWorkerConfig(env: Record<string, string | undefined>) {
  return parseEnv(workerEnvShape, env, {
    refine: (c) => databaseUrlRules(c.APP_ENV, { DATABASE_URL: c.DATABASE_URL }),
  });
}
