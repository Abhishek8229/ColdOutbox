import type { SequenceStep } from '../leads/followups.ts';
import type { CampaignSettings, Variant } from './settings.ts';
import { stepTemplateFor } from './steps.ts';

/**
 * Manual email templates (1.15, 1.50): plain text with personalization from
 * lead fields. Placeholders look like {{first_name}} or, with a fallback for
 * an empty value, {{first_name|there}}. Rendering is deterministic, adds
 * nothing (no pixels, no rewritten links, no hidden markers) and never calls
 * a model.
 */

export const LEAD_PLACEHOLDERS = [
  'first_name',
  'last_name',
  'full_name',
  'title',
  'company',
  'company_domain',
  'website',
  'city',
  'region',
  'country',
  'location',
  'industry',
  'category',
  'company_size',
] as const;
export const SENDER_PLACEHOLDERS = ['sender_name', 'sender_first_name', 'sender_email'] as const;
export type LeadPlaceholder = (typeof LEAD_PLACEHOLDERS)[number];
export type SenderPlaceholder = (typeof SENDER_PLACEHOLDERS)[number];

export const PLACEHOLDER_LABELS: Record<LeadPlaceholder | SenderPlaceholder, string> = {
  first_name: 'First name',
  last_name: 'Last name',
  full_name: 'Full name',
  title: 'Job title',
  company: 'Company',
  company_domain: 'Company domain',
  website: 'Website',
  city: 'City',
  region: 'Region',
  country: 'Country',
  location: 'Location',
  industry: 'Industry',
  category: 'Category',
  company_size: 'Company size',
  sender_name: 'Sender name',
  sender_first_name: 'Sender first name',
  sender_email: 'Sender address',
};

/** The facts a draft may use about one person. Custom fields come from the import. */
export interface RecipientFacts {
  email: string;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  title: string | null;
  company: string | null;
  companyDomain: string | null;
  website: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  location: string | null;
  industry: string | null;
  category: string | null;
  /** Optional so callers that build facts by hand keep working; missing means unknown. */
  companySize?: string | null;
  /** Only for an explicitly selected Personal LinkedIn field; never a placeholder. */
  linkedinUrl?: string | null;
  custom: Record<string, string>;
}

export interface SenderFacts {
  email: string;
  name: string | null;
  /**
   * The sending mailbox's own website link ({{portfolio_link}}), only when the campaign uses
   * mailbox-specific website links and this mailbox has one set up. Never another mailbox's.
   */
  websiteLink?: string | null;
  /**
   * No mailbox is connected yet: sender fields show a visible stand-in, so a draft can be reviewed. A real
   * mailbox renders a different message, which needs its own approval.
   */
  planning?: boolean;
}

/** The sender of a campaign being prepared before any mailbox is connected. It can never send. */
export const PLANNING_SENDER: SenderFacts = { email: '', name: null, planning: true };

const PLANNING_STAND_INS: Record<string, string> = {
  sender_email: '[your email address]',
  sender_name: '[Your name]',
  sender_first_name: '[Your first name]',
};

/** Mailbox-specific website link: filled by the mailbox that actually sends, like the sender fields. */
export const WEBSITE_LINK_FIELD = 'portfolio_link';

const TOKEN = /\{\{\s*([^{}|]*?)\s*(?:\|\s*([^{}]*?)\s*)?\}\}/g;
// Extra Information (custom fields) by label: any characters except braces, pipes and line breaks.
const CUSTOM = /^custom\.([^{}|\r\n]{1,60})$/;

/** Merge tags from other tools that would go out unrendered: [First Name], {FirstName}, %FIRSTNAME%, *|FNAME|*. */
const FOREIGN_TAGS: RegExp[] = [
  /\*\|[A-Z0-9_]+\|\*/,
  /%[A-Z][A-Z0-9_]{2,}%/,
  /\[(?:first|last|full)[ _]?name\]|\[company(?:[ _]name)?\]|\[name\]|\[title\]|\[job[ _]title\]/i,
  /(?<!\{)\{(?:first|last|full)?_?name\}(?!\})|(?<!\{)\{company\}(?!\})|(?<!\{)\{firstName\}(?!\})/i,
];

