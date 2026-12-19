import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { commonEnvShape, databaseUrlRules, parseEnv, port, positiveInt, postgresUrl } from '@coldoutbox/runtime';

/** Built web assets, relative to this file in both src/ and dist/. */
export const DEFAULT_WEB_DIST = fileURLToPath(new URL('../../web/dist', import.meta.url));

export const apiEnvShape = {
  ...commonEnvShape,
  DATABASE_URL: postgresUrl(),
  DB_POOL_MAX: positiveInt(5, 50),
  API_HOST: z.string().trim().min(1).default('127.0.0.1'),
  API_PORT: port(4310),
  /** Directory with the built web app. Set to an empty value to use the default. */
  WEB_DIST_DIR: z.string().trim().min(1).optional(),
  /** A worker heartbeat older than this is reported as stale. */
  WORKER_STALE_AFTER_SECONDS: positiveInt(30, 3600),
};

export type ApiConfig = ReturnType<typeof loadApiConfig>;

export function loadApiConfig(env: Record<string, string | undefined>) {
  return parseEnv(apiEnvShape, env, {
    refine: (c) => {
      const problems = databaseUrlRules(c.APP_ENV, { DATABASE_URL: c.DATABASE_URL });
      if (c.WEB_DIST_DIR !== undefined && !existsSync(c.WEB_DIST_DIR))
        problems.push('WEB_DIST_DIR: directory does not exist');
      return problems;
    },
  });
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const isLoopbackHost = (host: string): boolean => LOOPBACK_HOSTS.has(host.toLowerCase());

/**
 * Development diagnostics (status data and synthetic jobs) have no sign-in, so
 * they exist only outside production and only when the API listens on loopback.
 */
export const diagnosticsEnabled = (config: ApiConfig): boolean =>
  config.APP_ENV !== 'production' && isLoopbackHost(config.API_HOST);
