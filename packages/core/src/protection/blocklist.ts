/**
 * Blocklist monitoring results (2.05, HetrixTools Free). ColdOutbox reads the
 * results of monitors a workspace already set up in its own HetrixTools
 * account; it never creates monitors, pools one account across workspaces or
 * guesses a mailbox provider's private rating from a public list.
 *
 * Missing credentials, a domain without a monitor, stale data and an error
 * are each their own state, never shown as "not listed".
 */

export const BLOCKLIST_STATES = [
  'listed',
  'not_listed',
  'not_monitored',
  'stale',
  'unconfigured',
  'error',
  'not_checked',
] as const;
export type BlocklistState = (typeof BLOCKLIST_STATES)[number];

export const BLOCKLIST_ERRORS = ['auth_failed', 'rate_limited', 'unavailable', 'unexpected'] as const;
export type BlocklistError = (typeof BLOCKLIST_ERRORS)[number];

/** A HetrixTools check older than this is stale; the free plan checks once a day. */
export const BLOCKLIST_STALE_HOURS = 48;

export const BLOCKLIST_TEXT: Record<BlocklistState, { label: string; explanation: string }> = {
  listed: {
    label: 'Listed',
    explanation:
      'HetrixTools found this domain on at least one public blocklist. The domain is on hold until an owner reviews it.',
  },
  not_listed: {
    label: 'Not listed',
    explanation:
      'HetrixTools’s last check found no listing on the blocklists it covers. That says nothing about a mailbox provider’s own rating.',
  },
  not_monitored: {
    label: 'Not monitored',
    explanation:
      'The connected HetrixTools account has no blacklist monitor for this domain. Add one there; ColdOutbox only reads results.',
  },
  stale: {
    label: 'Out of date',
    explanation:
      'The last HetrixTools check is more than two days old. The free plan needs a login every 90 days to keep monitoring.',
  },
  unconfigured: {
    label: 'Not set up',
    explanation: 'No HetrixTools account is connected for this workspace, so no blocklist data exists.',
  },
  error: {
    label: 'Could not read',
    explanation: 'ColdOutbox could not read HetrixTools results. Earlier results, if any, are shown with their date.',
  },
  not_checked: {
    label: 'Not read yet',
    explanation: 'HetrixTools is connected but its results have not been read yet.',
  },
};

export const BLOCKLIST_ERROR_TEXT: Record<BlocklistError, string> = {
  auth_failed: 'HetrixTools refused the API key. Check that it is current and allowed to read blacklist monitors.',
  rate_limited: 'HetrixTools asked ColdOutbox to slow down. It tries again later.',
  unavailable: 'HetrixTools did not answer properly. ColdOutbox tries again later.',
  unexpected: 'HetrixTools answered in an unexpected way.',
};

export interface MonitorResult {
  target: string;
  /** Blocklist names listing the target, bounded. */
  listed: string[];
  /** When HetrixTools last checked the target. */
  lastCheckAt: Date | null;
  active: boolean;
}

export function blocklistState(monitor: MonitorResult | null, now: Date): BlocklistState {
  if (!monitor || !monitor.active) return 'not_monitored';
  if (!monitor.lastCheckAt) return 'not_checked';
  if (now.getTime() - monitor.lastCheckAt.getTime() > BLOCKLIST_STALE_HOURS * 3_600_000) {
    return monitor.listed.length > 0 ? 'listed' : 'stale';
  }
  return monitor.listed.length > 0 ? 'listed' : 'not_listed';
}

// eslint-disable-next-line no-control-regex -- removing control characters is the purpose
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;

/** Blocklist names are third-party text: printable, short, at most 20. */
export function cleanListNames(names: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of names) {
    const v = raw.replace(CONTROL, '').trim().slice(0, 80);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= 20) break;
  }
  return out;
}