export interface TemplateIssue {
  code: 'unknown_placeholder' | 'broken_placeholder' | 'foreign_placeholder' | 'fill_in';
  field: 'subject' | 'body' | 'signature';
  text: string;
}

/** A writing note in a structure, such as [[Name one relevant project]]. It must be replaced before approval. */
export const FILL_IN = /\[\[[^[\]\n]{1,300}\]\]/;

function isKnown(name: string): boolean {
  return (
    (LEAD_PLACEHOLDERS as readonly string[]).includes(name) ||
    (SENDER_PLACEHOLDERS as readonly string[]).includes(name) ||
    name === WEBSITE_LINK_FIELD ||
    CUSTOM.test(name)
  );
}

/** Placeholders a template cannot render, whoever the recipient. These must be fixed before any approval. */
export function templateIssues(parts: { subject: string; body: string; signature: string }): TemplateIssue[] {
  const out: TemplateIssue[] = [];
  for (const field of ['subject', 'body', 'signature'] as const) {
    const value = parts[field];
    for (const m of value.matchAll(TOKEN)) {
      const name = (m[1] ?? '').trim();
      if (!isKnown(name)) out.push({ code: 'unknown_placeholder', field, text: m[0].slice(0, 80) });
    }
    const stripped = value.replace(TOKEN, '');
    const broken = Math.max(stripped.indexOf('{{'), stripped.indexOf('}}'));
    if (broken >= 0) {
      // The text around the stray braces, so a person can find it.
      const at = stripped.includes('{{') ? stripped.indexOf('{{') : broken;
      out.push({ code: 'broken_placeholder', field, text: stripped.slice(Math.max(0, at - 10), at + 20).trim() });
    }
    for (const re of FOREIGN_TAGS) {
      const m = re.exec(stripped);
      if (m) out.push({ code: 'foreign_placeholder', field, text: m[0].slice(0, 80) });
    }
    const note = FILL_IN.exec(stripped);
    if (note) out.push({ code: 'fill_in', field, text: note[0].slice(0, 80) });
  }
  return out;
}

export const TEMPLATE_ISSUE_TEXT: Record<TemplateIssue['code'], string> = {
  unknown_placeholder: 'This placeholder is not a field ColdOutbox knows. It would go out as written.',
  broken_placeholder: 'A placeholder is not closed or opened correctly.',
  foreign_placeholder:
    'This looks like a merge tag from another tool. ColdOutbox would send it as written. Use {{first_name}} style placeholders.',
  fill_in: 'This is a writing note from the structure. Replace it with your own words before approval.',
};

function leadValue(name: string, r: RecipientFacts): string | null {
  const v = (x: string | null) => (x && x.trim() ? x.trim() : null);
  switch (name) {
    case 'first_name':
      return v(r.firstName) ?? v(r.fullName)?.split(/\s+/)[0] ?? null;
    case 'last_name':
      return v(r.lastName);
    case 'full_name':
      return v(r.fullName) ?? (v([r.firstName ?? '', r.lastName ?? ''].join(' ')) || null);
    case 'title':
      return v(r.title);
    case 'company':
      return v(r.company);
    case 'company_domain':
      return v(r.companyDomain);
    case 'website':
      return v(r.website);
    case 'city':
      return v(r.city);
    case 'region':
      return v(r.region);
    case 'country':
      return v(r.country);
    case 'location':
      return v(r.location) ?? v([r.city, r.region, r.country].filter(Boolean).join(', '));
    case 'industry':
      return v(r.industry);
    case 'category':
      return v(r.category);
    case 'company_size':
      return v(r.companySize ?? null);
    default: {
      const custom = CUSTOM.exec(name);
      if (custom?.[1]) {
        const key = custom[1].trim().toLowerCase();
        const hit = Object.entries(r.custom).find(([k]) => k.trim().toLowerCase() === key);
        return hit ? v(hit[1]) : null;
      }
      return null;
    }
  }
}

