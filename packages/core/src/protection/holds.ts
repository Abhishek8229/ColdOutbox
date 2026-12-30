import { can, type Permission, type Role } from '../roles.ts';

/**
 * Holds (S04): records that keep work from leaving until a person resolves
 * the reason. They are kept apart from leads and mailboxes, keyed by what they
 * protect, so deleting, archiving, re-importing or reconnecting never clears
 * one:
 *
 * - lead: a recipient, by the workspace's one-way address hash
 * - company: a company group key (registrable domain or company name)
 * - mailbox: a sending mailbox, by its address
 * - domain: a sending domain
 *
 * A hold is released only by a person with the right role, with a reason. A
 * timer never releases a provider restriction; only an out-of-office hold
 * stops applying on its own, after the return date it stated.
 */

export const HOLD_SCOPES = ['lead', 'company', 'mailbox', 'domain'] as const;
export type HoldScope = (typeof HOLD_SCOPES)[number];

export const HOLD_REASONS = [
  'delivery_delayed',
  'delivery_unclear',
  'out_of_office',
  'opt_out_review',
  'provider_restriction',
  'sender_authentication',
  'sender_policy',
  'blocklist_listing',
  'manual',
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export const HOLD_SOURCES = ['mail', 'blocklist', 'person'] as const;
export type HoldSource = (typeof HOLD_SOURCES)[number];

export const HOLD_TEXT: Record<HoldReason, { label: string; explanation: string; action: string }> = {
  delivery_delayed: {
    label: 'Delivery delayed',
    explanation: 'The provider reported that a message to this person is delayed. Reminders wait for its final result.',
    action: 'Release when the provider reports delivery, or after you confirm the person received it.',
  },
  delivery_unclear: {
    label: 'Unclear delivery report',
    explanation: 'A delivery report about this person could not be read with certainty.',
    action:
      'Read the report in the mailbox. Release if delivery succeeded; mark do not contact if the address is wrong.',
  },
  out_of_office: {
    label: 'Out of office',
    explanation:
      'An automatic reply said this person is away, or did not make clear who is away. Reminders wait until they are back.',
    action:
      'The hold ends by itself after the return date it stated, and approved follow-ups then continue. Without a date, read the reply, release it by hand, then choose Apply approvals on the campaign’s Sending page to put held messages back.',
  },
  opt_out_review: {
    label: 'Possible stop request',
    explanation:
      'A reply from this person may ask you to stop contacting them. Nothing goes out until a person decides.',
    action:
      'Read the reply. Confirm the opt-out to block the address for good, or release if it was not a stop request.',
  },
  provider_restriction: {
    label: 'Provider restriction',
    explanation: 'The mailbox provider refused to send from this mailbox (a sending limit, quota or block).',
    action:
      'Follow the provider’s instructions. Release only after the provider lifts the restriction. Never send through another mailbox instead.',
  },
  sender_authentication: {
    label: 'Authentication failed',
    explanation: 'A receiving server refused mail from this domain because SPF, DKIM or DMARC did not pass.',
    action: 'Fix the DNS records under Domain health, check again, then release.',
  },
  sender_policy: {
    label: 'Refused as spam or for reputation',
    explanation: 'A receiving server refused mail from this domain as spam or for its reputation.',
    action: 'Review recent messages and blocklist results. Release only after the cause is understood.',
  },
  blocklist_listing: {
    label: 'Blocklist listing',
    explanation: 'Blocklist monitoring reported this domain on a public blocklist.',
    action: 'Follow the blocklist’s delisting steps in HetrixTools, wait for a clean check, then release.',
  },
  manual: {
    label: 'Held by a person',
    explanation: 'A member of this workspace put this on hold.',
    action: 'Release when the reason in the note no longer applies.',
  },
};

export const HOLD_SCOPE_LABELS: Record<HoldScope, string> = {
  lead: 'Recipient',
  company: 'Company',
  mailbox: 'Sending mailbox',
  domain: 'Sending domain',
};

/** Which reasons fit which scope. */
export const HOLD_REASONS_BY_SCOPE: Record<HoldScope, readonly HoldReason[]> = {
  lead: ['delivery_delayed', 'delivery_unclear', 'out_of_office', 'opt_out_review', 'manual'],
  company: ['manual'],
  mailbox: ['provider_restriction', 'manual'],
  domain: ['sender_authentication', 'sender_policy', 'blocklist_listing', 'manual'],
};

/** Who may release a hold: sending holds need an owner, recipient and company holds an operator. */
export function releasePermission(scope: HoldScope): Permission {
  return scope === 'mailbox' || scope === 'domain' ? 'deliverability.manage' : 'holds.manage';
}

export function canRelease(role: Role, scope: HoldScope, reason: HoldReason): boolean {
  // A possible stop request is resolved by confirming or dismissing it, both by an operator.
  if (reason === 'opt_out_review') return can(role, 'holds.manage');
  return can(role, releasePermission(scope));
}

/** An out-of-office hold with a return date stops applying the day after that date. */
export function holdApplies(hold: { reason: HoldReason; untilOn: string | null }, today: string): boolean {
  if (hold.reason !== 'out_of_office' || !hold.untilOn) return true;
  return hold.untilOn >= today;
}

export const todayUtc = (now: Date = new Date()): string => now.toISOString().slice(0, 10);

/** Release notes and hold notes: one line, bounded, never empty when required. */
export function cleanNote(value: string | null | undefined): string | null {
  const v = (value ?? '').replace(/\s+/g, ' ').trim();
  return v === '' ? null : v.slice(0, 300);
}

/**
 * A company group key: the registrable company domain when known, else the
 * address domain for work addresses, else the company name. Keeps a public
 * mail service (gmail.com) from grouping strangers together.
 */
export function companyGroupKey(lead: {
  companyKey: string | null;
  companyMatch: string;
  emailDomain: string;
  isDisposable: boolean;
  company: string | null;
}): string | null {
  if (lead.companyKey) return lead.companyKey;
  if (lead.companyMatch !== 'personal' && !lead.isDisposable) return lead.emailDomain;
  const name = (lead.company ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return name ? `name:${name.slice(0, 120)}` : null;
}
