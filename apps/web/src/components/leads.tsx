import type { LeadListItem } from '@coldoutbox/contracts';
import {
  COMPANY_MATCH_TEXT,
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
};

export type Tone = 'ok' | 'warn' | 'down' | 'muted' | 'info';

export function Badge({ tone, children, title }: { tone: Tone; children: string; title?: string }) {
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
export function CheckBadges({ lead }: { lead: Pick<LeadListItem, 'checks' | 'prior'> }) {
  const items: { tone: Tone; text: string; title: string }[] = [];
  if (lead.checks.suppressed)
    items.push({ tone: 'down', text: 'Do not contact', title: ATTENTION_HELP.do_not_contact ?? '' });
  if (lead.prior.state !== 'none' && lead.prior.state !== 'not_interested')
    items.push({ tone: 'warn', text: 'Contacted before', title: PRIOR_STATE_LABELS[lead.prior.state as PriorState] });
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
