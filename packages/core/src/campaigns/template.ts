import type { SequenceStep } from '../leads/followups.ts';
import { type CampaignSettings, type Variant, stepTemplateFor } from './settings.ts';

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
  custom: Record<string, string>;
}

export interface SenderFacts {
  email: string;
  name: string | null;
}

const TOKEN = /\{\{\s*([^{}|]*?)\s*(?:\|\s*([^{}]*?)\s*)?\}\}/g;
const CUSTOM = /^custom\.([A-Za-z0-9 _-]{1,60})$/;

/** Merge tags from other tools that would go out unrendered: [First Name], {FirstName}, %FIRSTNAME%, *|FNAME|*. */
const FOREIGN_TAGS: RegExp[] = [
  /\*\|[A-Z0-9_]+\|\*/,
  /%[A-Z][A-Z0-9_]{2,}%/,
  /\[(?:first|last|full)[ _]?name\]|\[company(?:[ _]name)?\]|\[name\]|\[title\]|\[job[ _]title\]/i,
  /(?<!\{)\{(?:first|last|full)?_?name\}(?!\})|(?<!\{)\{company\}(?!\})|(?<!\{)\{firstName\}(?!\})/i,
];

export interface TemplateIssue {
  code: 'unknown_placeholder' | 'broken_placeholder' | 'foreign_placeholder';
  field: 'subject' | 'body' | 'signature';
  text: string;
}

function isKnown(name: string): boolean {
  return (
    (LEAD_PLACEHOLDERS as readonly string[]).includes(name) ||
    (SENDER_PLACEHOLDERS as readonly string[]).includes(name) ||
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
    if (stripped.includes('{{') || stripped.includes('}}'))
      out.push({ code: 'broken_placeholder', field, text: '{{ … }}' });
    for (const re of FOREIGN_TAGS) {
      const m = re.exec(stripped);
      if (m) out.push({ code: 'foreign_placeholder', field, text: m[0].slice(0, 80) });
    }
  }
  return out;
}

export const TEMPLATE_ISSUE_TEXT: Record<TemplateIssue['code'], string> = {
  unknown_placeholder: 'This placeholder is not a field ColdOutbox knows. It would go out as written.',
  broken_placeholder: 'A placeholder is not closed or opened correctly.',
  foreign_placeholder:
    'This looks like a merge tag from another tool. ColdOutbox would send it as written. Use {{first_name}} style placeholders.',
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
    const isSender = (SENDER_PLACEHOLDERS as readonly string[]).includes(name);
    const got = isSender ? (s ? senderValue(name, s) : null) : leadValue(name, r);
    if (got) return got.replace(/[\r\n]+/g, ' ');
    if (fallback !== undefined && fallback.trim() !== '') return fallback.trim();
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
): RenderedDraft {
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
}): string {
  return JSON.stringify([
    'draft-v1',
    input.step,
    input.delayDays,
    input.senderEmail.toLowerCase(),
    input.recipientEmail.toLowerCase(),
    input.subject,
    input.body,
  ]);
}

export const MISSING_LABEL = (field: string): string =>
  field === 'sender'
    ? 'Sending mailbox'
    : field === 'subject'
      ? 'Subject'
      : field === 'body'
        ? 'Message text'
        : field.startsWith('custom.')
          ? `Custom field "${field.slice(7)}"`
          : ((PLACEHOLDER_LABELS as Record<string, string | undefined>)[field] ?? field);
