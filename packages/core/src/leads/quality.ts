import { isDisposableDomain, isSharedProvider, registrableDomain, DISPOSABLE_LIST_VERSION } from './domains.ts';
import { hostFromInput } from './host.ts';

/**
 * Lead quality checks that need no network: shared mailboxes (1.22),
 * disposable services (1.21) and email domains that differ from the company
 * domain (1.25). Each is a reason for attention, never proof of anything, and
 * none of them alone makes an address invalid.
 */

/**
 * Mailboxes shared by a team or a function. Worth a look before writing,
 * because the reader is not one named person. Matched on the whole local part
 * or its first segment (careers.in, jobs-india).
 */
export const SHARED_MAILBOX_NAMES: ReadonlySet<string> = new Set([
  'abuse',
  'accounts',
  'admin',
  'administrator',
  'billing',
  'business',
  'career',
  'careers',
  'contact',
  'contactus',
  'enquiries',
  'enquiry',
  'feedback',
  'finance',
  'general',
  'hello',
  'help',
  'helpdesk',
  'hiring',
  'hr',
  'humanresources',
  'info',
  'inquiries',
  'inquiry',
  'jobs',
  'legal',
  'mail',
  'marketing',
  'media',
  'noreply',
  'no-reply',
  'office',
  'partners',
  'people',
  'postmaster',
  'press',
  'privacy',
  'recruit',
  'recruiter',
  'recruiters',
  'recruiting',
  'recruitment',
  'reception',
  'sales',
  'security',
  'service',
  'support',
  'talent',
  'team',
  'webmaster',
  'work',
]);

export function isSharedMailbox(localPart: string): boolean {
  const lower = localPart.toLowerCase();
  if (SHARED_MAILBOX_NAMES.has(lower)) return true;
  const first = lower.split(/[._+-]/)[0] ?? '';
  return first !== lower && SHARED_MAILBOX_NAMES.has(first);
}

export type CompanyMatch = 'match' | 'mismatch' | 'personal' | 'unknown';

export const COMPANY_MATCH_TEXT: Record<CompanyMatch, string> = {
  match: 'The email domain matches the company domain.',
  mismatch: 'The email domain differs from the company domain. Both are kept for review.',
  personal: 'The address is at a public mail service, so it says nothing about the employer.',
  unknown: 'No company domain or website to compare with.',
};

export interface QualityInput {
  localPart: string;
  emailDomain: string;
  companyDomain: string | null;
  website: string | null;
}

export interface LeadQuality {
  shared: boolean;
  disposable: boolean;
  /** Set when disposable, naming the list that matched. */
  disposableList: string | null;
  companyMatch: CompanyMatch;
  /** Registrable domain of the company (from the domain, else the website), for grouping colleagues. */
  companyKey: string | null;
}

export function assessQuality(input: QualityInput): LeadQuality {
  const disposable = isDisposableDomain(input.emailDomain);
  const companyHost = hostFromInput(input.companyDomain) ?? hostFromInput(input.website);
  const companyKey = companyHost ? registrableDomain(companyHost) : null;
  let companyMatch: CompanyMatch;
  if (isSharedProvider(input.emailDomain)) companyMatch = 'personal';
  else if (!companyKey) companyMatch = 'unknown';
  else companyMatch = registrableDomain(input.emailDomain) === companyKey ? 'match' : 'mismatch';
  return {
    shared: isSharedMailbox(input.localPart),
    disposable,
    disposableList: disposable ? DISPOSABLE_LIST_VERSION : null,
    companyMatch,
    companyKey: companyKey && !isSharedProvider(companyKey) ? companyKey : null,
  };
}
