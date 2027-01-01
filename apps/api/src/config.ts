import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { parseCreditPacks } from '@coldoutbox/core';
import { isPlausibleGoogleClientId } from '@coldoutbox/providers';
import {
  aiConfigProblems,
  aiEnvShape,
  analyticsConfigProblems,
  analyticsEnvShape,
  blocklistConfigProblems,
  blocklistEnvShape,
  commonEnvShape,
  databaseUrlRules,
  mailboxConfigProblems,
  mailboxEnvShape,
  parseEnv,
  paymentsConfigProblems,
  paymentsEnvShape,
  port,
  positiveInt,
  postgresUrl,
  postmasterConfigProblems,
  postmasterEnvShape,
  productionSafetyProblems,
} from '@coldoutbox/runtime';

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

  /**
   * Public OAuth web client ID for "Continue with Google". No client secret is
   * used. Missing or malformed: sign-in is turned off and the API says why.
   */
  GOOGLE_CLIENT_ID: z.string().trim().optional(),
  /** The exact browser origin in production, for example https://coldoutbox.example.com. Required in production. */
  PUBLIC_ORIGIN: z.string().trim().optional(),
  /** Sign out after this long without activity. */
  SESSION_IDLE_MINUTES: positiveInt(720, 10_080),
  /** Sign out after this long regardless of activity. */
  SESSION_ABSOLUTE_HOURS: positiveInt(168, 720),
  /** How long an invitation link stays usable. */
  INVITATION_TTL_HOURS: positiveInt(168, 720),
  /** Per address, per minute, for sign-in requests. */
  AUTH_RATE_LIMIT_PER_MINUTE: positiveInt(20, 10_000),
  /** Per client address, per minute, for other API requests. */
  API_RATE_LIMIT_PER_MINUTE: positiveInt(300, 100_000),
  /**
   * Addresses or CIDR ranges of the reverse proxies in front of the API,
   * comma-separated, for example 127.0.0.1 or 10.0.0.0/8. Only then is the
   * client address taken from X-Forwarded-For, so rate limits apply per client
   * instead of to everyone behind the proxy. Unset: no proxy is trusted.
   */
  TRUST_PROXY: z.string().trim().optional(),
  /**
   * Automated tests only: JSON object of key ID to PEM public key used instead
   * of Google's published keys. Refused unless APP_ENV is test.
   */
  AUTH_TEST_IDP_KEYS: z.string().trim().optional(),
  /** Largest upload accepted for an import, in MiB. */
  IMPORT_MAX_MB: positiveInt(25, 100),
  /** Most data rows one import may hold. */
  IMPORT_MAX_ROWS: positiveInt(25_000, 100_000),
  /** A queued or running import without progress for this long can be retried. */
  IMPORT_STALLED_MINUTES: positiveInt(15, 1_440),
  /** An export whose download stops being read for this long is given up and rolled back. */
  EXPORT_STALL_SECONDS: positiveInt(60, 600),
  /** Same setting as the worker's: whether domain checks run (dns or fixture) or are off. */
  DOMAIN_CHECKS: z.enum(['dns', 'off', 'fixture']).optional(),
  /** Mailbox connections (S03): off, live or simulated, client registrations and token keys. Same as the worker's. */
  ...mailboxEnvShape,
  /** Blocklist monitoring (S04): off, simulated or live (each workspace's own HetrixTools key). Same as the worker's. */
  ...blocklistEnvShape,
  /** Optional AI writing and company research (S07): off, simulated or live. Same as the worker's. */
  ...aiEnvShape,
  /** One-time purchases of drafting units (S08): off, simulated or razorpay (needs approval). API only. */
  ...paymentsEnvShape,
  /** Google Postmaster Tools (S10): off, simulated or live, read-only. Same as the worker's. */
  ...postmasterEnvShape,
  /** Website analytics (Simple Analytics): off, simulated or live (each workspace's own key). API only. */
  ...analyticsEnvShape,

  /**
   * S09 abuse controls: limits per workspace for each kind of sensitive
   * operation, independent of the per-address request limits above.
   */
  LIMIT_IMPORTS_PER_HOUR: positiveInt(30, 10_000),
  LIMIT_EXPORTS_PER_HOUR: positiveInt(30, 10_000),
  LIMIT_AI_REQUESTS_PER_HOUR: positiveInt(300, 100_000),
  LIMIT_MAILBOX_CONSENT_PER_HOUR: positiveInt(20, 10_000),
  LIMIT_INVITATIONS_PER_DAY: positiveInt(100, 10_000),
  LIMIT_MANUAL_SENDS_PER_HOUR: positiveInt(120, 10_000),
  LIMIT_PURCHASES_PER_HOUR: positiveInt(20, 10_000),
  LIMIT_NEW_LEADS_PER_HOUR: positiveInt(300, 100_000),
  /**
   * New accounts one client network may create per hour. Existing accounts always sign in.
   * Default 20, except 10,000 when APP_ENV is test, where every synthetic account signs in from loopback.
   */
  SIGNUP_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(10_000).optional(),
  /** Most leads one workspace may hold (archived included). */
  WORKSPACE_MAX_LEADS: positiveInt(100_000, 5_000_000),
  /** Most imports one workspace may have queued or running at once, so one workspace cannot fill the import queue. */
  WORKSPACE_MAX_ACTIVE_IMPORTS: positiveInt(2, 20),
  /** How people reach the operator about a paused workspace, for example an email address. Shown in that message. */
  OPERATOR_CONTACT: z.string().trim().max(200).optional(),
};

