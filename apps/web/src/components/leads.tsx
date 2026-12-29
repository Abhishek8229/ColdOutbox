import type { ReactNode } from 'react';
import type { LeadListItem } from '@coldoutbox/contracts';
import {
  COMPANY_MATCH_TEXT,
  DOMAIN_STATE_TEXT,
  MAIL_ROUTE_LABELS,
  MAIL_ROUTE_TEXT,
  PRIORITY_LABELS,
  PRIOR_STATE_LABELS,
  SUPPLIER_CLASS_LABELS,
  type Priority,
  type PriorState,
  type SupplierClass,
} from '@coldoutbox/core';

/** Shared pieces of the lead tracker: counts, badges and plain labels. Colour always comes with text. */

const numberFormat = new Intl.NumberFormat('en');
export const n = (value: number): string => numberFormat.format(value);
export const plural = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;
/** The verb that agrees with a count: "1 lead has", "2 leads have". */
export const agree = (count: number, one: string, many: string) => (count === 1 ? one : many);

export const ATTENTION_LABELS: Record<string, string> = {
  do_not_contact: 'Do not contact',
  prior_contact: 'Contacted before import',
  shared: 'Shared mailboxes',
  disposable: 'Temporary inboxes',
  company_mismatch: 'Domain differs from company',
  personal_address: 'Public mail service',
  possible_duplicate: 'Possible duplicates',
  supplier_invalid: 'Supplier said invalid',
  supplier_unverified: 'No supplier result',
  no_name: 'No name',
  no_company: 'No company',
  domain_problem: 'Domain cannot receive mail',
  domain_unchecked: 'Domain not checked yet',
  on_hold: 'On hold',
};

export const ATTENTION_HELP: Record<string, string> = {
  do_not_contact: 'On the workspace do-not-contact list. No campaign can include them.',
  prior_contact: 'The source file records earlier outreach. Review before any campaign.',
  shared: 'Addresses such as careers@ or hr@ that a team reads.',
  disposable: 'Temporary-inbox services from the bundled list.',
  company_mismatch: 'The address domain differs from the company domain. Both are kept.',
  personal_address: 'Addresses at services like Gmail. They say nothing about the employer.',
  possible_duplicate: 'Same LinkedIn profile, or same name at the same company, with a different address.',
  supplier_invalid: 'A supplier reported the address as invalid.',
  supplier_unverified: 'No supplier reported any result for these addresses.',
  no_name: 'No first, last or full name.',
  no_company: 'No company name or domain.',
  domain_problem: 'The email domain does not exist, refuses mail (null MX) or has no mail route.',
  domain_unchecked: 'No domain result yet, or the last lookup did not finish.',
  on_hold:
    'An active hold on the person or their company: a delayed or unclear delivery, an out-of-office reply, a possible stop request or a hold by hand.',
};

export type Tone = 'ok' | 'warn' | 'down' | 'muted' | 'info';

export function Badge({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span className="badge" data-tone={tone} title={title}>
      {children}
    </span>
  );
}

export function supplierTone(cls: SupplierClass): Tone {
  return cls === 'valid' ? 'ok' : cls === 'invalid' ? 'down' : cls === 'risky' ? 'warn' : 'muted';
}

/** The supplier's claim, labelled as theirs. Never "verified" on its own. */
export function SupplierBadge({ supplier }: { supplier: LeadListItem['supplier'] }) {
  if (!supplier) return <span className="faint">None</span>;
  return (
    <Badge
      tone={supplierTone(supplier.class)}
      title={`${SUPPLIER_CLASS_LABELS[supplier.class]}. Reported by the supplier, not checked by ColdOutbox.`}
    >
      {supplier.label}
      {/* The class in words, not only as a colour. */}
      <span className="visually-hidden"> ({SUPPLIER_CLASS_LABELS[supplier.class]})</span>
      <span className="badge__sub"> · {supplier.checkedOn ?? 'Unknown date'}</span>
    </Badge>
  );
}

export function priorityLabel(p: number): string {
  return PRIORITY_LABELS[(p >= 0 && p <= 3 ? p : 0) as Priority];
}

