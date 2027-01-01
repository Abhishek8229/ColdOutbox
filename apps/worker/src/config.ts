import { z } from 'zod';
import {
  aiConfigProblems,
  aiEnvShape,
  blocklistConfigProblems,
  blocklistEnvShape,
  commonEnvShape,
  databaseUrlRules,
  mailboxConfigProblems,
  mailboxEnvShape,
  parseEnv,
  positiveInt,
  postgresUrl,
  postmasterConfigProblems,
  postmasterEnvShape,
  productionSafetyProblems,
} from '@coldoutbox/runtime';

export const workerEnvShape = {
  ...commonEnvShape,
  DATABASE_URL: postgresUrl(),
  DB_POOL_MAX: positiveInt(3, 20),
  WORKER_CONCURRENCY: positiveInt(2, 8),
  WORKER_HEARTBEAT_SECONDS: positiveInt(10, 60),
  WORKER_POLL_INTERVAL_SECONDS: z.coerce.number().min(0.5).max(30).default(2),
  WORKER_MONITOR_INTERVAL_SECONDS: positiveInt(30, 600),
  /**
   * S09: a file the worker touches after every successful heartbeat, so a
   * container health check can see that it still reaches the database without
   * opening a connection itself. Unset: no file.
   */
  WORKER_HEARTBEAT_FILE: z.string().trim().min(1).max(500).optional(),
  /**
   * Domain checks for lead addresses (existence and mail routing, never one
   * mailbox): `dns` uses this machine's DNS servers, `off` skips them and
   * `fixture` gives fixed answers for automated tests and for local
   * demonstrations with simulated mailboxes (never production). Default: `dns`, except
   * `off` when APP_ENV is test, so tests never send DNS queries by accident.
   */
  DOMAIN_CHECKS: z.enum(['dns', 'off', 'fixture']).optional(),
  /** Mailbox connections (S03). Same settings as the API's. */
  ...mailboxEnvShape,
  /** How often the scheduler looks for mailboxes due for sync. */
  MAILBOX_SCHEDULER_SECONDS: positiveInt(15, 600),
  /** S06: how often the dispatcher looks for due messages (only with OUTBOUND_SENDING on). */
  DISPATCH_SECONDS: positiveInt(5, 300),
  /**
   * S06: the public https origin, used for one-click opt-out links in Gmail
   * messages (RFC 8058). Without it only the plain reply-to-stop line is
   * included. Same value as the API's PUBLIC_ORIGIN.
   */
  PUBLIC_ORIGIN: z.string().trim().optional(),
  /** Blocklist monitoring (S04). Same settings as the API's. */
  ...blocklistEnvShape,
  /** Optional AI writing and company research (S07). Same settings as the API's. */
  ...aiEnvShape,
  /** Google Postmaster Tools (S10). Same settings as the API's. */
  ...postmasterEnvShape,
};

export type WorkerConfig = ReturnType<typeof loadWorkerConfig>;

export function loadWorkerConfig(env: Record<string, string | undefined>) {
  const config = parseEnv(workerEnvShape, env, {
    refine: (c) => [
      ...databaseUrlRules(c.APP_ENV, { DATABASE_URL: c.DATABASE_URL }),
      ...productionSafetyProblems(c.APP_ENV, env),
      ...mailboxConfigProblems(c, c.APP_ENV),
      ...blocklistConfigProblems(c, c.APP_ENV),
      ...aiConfigProblems(c, c.APP_ENV),
      ...postmasterConfigProblems(c, c.APP_ENV),
      ...(c.DOMAIN_CHECKS === 'fixture' &&
      c.APP_ENV !== 'test' &&
      !(c.APP_ENV === 'development' && c.MAILBOX_PROVIDERS === 'simulated')
        ? [
            'DOMAIN_CHECKS=fixture is only for automated tests (APP_ENV=test) and local demonstrations with simulated mailboxes.',
          ]
        : []),
    ],
  });
  return { ...config, DOMAIN_CHECKS: config.DOMAIN_CHECKS ?? (config.APP_ENV === 'test' ? 'off' : 'dns') };
}
