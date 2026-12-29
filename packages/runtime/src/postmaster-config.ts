import { z } from 'zod';
import type { AppEnv } from './config.ts';
import { createKeyring, keyringProblems, type Keyring } from './sealed.ts';

/**
 * Google Postmaster Tools settings (S10, 2.06), shared by the API (consent)
 * and the worker (reading statistics). Off unless configured.
 *
 * POSTMASTER_TOOLS
 * - off (default): nothing is connected or read; the Deliverability page says
 *   Postmaster Tools is not set up. Everything else works without it.
 * - simulated: the same adapter against the local provider double
 *   (`pnpm postmaster:simulator`, a loopback URL only). Refused in production.
 * - live: Google's real endpoints with the operator's own OAuth web client
 *   (POSTMASTER_GOOGLE_CLIENT_ID and POSTMASTER_GOOGLE_CLIENT_SECRET), asking
 *   only for `postmaster.traffic.readonly` plus `openid email`. Authorizations
 *   are sealed with MAILBOX_TOKEN_KEYS. When the client or the keys are
 *   missing, the integration reports "not configured" and the rest of
 *   ColdOutbox starts normally; `ops doctor` names what is missing.
 *
 * Use a client of its own, not the mailbox client: revoking a Postmaster
 * authorization at Google ends every permission that client holds for that
 * Google account, so with a shared client ColdOutbox does not revoke.
 */

export const POSTMASTER_MODES = ['off', 'simulated', 'live'] as const;
export type PostmasterMode = (typeof POSTMASTER_MODES)[number];

export const DEFAULT_POSTMASTER_SIMULATOR_URL = 'http://127.0.0.1:4398';
export const SIMULATED_POSTMASTER_CLIENT = {
  clientId: 'simulated-postmaster-client.apps.googleusercontent.com',
  clientSecret: 'simulated-postmaster-secret',
};

export const postmasterEnvShape = {
  POSTMASTER_TOOLS: z.enum(POSTMASTER_MODES).default('off'),
  POSTMASTER_GOOGLE_CLIENT_ID: z.string().trim().optional(),
  POSTMASTER_GOOGLE_CLIENT_SECRET: z.string().trim().optional(),
  POSTMASTER_SIMULATOR_URL: z.string().trim().optional(),
};

interface PostmasterEnv {
  POSTMASTER_TOOLS: PostmasterMode;
  POSTMASTER_GOOGLE_CLIENT_ID?: string | undefined;
  POSTMASTER_GOOGLE_CLIENT_SECRET?: string | undefined;
  POSTMASTER_SIMULATOR_URL?: string | undefined;
  GOOGLE_MAILBOX_CLIENT_ID?: string | undefined;
  MAILBOX_TOKEN_KEYS?: string | undefined;
  MAILBOX_TOKEN_KEY_ID?: string | undefined;
}

function loopbackOrigin(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) &&
      (u.pathname === '/' || u.pathname === '')
    );
  } catch {
    return false;
  }
}

/** Problems that stop a process from starting. Missing live settings are not among them (see postmasterGaps). */
export function postmasterConfigProblems(c: PostmasterEnv, appEnv: AppEnv): string[] {
  if (c.POSTMASTER_TOOLS !== 'simulated') return [];
  const problems: string[] = [];
  if (appEnv === 'production') problems.push('POSTMASTER_TOOLS: simulated Postmaster Tools is refused in production');
  if (c.POSTMASTER_SIMULATOR_URL !== undefined && !loopbackOrigin(c.POSTMASTER_SIMULATOR_URL))
    problems.push('POSTMASTER_SIMULATOR_URL: must be a loopback http origin such as http://127.0.0.1:4398');
  return problems;
}

/**
 * What live mode still needs, for `ops doctor` and the "not configured" state.
 * Never echoes a value.
 */
export function postmasterGaps(c: PostmasterEnv): string[] {
  if (c.POSTMASTER_TOOLS === 'off') return [];
  const gaps = keyringProblems(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID).map(
    (p) => `${p} (Postmaster Tools seals each workspace's authorization with these keys)`,
  );
  if (c.POSTMASTER_TOOLS === 'live') {
    if (!c.POSTMASTER_GOOGLE_CLIENT_ID || !c.POSTMASTER_GOOGLE_CLIENT_SECRET)
      gaps.push(
        'POSTMASTER_GOOGLE_CLIENT_ID and POSTMASTER_GOOGLE_CLIENT_SECRET: both are needed for live Postmaster Tools',
      );
    else if (!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(c.POSTMASTER_GOOGLE_CLIENT_ID))
      gaps.push('POSTMASTER_GOOGLE_CLIENT_ID: does not look like a Google OAuth web client ID');
  }
  return gaps;
}

export interface PostmasterSettings {
  mode: PostmasterMode;
  /** False when live mode is missing its client or keys: the integration says "not configured". */
  configured: boolean;
  client: { clientId: string; clientSecret: string } | null;
  /** Base URL of the provider double in simulated mode, null for Google's endpoints. */
  simulatorUrl: string | null;
  keyring: Keyring | null;
  /** True when the Postmaster client is also the mailbox client; then Google is never asked to revoke. */
  sharesMailboxClient: boolean;
}

/** Settings from validated configuration. Never logged. */
export function postmasterSettings(c: PostmasterEnv): PostmasterSettings {
  const off: PostmasterSettings = {
    mode: c.POSTMASTER_TOOLS,
    configured: false,
    client: null,
    simulatorUrl: null,
    keyring: null,
    sharesMailboxClient: false,
  };
  if (c.POSTMASTER_TOOLS === 'off' || postmasterGaps(c).length > 0) return off;
  const keyring = createKeyring(c.MAILBOX_TOKEN_KEYS ?? '', c.MAILBOX_TOKEN_KEY_ID ?? '');
  if (c.POSTMASTER_TOOLS === 'simulated')
    return {
      mode: 'simulated',
      configured: true,
      client: SIMULATED_POSTMASTER_CLIENT,
      simulatorUrl: (c.POSTMASTER_SIMULATOR_URL ?? DEFAULT_POSTMASTER_SIMULATOR_URL).replace(/\/+$/, ''),
      keyring,
      sharesMailboxClient: false,
    };
  const clientId = c.POSTMASTER_GOOGLE_CLIENT_ID ?? '';
  return {
    mode: 'live',
    configured: true,
    client: { clientId, clientSecret: c.POSTMASTER_GOOGLE_CLIENT_SECRET ?? '' },
    simulatorUrl: null,
    keyring,
    sharesMailboxClient: c.GOOGLE_MAILBOX_CLIENT_ID === clientId,
  };
}