function senderValue(name: string, s: SenderFacts): string | null {
  if (s.planning) return null;
  const display = s.name?.trim() || null;
  if (name === 'sender_email') return s.email;
  if (name === 'sender_name') return display;
  if (name === 'sender_first_name') return display?.split(/\s+/)[0] ?? null;
  return null;
}

/** Fill one piece of text. Missing values without a fallback are reported by field name. */
export function fill(value: string, r: RecipientFacts, s: SenderFacts | null): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const text = value.replace(TOKEN, (whole, rawName: string, fallback: string | undefined) => {
    const name = rawName.trim();
    if (!isKnown(name)) return whole;
    // The website link has no fallback: without the sender's own link the draft is incomplete, never sent
    // with another mailbox's link or with the placeholder. Without a sender it stays for the sender to fill.
    if (name === WEBSITE_LINK_FIELD) {
      if (!s) return whole;
      if (s.websiteLink) return s.websiteLink;
      missing.add(WEBSITE_LINK_FIELD);
      return whole;
    }
    const isSender = (SENDER_PLACEHOLDERS as readonly string[]).includes(name);
    const got = isSender ? (s ? senderValue(name, s) : null) : leadValue(name, r);
    if (got) return got.replace(/[\r\n]+/g, ' ');
    if (fallback !== undefined && fallback.trim() !== '') return fallback.trim();
    if (isSender && s?.planning) return PLANNING_STAND_INS[name] ?? whole;
    if (isSender && !s) missing.add('sender');
    else missing.add(name);
    return whole;
  });
  return { text, missing: [...missing] };
}

export interface RenderedDraft {
  step: SequenceStep;
  subject: string;
  body: string;
  /** Lead or sender fields the draft needs but this person does not have. */
  missing: string[];
  /** Direct links in the message, exactly as they will appear. */
  links: string[];
}

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>()"']+[^\s<>()"'.,;:!?]/gi;
export const linksIn = (value: string): string[] => [...new Set(value.match(LINK) ?? [])].slice(0, 50);
/** Every link as written, repeats included (for counting a link that must appear once). */
export const everyLink = (value: string): string[] => (value.match(LINK) ?? []).slice(0, 200);

const tidy = (value: string): string =>
  value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();

/**
 * The exact message one person would receive for one step: subject, plain
 * text body and signature. A follow-up without its own subject replies under
 * the initial subject ("Re: …"), as it will in the same thread.
 */
export function renderDraft(
  settings: CampaignSettings,
  step: SequenceStep,
  recipient: RecipientFacts,
  sender: SenderFacts | null,
  override: { subject: string; body: string } | null = null,
  variant: Variant = 'a',
  personal: { threadSubject: string } | null = null,
): RenderedDraft {
  if (settings.writing)
    return renderPersonal(settings, step, recipient, sender, override, personal?.threadSubject ?? '');
  const t = stepTemplateFor(settings, step, variant);
  const initialSubject = stepTemplateFor(settings, 'initial', variant).subject;
  const missing = new Set<string>();
  let subject: string;
  let body: string;
  if (override) {
    const sub = fill(override.subject, recipient, sender);
    const bod = fill(override.body, recipient, sender);
    sub.missing.forEach((m) => missing.add(m));
    bod.missing.forEach((m) => missing.add(m));
    subject = sub.text;
    body = bod.text;
  } else {
    const ownSubject = t.subject.trim() ? t.subject : null;
    const sub = fill(ownSubject ?? initialSubject, recipient, sender);
    sub.missing.forEach((m) => missing.add(m));
    subject = step !== 'initial' && !ownSubject ? (sub.text.trim() ? `Re: ${sub.text.trim()}` : '') : sub.text;
    const bod = fill(t.body, recipient, sender);
    bod.missing.forEach((m) => missing.add(m));
    const sig = fill(settings.sequence.signature, recipient, sender);
    sig.missing.forEach((m) => missing.add(m));
    body = sig.text.trim() ? `${tidy(bod.text)}\n\n${tidy(sig.text)}` : bod.text;
  }
  subject = subject.replace(/\s+/g, ' ').trim();
  body = tidy(body);
  if (!sender) missing.add('sender');
  if (!subject) missing.add('subject');
  if (!body) missing.add('body');
  return { step, subject, body, missing: [...missing], links: linksIn(`${subject}\n${body}`) };
}

