import { z } from 'zod';
import type { AppEnv } from './config.ts';
import { createKeyring, keyringProblems, type Keyring } from './sealed.ts';

/**
 * Website analytics (Simple Analytics), for the API. Off unless configured.
 *
 * - off: no analytics. Results, sending and attribution keep working; the
 *   screens say analytics are not set up on this server.
 * - simulated: deterministic synthetic counts from
 *   packages/providers/src/simple-analytics.ts, for development and tests.
 *   No network call and no key. Refused in production.
 * - live: each workspace's owner enters the API key of the workspace's own
 *   Simple Analytics account. The key is sealed with the same external keys
 *   as mailbox authorizations (MAILBOX_TOKEN_KEYS and MAILBOX_TOKEN_KEY_ID),
 *   which must be set.
 */

export const ANALYTICS_MODES = ['off', 'simulated', 'live'] as const;
export type AnalyticsMode = (typeof ANALYTICS_MODES)[number];

export const analyticsEnvShape = {
  WEBSITE_ANALYTICS: z.enum(ANALYTICS_MODES).default('off'),
};

interface AnalyticsEnv {
  WEBSITE_ANALYTICS: AnalyticsMode;
  MAILBOX_TOKEN_KEYS?: string | undefined;
  MAILBOX_TOKEN_KEY_ID?: string | undefined;
}

export function analyticsConfigProblems(c: AnalyticsEnv, appEnv: AppEnv): string[] {
  if (c.WEBSITE_ANALYTICS === 'simulated' && appEnv === 'production')
    return ['WEBSITE_ANALYTICS: simulated analytics are refused in production'];
  if (c.WEBSITE_ANALYTICS === 'live')
    return keyringProblems(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID).map(
      (p) => `${p} (WEBSITE_ANALYTICS=live seals each workspace's API key with these keys)`,
    );
  return [];
}

export interface AnalyticsSettings {
  mode: AnalyticsMode;
  keyring: Keyring | null;
}

/** Settings from validated configuration. Call only after analyticsConfigProblems() returned nothing. */
export function analyticsSettings(c: AnalyticsEnv): AnalyticsSettings {
  if (c.WEBSITE_ANALYTICS === 'live' && c.MAILBOX_TOKEN_KEYS && c.MAILBOX_TOKEN_KEY_ID)
    return { mode: 'live', keyring: createKeyring(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID) };
  return { mode: c.WEBSITE_ANALYTICS === 'simulated' ? 'simulated' : 'off', keyring: null };
}