export type ApiConfig = ReturnType<typeof loadApiConfig>;

export type SignInState = 'available' | 'not_configured' | 'misconfigured';

/** Whether real sign-in can run with this configuration. Never returns the value itself. */
export function signInState(config: Pick<ApiConfig, 'GOOGLE_CLIENT_ID'>): SignInState {
  if (config.GOOGLE_CLIENT_ID === undefined) return 'not_configured';
  return isPlausibleGoogleClientId(config.GOOGLE_CLIENT_ID) ? 'available' : 'misconfigured';
}

function parseTestKeys(raw: string): Record<string, string> | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return null;
    for (const [kid, pem] of entries) {
      if (kid.length === 0 || typeof pem !== 'string' || !pem.includes('-----BEGIN PUBLIC KEY-----')) return null;
    }
    return Object.fromEntries(entries) as Record<string, string>;
  } catch {
    return null;
  }
}

export function testIdentityKeys(config: Pick<ApiConfig, 'AUTH_TEST_IDP_KEYS'>): Record<string, string> | null {
  return config.AUTH_TEST_IDP_KEYS ? parseTestKeys(config.AUTH_TEST_IDP_KEYS) : null;
}

const PROXY_ENTRY = /^[0-9a-fA-F:.]+(\/\d{1,3})?$/;

/** The trusted proxy list, or false when none is configured. */
export function trustedProxies(config: Pick<ApiConfig, 'TRUST_PROXY'>): string[] | false {
  if (!config.TRUST_PROXY) return false;
  return config.TRUST_PROXY.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === 'https:' || url.protocol === 'http:');
  } catch {
    return false;
  }
}

export function loadApiConfig(env: Record<string, string | undefined>) {
  const config = parseEnv(apiEnvShape, env, {
    refine: (c) => {
      const problems = databaseUrlRules(c.APP_ENV, { DATABASE_URL: c.DATABASE_URL });
      problems.push(...productionSafetyProblems(c.APP_ENV, env));
      problems.push(...mailboxConfigProblems(c, c.APP_ENV));
      problems.push(...blocklistConfigProblems(c, c.APP_ENV));
      problems.push(...aiConfigProblems(c, c.APP_ENV));
      problems.push(...postmasterConfigProblems(c, c.APP_ENV));
      problems.push(...analyticsConfigProblems(c, c.APP_ENV));
      problems.push(...paymentsConfigProblems(c, c.APP_ENV, parseCreditPacks(c.CREDIT_PACKS).problems));
      if (c.WEB_DIST_DIR !== undefined && !existsSync(c.WEB_DIST_DIR))
        problems.push('WEB_DIST_DIR: directory does not exist');
      if (c.AUTH_TEST_IDP_KEYS !== undefined) {
        if (c.APP_ENV !== 'test')
          problems.push('AUTH_TEST_IDP_KEYS: test sign-in keys are refused outside APP_ENV=test');
        else if (parseTestKeys(c.AUTH_TEST_IDP_KEYS) === null)
          problems.push('AUTH_TEST_IDP_KEYS: must be a JSON object of key ID to PEM public key');
      }
      if (c.TRUST_PROXY !== undefined) {
        const entries = c.TRUST_PROXY.split(',')
          .map((entry) => entry.trim())
          .filter(Boolean);
        if (entries.length === 0 || !entries.every((entry) => PROXY_ENTRY.test(entry)))
          problems.push('TRUST_PROXY: must be a comma-separated list of IP addresses or CIDR ranges');
      }
      if (c.PUBLIC_ORIGIN !== undefined && !isOrigin(c.PUBLIC_ORIGIN))
        problems.push('PUBLIC_ORIGIN: must be an origin such as https://coldoutbox.example.com, with no path');
      if (c.APP_ENV === 'production') {
        if (c.PUBLIC_ORIGIN === undefined) problems.push('PUBLIC_ORIGIN: required in production');
        else if (!c.PUBLIC_ORIGIN.startsWith('https://')) problems.push('PUBLIC_ORIGIN: production requires https');
      }
      return problems;
    },
  });
  return {
    ...config,
    SIGNUP_LIMIT_PER_HOUR: config.SIGNUP_LIMIT_PER_HOUR ?? (config.APP_ENV === 'test' ? 10_000 : 20),
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const isLoopbackHost = (host: string): boolean => LOOPBACK_HOSTS.has(host.toLowerCase());

/**
 * Development diagnostics (status data and synthetic jobs) have no sign-in, so
 * they exist only outside production and only when the API listens on loopback.
 */
export const diagnosticsEnabled = (config: ApiConfig): boolean =>
  config.APP_ENV !== 'production' && isLoopbackHost(config.API_HOST);

/** Domain checks run unless turned off; tests are off unless they ask for the fixture resolver. */
export function domainChecksEnabled(config: Pick<ApiConfig, 'DOMAIN_CHECKS' | 'APP_ENV'>): boolean {
  const mode = config.DOMAIN_CHECKS ?? (config.APP_ENV === 'test' ? 'off' : 'dns');
  return mode !== 'off';
}
