import { z } from 'zod';
import type { AppEnv } from './config.ts';
import { createKeyring, keyringProblems, type Keyring } from './sealed.ts';

/**
 * Blocklist monitoring settings (S04, 2.05), shared by the API and the worker.
 * Off unless configured.
 *
 * - off: no blocklist data. Domain health and everything else keep working,
 *   and the screens say monitoring is not set up.
 * - simulated: fixed answers from packages/providers/src/blocklist.ts for
 *   development and tests. No network call and no key. Refused in production.
 * - live: each workspace's owner enters the API key of the workspace's own
 *   HetrixTools account. One account is never shared between workspaces. The
 *   key is sealed with the same external keys as mailbox authorizations
 *   (MAILBOX_TOKEN_KEYS and MAILBOX_TOKEN_KEY_ID), which must be set.
 */

export const BLOCKLIST_MODES = ['off', 'simulated', 'live'] as const;
export type BlocklistMode = (typeof BLOCKLIST_MODES)[number];

export const blocklistEnvShape = {
  BLOCKLIST_MONITOR: z.enum(BLOCKLIST_MODES).default('off'),
};

interface BlocklistEnv {
  BLOCKLIST_MONITOR: BlocklistMode;
  MAILBOX_TOKEN_KEYS?: string | undefined;
  MAILBOX_TOKEN_KEY_ID?: string | undefined;
}

export function blocklistConfigProblems(c: BlocklistEnv, appEnv: AppEnv): string[] {
  if (c.BLOCKLIST_MONITOR === 'simulated' && appEnv === 'production')
    return ['BLOCKLIST_MONITOR: simulated blocklist results are refused in production'];
  if (c.BLOCKLIST_MONITOR === 'live') {
    return keyringProblems(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID).map(
      (p) => `${p} (BLOCKLIST_MONITOR=live seals each workspace's API key with these keys)`,
    );
  }
  return [];
}

export interface BlocklistSettings {
  mode: BlocklistMode;
  keyring: Keyring | null;
}

/** Settings from validated configuration. Call only after blocklistConfigProblems() returned nothing. */
export function blocklistSettings(c: BlocklistEnv): BlocklistSettings {
  if (c.BLOCKLIST_MONITOR === 'live' && c.MAILBOX_TOKEN_KEYS && c.MAILBOX_TOKEN_KEY_ID) {
    return { mode: 'live', keyring: createKeyring(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID) };
  }
  return { mode: c.BLOCKLIST_MONITOR === 'simulated' ? 'simulated' : 'off', keyring: null };
}
