import type { BlocklistState } from './blocklist.ts';
import { BLOCKLIST_TEXT } from './blocklist.ts';
import {
  CHECK_LABELS,
  CHECK_STATUS_LABELS,
  type CheckResult,
  type CheckStatus,
  type HealthCheck,
} from './domain-health.ts';
import { HOLD_TEXT, type HoldReason } from './holds.ts';

/**
 * Mailbox readiness (2.07): what ColdOutbox knows about one mailbox, item by
 * item, from evidence it actually has: the connection and sync, the domain's
 * published records, blocklist results, holds and the delivery reports it
 * has seen. Missing evidence is shown as missing. There is no score, and "no
 * known problems" is never a promise that mail will be delivered.
 */

export const READINESS_ITEM_STATUSES = ['ok', 'attention', 'blocked', 'unknown'] as const;
export type ReadinessItemStatus = (typeof READINESS_ITEM_STATUSES)[number];

export const READINESS_OVERALL = ['blocked', 'needs_attention', 'incomplete', 'no_known_problems'] as const;
export type ReadinessOverall = (typeof READINESS_OVERALL)[number];

export const READINESS_OVERALL_TEXT: Record<ReadinessOverall, { label: string; explanation: string }> = {
  blocked: { label: 'Blocked', explanation: 'Something stops this mailbox from sending until a person resolves it.' },
  needs_attention: {
    label: 'Needs attention',
    explanation: 'ColdOutbox found problems that are likely to hurt delivery. Fix them before sending.',
  },
  incomplete: {
    label: 'Incomplete evidence',
    explanation: 'Some checks have no result yet. ColdOutbox does not assume they pass.',
  },
  no_known_problems: {
    label: 'No known problems',
    explanation: 'Every check ColdOutbox can make passed. This is not a reputation score or a delivery guarantee.',
  },
};

export const READINESS_DISCLAIMER =
  'Readiness lists evidence ColdOutbox has. It is not a reputation score, and no result guarantees that mail reaches the inbox. Providers decide placement on signals ColdOutbox cannot see.';

export interface ReadinessItem {
  key: 'connection' | 'sync' | 'send_permission' | 'domain' | 'blocklist' | 'holds' | 'failures';
  label: string;
  status: ReadinessItemStatus;
  text: string;
  action: string | null;
}

export interface ReadinessInput {
  mailbox: {
    status: 'connected' | 'reconnect_required' | 'disconnected';
    coverage: 'none' | 'partial' | 'complete';
    lastSuccessAt: Date | null;
    /** Whether the provider's consent included sending (see grantsSend). */
    canSend: boolean;
  };
  domain: { checkedAt: Date | null; statuses: Partial<Record<HealthCheck, CheckStatus>> } | null;
  blocklist: BlocklistState;
  holds: { reason: HoldReason; scope: 'mailbox' | 'domain' }[];
  failures30: { permanent: number; temporary: number; senderRestriction: number; unclear: number };
  now: Date;
}

export interface Readiness {
  overall: ReadinessOverall;
  items: ReadinessItem[];
}

const DAY = 86_400_000;

/** Whether granted OAuth scopes allow sending: Gmail's gmail.send or Microsoft Graph's Mail.Send. */
export const grantsSend = (scopes: readonly string[]): boolean =>
  scopes.some((s) => /(^|\/)(gmail\.send|mail\.send)$/i.test(s));