/**
 * A campaign with a writing method (Built-in AI, Manual or External AI) sends
 * each person's own draft only. Without one the step is missing: it never
 * falls back to a shared template. The campaign's signature is added once
 * (not again when the draft already ends with it), and a follow-up without its
 * own subject replies under this person's initial subject.
 */
function renderPersonal(
  settings: CampaignSettings,
  step: SequenceStep,
  recipient: RecipientFacts,
  sender: SenderFacts | null,
  override: { subject: string; body: string } | null,
  threadSubject: string,
): RenderedDraft {
  const missing = new Set<string>();
  if (!sender) missing.add('sender');
  if (!override) {
    missing.add('draft');
    return { step, subject: '', body: '', missing: [...missing], links: [] };
  }
  const sub = fill(override.subject, recipient, sender);
  const bod = fill(override.body, recipient, sender);
  const sig = fill(settings.sequence.signature, recipient, sender);
  for (const m of [...sub.missing, ...bod.missing]) missing.add(m);
  let subject = sub.text.replace(/\s+/g, ' ').trim();
  if (!subject && step !== 'initial' && threadSubject.trim())
    subject = `Re: ${threadSubject.trim().replace(/^re:\s*/i, '')}`;
  const own = tidy(bod.text);
  const signature = tidy(sig.text);
  let body = own;
  if (signature && !own.endsWith(signature)) {
    sig.missing.forEach((m) => missing.add(m));
    body = own ? `${own}\n\n${signature}` : '';
  }
  body = tidy(body);
  if (!subject) missing.add('subject');
  if (!own) missing.add('body');
  return { step, subject, body, missing: [...missing], links: linksIn(`${subject}\n${body}`) };
}

/**
 * The string an approval is bound to: step, delay, sender, recipient, subject
 * and body. Callers hash it (SHA-256) so a reviewed version can be recognised
 * exactly; any change to one of these returns the draft for review.
 */
export function draftFingerprintSource(input: {
  step: SequenceStep;
  delayDays: number;
  senderEmail: string;
  recipientEmail: string;
  subject: string;
  body: string;
  /** Website attribution the message gets (attributionFingerprintPart), or null. Absent: the S05 fingerprint. */
  attribution?: string | null;
  /**
   * Set only while the recipient's details differ from what an external draft was written from
   * (recipient-basis.ts): a digest of the current details, so earlier approvals and reviews stop counting.
   */
  recipientChange?: string | null;
}): string {
  return JSON.stringify([
    'draft-v1',
    input.step,
    input.delayDays,
    input.senderEmail.toLowerCase(),
    input.recipientEmail.toLowerCase(),
    input.subject,
    input.body,
    ...(input.attribution ? [input.attribution] : []),
    ...(input.recipientChange ? [['recipient', input.recipientChange]] : []),
  ]);
}

export const MISSING_LABEL = (field: string): string =>
  field === 'sender'
    ? 'Sending mailbox'
    : field === 'subject'
      ? 'Subject'
      : field === 'body'
        ? 'Message text'
        : field === 'draft'
          ? 'Personalised draft'
          : field === WEBSITE_LINK_FIELD
            ? 'Website link of the sending mailbox'
            : field === 'website_link_repeated'
              ? 'Website link used only once'
              : field === 'website_link_missing'
                ? 'Website link in the first email'
                : field === 'website_link_foreign'
                  ? 'Only this mailbox’s own website link'
                  : field.startsWith('custom.')
                    ? `Custom field "${field.slice(7)}"`
                    : ((PLACEHOLDER_LABELS as Record<string, string | undefined>)[field] ?? field);