export function PriorBadge({ prior }: { prior: LeadListItem['prior'] }) {
  if (prior.state === 'none') return null;
  const tone: Tone = prior.state === 'not_interested' || prior.state === 'bounced' ? 'down' : 'warn';
  return <Badge tone={tone}>{PRIOR_STATE_LABELS[prior.state as PriorState]}</Badge>;
}

/** The lead's checks as short badges, most serious first. */
export function CheckBadges({
  lead,
}: {
  lead: {
    checks: Omit<LeadListItem['checks'], 'domain' | 'onHold'> & {
      domain?: LeadListItem['checks']['domain'];
      onHold?: boolean;
    };
    prior: LeadListItem['prior'];
  };
}) {
  const items: { tone: Tone; text: string; title: string }[] = [];
  if (lead.checks.suppressed)
    items.push({ tone: 'down', text: 'Do not contact', title: ATTENTION_HELP.do_not_contact ?? '' });
  if (lead.checks.onHold) items.push({ tone: 'warn', text: 'On hold', title: ATTENTION_HELP.on_hold ?? '' });
  if (lead.prior.state !== 'none' && lead.prior.state !== 'not_interested')
    items.push({ tone: 'warn', text: 'Contacted before', title: PRIOR_STATE_LABELS[lead.prior.state as PriorState] });
  const d = lead.checks.domain ?? null;
  if (d && (d.state === 'not_found' || d.route === 'null_mx' || d.route === 'none'))
    items.push({
      tone: 'down',
      text: d.state === 'not_found' ? 'Domain not found' : MAIL_ROUTE_LABELS[d.route],
      title: d.state === 'not_found' ? DOMAIN_STATE_TEXT.not_found : MAIL_ROUTE_TEXT[d.route],
    });
  if (lead.checks.disposable)
    items.push({ tone: 'down', text: 'Temporary inbox', title: ATTENTION_HELP.disposable ?? '' });
  if (lead.checks.shared) items.push({ tone: 'warn', text: 'Shared mailbox', title: ATTENTION_HELP.shared ?? '' });
  if (lead.checks.companyMatch === 'mismatch')
    items.push({ tone: 'warn', text: 'Domain differs', title: COMPANY_MATCH_TEXT.mismatch });
  if (lead.checks.companyMatch === 'personal')
    items.push({ tone: 'info', text: 'Public mail', title: COMPANY_MATCH_TEXT.personal });
  if (items.length === 0) return <span className="faint">No flags</span>;
  return (
    <span className="badges">
      {items.map((i) => (
        <Badge key={i.text} tone={i.tone} title={i.title}>
          {i.text}
        </Badge>
      ))}
    </span>
  );
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
/** A calendar date (YYYY-MM-DD) without moving it across time zones. */
export const formatDay = (day: string): string => dateFormat.format(new Date(`${day}T00:00:00Z`));

/** Imported outreach history in its three steps. */
export function priorSteps(prior: LeadListItem['prior']): string {
  if (prior.state === 'none') return 'No earlier outreach recorded';
  const steps: string[] = [];
  const sent = prior.emailsSent;
  const step = (label: string, on: string | null, happened: boolean) => {
    if (on) steps.push(`${label} ${formatDay(on)}`);
    else if (happened) steps.push(`${label} (date unknown)`);
  };
  step('Initial', prior.initialOn, sent !== null && sent >= 1);
  step('Follow-up 1', prior.followUp1On, sent !== null && sent >= 2);
  step('Follow-up 2', prior.followUp2On, sent !== null && sent >= 3);
  return steps.length > 0 ? steps.join(' · ') : PRIOR_STATE_LABELS[prior.state as PriorState];
}

/** The domain result for a lead, in words, with its date. */
export function domainText(domain: LeadListItem['checks']['domain'] | null): string {
  if (!domain) return 'Not checked yet.';
  if (domain.state === 'reserved') return DOMAIN_STATE_TEXT.reserved;
  if (domain.state === 'not_found') return DOMAIN_STATE_TEXT.not_found;
  if (domain.state === 'unknown') return DOMAIN_STATE_TEXT.unknown;
  return `${DOMAIN_STATE_TEXT.exists} ${MAIL_ROUTE_TEXT[domain.route]}`;
}
