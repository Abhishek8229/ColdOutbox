import { z } from 'zod';
import type { AppEnv } from './config.ts';
import { positiveInt } from './config.ts';
import { createKeyring, keyringProblems, type Keyring } from './sealed.ts';

/**
 * Mailbox connection settings shared by the API (consent and callbacks) and
 * the worker (sync). Off unless configured.
 *
 * - off: no mailbox can be connected. Everything else keeps working.
 * - live: real Google and Microsoft endpoints, with the operator's own
 *   registered clients. Each provider is available only when both its client
 *   ID and secret are set.
 * - simulated: the local provider double (tests/support/mail-simulator.ts) at
 *   MAILBOX_SIMULATOR_URL, for development and automated tests only. The same
 *   adapter code runs; only the endpoints differ. Refused in production.
 */

export const MAILBOX_MODES = ['off', 'live', 'simulated'] as const;
export type MailboxMode = (typeof MAILBOX_MODES)[number];

export const mailboxEnvShape = {
  MAILBOX_PROVIDERS: z.enum(MAILBOX_MODES).default('off'),
  GOOGLE_MAILBOX_CLIENT_ID: z.string().trim().optional(),
  GOOGLE_MAILBOX_CLIENT_SECRET: z.string().trim().optional(),
  MICROSOFT_MAILBOX_CLIENT_ID: z.string().trim().optional(),
  MICROSOFT_MAILBOX_CLIENT_SECRET: z.string().trim().optional(),
  /** organizations (any work or school tenant) or one tenant ID or domain. */
  MICROSOFT_MAILBOX_TENANT: z.string().trim().default('organizations'),
  MAILBOX_SIMULATOR_URL: z.string().trim().optional(),
  MAILBOX_TOKEN_KEYS: z.string().trim().optional(),
  MAILBOX_TOKEN_KEY_ID: z.string().trim().optional(),
  /** Minutes between incremental syncs of one mailbox. */
  MAILBOX_SYNC_MINUTES: positiveInt(5, 1_440),
  /** How far back the first sync of a mailbox looks for conversations with leads. */
  MAILBOX_LOOKBACK_DAYS: positiveInt(90, 365),
  MAILBOX_MAX_PER_WORKSPACE: positiveInt(25, 200),
  /** Most messages one baseline examines (headers only) before it stops and reports partial coverage. */
  MAILBOX_BASELINE_MAX_MESSAGES: positiveInt(5_000, 50_000),
  /**
   * S06 outbound sending, the platform switch above every workspace stop.
   * off (default): nothing is ever submitted; campaigns can be prepared and
   * simulated but not launched. simulated: only through the local provider
   * double, with MAILBOX_PROVIDERS=simulated, never in production. live: real
   * providers, with MAILBOX_PROVIDERS=live; set only after the provider and
   * recipient checks in ARCHITECTURE.md are cleared.
   */
  OUTBOUND_SENDING: z.enum(['off', 'simulated', 'live']).default('off'),
};

type MailboxEnv = z.output<z.ZodObject<typeof mailboxEnvShape>>;

const TENANT =
  /^(organizations|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9-]+(\.[a-z0-9-]+)+)$/i;
export const SIMULATED_GOOGLE_CLIENT = { clientId: 'simulated-google-client', clientSecret: 'simulated-google-secret' };
export const SIMULATED_MICROSOFT_CLIENT = {
  clientId: '00000000-0000-4000-8000-00000000c01d',
  clientSecret: 'simulated-microsoft-secret',
};

function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      (url.pathname === '/' || url.pathname === '')
    );
  } catch {
    return false;
  }
}

export function mailboxConfigProblems(c: MailboxEnv, appEnv: AppEnv): string[] {
  const problems: string[] = [];
  if (c.OUTBOUND_SENDING === 'simulated' && c.MAILBOX_PROVIDERS !== 'simulated')
    problems.push('OUTBOUND_SENDING=simulated needs MAILBOX_PROVIDERS=simulated');
  if (c.OUTBOUND_SENDING === 'simulated' && appEnv === 'production')
    problems.push('OUTBOUND_SENDING: simulated sending is refused in production');
  if (c.OUTBOUND_SENDING === 'live' && c.MAILBOX_PROVIDERS !== 'live')
    problems.push('OUTBOUND_SENDING=live needs MAILBOX_PROVIDERS=live');
  if (c.MAILBOX_PROVIDERS === 'off') return problems;
  problems.push(...keyringProblems(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID));
  if (!TENANT.test(c.MICROSOFT_MAILBOX_TENANT))
    problems.push('MICROSOFT_MAILBOX_TENANT: use organizations, a tenant ID or a tenant domain');
  if (c.MAILBOX_PROVIDERS === 'simulated') {
    if (appEnv === 'production') problems.push('MAILBOX_PROVIDERS: simulated providers are refused in production');
    if (!c.MAILBOX_SIMULATOR_URL || !isLoopbackHttpUrl(c.MAILBOX_SIMULATOR_URL))
      problems.push('MAILBOX_SIMULATOR_URL: simulated providers need a loopback address such as http://127.0.0.1:4399');
  } else {
    if (c.MAILBOX_SIMULATOR_URL) problems.push('MAILBOX_SIMULATOR_URL: only used with MAILBOX_PROVIDERS=simulated');
    const google = Boolean(c.GOOGLE_MAILBOX_CLIENT_ID) !== Boolean(c.GOOGLE_MAILBOX_CLIENT_SECRET);
    const microsoft = Boolean(c.MICROSOFT_MAILBOX_CLIENT_ID) !== Boolean(c.MICROSOFT_MAILBOX_CLIENT_SECRET);
    if (google) problems.push('GOOGLE_MAILBOX_CLIENT_ID and GOOGLE_MAILBOX_CLIENT_SECRET must be set together');
    if (microsoft)
      problems.push('MICROSOFT_MAILBOX_CLIENT_ID and MICROSOFT_MAILBOX_CLIENT_SECRET must be set together');
    if (!c.GOOGLE_MAILBOX_CLIENT_ID && !c.MICROSOFT_MAILBOX_CLIENT_ID)
      problems.push('MAILBOX_PROVIDERS=live needs the client ID and secret of at least one provider');
  }
  return problems;
}