export function mailboxReadiness(input: ReadinessInput): Readiness {
  const items: ReadinessItem[] = [];
  const m = input.mailbox;

  items.push(
    m.status === 'connected'
      ? {
          key: 'connection',
          label: 'Connection',
          status: 'ok',
          text: 'Connected with a working authorization.',
          action: null,
        }
      : {
          key: 'connection',
          label: 'Connection',
          status: 'blocked',
          text:
            m.status === 'reconnect_required' ? 'The provider no longer accepts ColdOutbox’s access.' : 'Disconnected.',
          action:
            m.status === 'reconnect_required'
              ? 'An owner reconnects the mailbox under Mailboxes.'
              : 'Reconnect it under Mailboxes to use it again.',
        },
  );

  const stale = m.lastSuccessAt ? input.now.getTime() - m.lastSuccessAt.getTime() > DAY : true;
  items.push(
    m.status !== 'connected'
      ? {
          key: 'sync',
          label: 'Reply monitoring',
          status: 'unknown',
          text: 'Not synced while disconnected.',
          action: null,
        }
      : !m.lastSuccessAt
        ? {
            key: 'sync',
            label: 'Reply monitoring',
            status: 'unknown',
            text: 'The first sync has not finished, so replies and reports are not known yet.',
            action: 'Wait for the first sync.',
          }
        : m.coverage !== 'complete' || stale
          ? {
              key: 'sync',
              label: 'Reply monitoring',
              status: 'attention',
              text: stale
                ? 'The last successful sync is more than a day old, so recent replies and reports may be missing.'
                : 'Some folders or older mail are not checked yet.',
              action: 'Use Sync now under Mailboxes and check the sync problem shown there.',
            }
          : {
              key: 'sync',
              label: 'Reply monitoring',
              status: 'ok',
              text: 'Synced recently with complete coverage.',
              action: null,
            },
  );

  items.push(
    m.status !== 'connected'
      ? {
          key: 'send_permission',
          label: 'Send permission',
          status: 'unknown',
          text: 'Not known while disconnected.',
          action: null,
        }
      : m.canSend
        ? {
            key: 'send_permission',
            label: 'Send permission',
            status: 'ok',
            text: 'The provider granted send permission.',
            action: null,
          }
        : {
            key: 'send_permission',
            label: 'Send permission',
            status: 'unknown',
            text: 'ColdOutbox can read this mailbox but not send from it yet. An owner can allow sending under Mailboxes.',
            action: null,
          },
  );

  const statuses = input.domain?.statuses ?? {};
  const checks = Object.entries(statuses) as [HealthCheck, CheckStatus][];
  if (!input.domain?.checkedAt || checks.length === 0) {
    items.push({
      key: 'domain',
      label: 'Domain records',
      status: 'unknown',
      text: 'The domain’s SPF, DKIM, DMARC and MX records have not been checked yet.',
      action: 'Run Check now under Domain health.',
    });
  } else {
    const bad = checks.filter(([, s]) => s === 'missing' || s === 'incorrect');
    const warn = checks.filter(([, s]) => s === 'warning');
    const unknown = checks.filter(([, s]) => s === 'unknown');
    const list = (xs: [HealthCheck, CheckStatus][]) =>
      xs.map(([c, s]) => `${CHECK_LABELS[c].name} ${CHECK_STATUS_LABELS[s].toLowerCase()}`).join(', ');
    items.push(
      bad.length > 0
        ? {
            key: 'domain',
            label: 'Domain records',
            status: 'attention',
            text: `${list(bad)}.`,
            action: 'Fix the records shown under Domain health.',
          }
        : warn.length > 0 || unknown.length > 0
          ? {
              key: 'domain',
              label: 'Domain records',
              status: unknown.length > 0 && warn.length === 0 ? 'unknown' : 'attention',
              text: `${list([...warn, ...unknown])}.`,
              action: 'See the recommendation under Domain health.',
            }
          : {
              key: 'domain',
              label: 'Domain records',
              status: 'ok',
              text: 'SPF, DKIM, DMARC and MX are published. A published record is not proof a message passed.',
              action: null,
            },
    );
  }

  items.push({
    key: 'blocklist',
    label: 'Blocklists',
    status:
      input.blocklist === 'listed'
        ? 'blocked'
        : input.blocklist === 'not_listed'
          ? 'ok'
          : input.blocklist === 'stale' || input.blocklist === 'error'
            ? 'attention'
            : 'unknown',
    text: BLOCKLIST_TEXT[input.blocklist].explanation,
    action: input.blocklist === 'listed' ? 'Review the listing under Domain health.' : null,
  });

  items.push(
    input.holds.length > 0
      ? {
          key: 'holds',
          label: 'Holds',
          status: 'blocked',
          text:
            input.holds
              .map((h) => `${HOLD_TEXT[h.reason].label} (${h.scope === 'mailbox' ? 'this mailbox' : 'its domain'})`)
              .join(', ') + '.',
          action: 'Resolve the cause, then an owner releases the hold.',
        }
      : { key: 'holds', label: 'Holds', status: 'ok', text: 'No hold on this mailbox or its domain.', action: null },
  );

  const f = input.failures30;
  items.push(
    f.senderRestriction > 0
      ? {
          key: 'failures',
          label: 'Delivery reports, 30 days',
          status: 'blocked',
          text: `${String(f.senderRestriction)} sender restriction report${f.senderRestriction === 1 ? '' : 's'} received.`,
          action: 'Follow the provider’s instructions before sending again.',
        }
      : f.permanent >= 2
        ? {
            key: 'failures',
            label: 'Delivery reports, 30 days',
            status: 'attention',
            text: `${String(f.permanent)} addresses failed permanently. Lists with bad addresses hurt the sender.`,
            action: 'Review where those leads came from before using the same source again.',
          }
        : {
            key: 'failures',
            label: 'Delivery reports, 30 days',
            status: 'ok',
            text:
              f.permanent + f.temporary + f.unclear === 0
                ? 'No delivery reports seen in this mailbox.'
                : `${String(f.permanent)} permanent, ${String(f.temporary)} temporary and ${String(f.unclear)} unclear report${f.permanent + f.temporary + f.unclear === 1 ? '' : 's'}.`,
            action: null,
          },
  );

  const overall: ReadinessOverall = items.some((i) => i.status === 'blocked')
    ? 'blocked'
    : items.some((i) => i.status === 'attention')
      ? 'needs_attention'
      : items.some((i) => i.status === 'unknown')
        ? 'incomplete'
        : 'no_known_problems';
  return { overall, items };
}