export interface ProviderClient {
  clientId: string;
  clientSecret: string;
}

export interface MailboxSettings {
  mode: MailboxMode;
  google: ProviderClient | null;
  microsoft: (ProviderClient & { tenant: string }) | null;
  /** Base URL of the provider double, in simulated mode only. */
  simulatorUrl: string | null;
  keyring: Keyring | null;
  syncMinutes: number;
  lookbackDays: number;
  maxPerWorkspace: number;
  baselineMaxMessages: number;
  /** S06: off unless explicitly set; matches the mailbox mode when on. */
  outbound: 'off' | 'simulated' | 'live';
}

/**
 * Whether this server reports genuine records only: in production, and whenever mailboxes are real. Elsewhere it
 * may be a test double, and records the simulators made are shown (marked simulated).
 */
export function genuineRecordsOnly(appEnv: AppEnv, providers: MailboxMode): boolean {
  return appEnv === 'production' || providers === 'live';
}

/** Settings from validated configuration. Call only after mailboxConfigProblems() returned nothing. */
export function mailboxSettings(c: MailboxEnv): MailboxSettings {
  const base = {
    syncMinutes: c.MAILBOX_SYNC_MINUTES,
    lookbackDays: c.MAILBOX_LOOKBACK_DAYS,
    maxPerWorkspace: c.MAILBOX_MAX_PER_WORKSPACE,
    baselineMaxMessages: c.MAILBOX_BASELINE_MAX_MESSAGES,
    outbound: c.OUTBOUND_SENDING,
  };
  if (c.MAILBOX_PROVIDERS === 'off' || !c.MAILBOX_TOKEN_KEYS || !c.MAILBOX_TOKEN_KEY_ID) {
    return { mode: 'off', google: null, microsoft: null, simulatorUrl: null, keyring: null, ...base, outbound: 'off' };
  }
  const keyring = createKeyring(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID);
  if (c.MAILBOX_PROVIDERS === 'simulated') {
    return {
      mode: 'simulated',
      google: {
        clientId: c.GOOGLE_MAILBOX_CLIENT_ID ?? SIMULATED_GOOGLE_CLIENT.clientId,
        clientSecret: c.GOOGLE_MAILBOX_CLIENT_SECRET ?? SIMULATED_GOOGLE_CLIENT.clientSecret,
      },
      microsoft: {
        clientId: c.MICROSOFT_MAILBOX_CLIENT_ID ?? SIMULATED_MICROSOFT_CLIENT.clientId,
        clientSecret: c.MICROSOFT_MAILBOX_CLIENT_SECRET ?? SIMULATED_MICROSOFT_CLIENT.clientSecret,
        tenant: c.MICROSOFT_MAILBOX_TENANT,
      },
      simulatorUrl: (c.MAILBOX_SIMULATOR_URL ?? '').replace(/\/$/, ''),
      keyring,
      ...base,
    };
  }
  return {
    mode: 'live',
    google:
      c.GOOGLE_MAILBOX_CLIENT_ID && c.GOOGLE_MAILBOX_CLIENT_SECRET
        ? { clientId: c.GOOGLE_MAILBOX_CLIENT_ID, clientSecret: c.GOOGLE_MAILBOX_CLIENT_SECRET }
        : null,
    microsoft:
      c.MICROSOFT_MAILBOX_CLIENT_ID && c.MICROSOFT_MAILBOX_CLIENT_SECRET
        ? {
            clientId: c.MICROSOFT_MAILBOX_CLIENT_ID,
            clientSecret: c.MICROSOFT_MAILBOX_CLIENT_SECRET,
            tenant: c.MICROSOFT_MAILBOX_TENANT,
          }
        : null,
    simulatorUrl: null,
    keyring,
    ...base,
  };
}