/** Domain records older than this are shown as stale where sending is approved. */
export const DOMAIN_CHECK_STALE_DAYS = 7;

/** What `sendingDomainNotes` reads from a domain's stored health. Build it with this, so nothing is left out. */
export function sendingDomainInput(d: {
  domain: string;
  healthCheckedAt: Date | null;
  health: readonly CheckResult[] | null;
}) {
  return {
    domain: d.domain,
    checkedAt: d.healthCheckedAt,
    statuses: Object.fromEntries((d.health ?? []).map((h) => [h.check, h.status])) as Partial<
      Record<HealthCheck, CheckStatus>
    >,
    unusableDkimKey: d.health?.some((h) => h.unusableKey === true) ?? false,
  };
}

/**
 * What to say about each sending domain where a launch is confirmed. Missing, failed, unfinished and old checks
 * are named; a domain whose SPF and DKIM are both missing or wrong is also listed as unauthenticated, which
 * stops real sending (receivers require at least one of them). An unusable DKIM key with no working key
 * confirmed counts as wrong here, even while another selector could not be checked.
 */
export function sendingDomainNotes(
  domains: readonly {
    domain: string;
    checkedAt: Date | null;
    statuses: Partial<Record<HealthCheck, CheckStatus>>;
    unusableDkimKey?: boolean;
  }[],
  now: Date,
): { notes: string[]; unauthenticated: string[] } {
  const notes: string[] = [];
  const unauthenticated: string[] = [];
  const bad = (s: CheckStatus | undefined) => s === 'missing' || s === 'incorrect';
  for (const d of domains) {
    if (!d.checkedAt) {
      notes.push(`${d.domain}: SPF, DKIM and DMARC have not been checked yet. Check them under Deliverability.`);
      continue;
    }
    const problems = (['spf', 'dkim', 'dmarc'] as const).flatMap((c) => {
      const s = d.statuses[c];
      const name = c.toUpperCase();
      if (bad(s)) return [`${name} ${s === 'missing' ? 'is missing' : 'is set up incorrectly'}`];
      if (c === 'dkim' && d.unusableDkimKey)
        return [`${name} could not be confirmed, and a key that was read is unusable`];
      return s === 'unknown' || s === undefined ? [`${name} could not be confirmed`] : [];
    });
    const stale = now.getTime() - d.checkedAt.getTime() > DOMAIN_CHECK_STALE_DAYS * DAY;
    if (problems.length > 0) notes.push(`${d.domain}: ${problems.join(', ')}. See Deliverability.`);
    if (stale)
      notes.push(
        `${d.domain}: the records were last checked more than ${String(DOMAIN_CHECK_STALE_DAYS)} days ago. Check them again under Deliverability.`,
      );
    if (bad(d.statuses.spf) && (bad(d.statuses.dkim) || d.unusableDkimKey)) unauthenticated.push(d.domain);
  }
  return { notes, unauthenticated };
}
