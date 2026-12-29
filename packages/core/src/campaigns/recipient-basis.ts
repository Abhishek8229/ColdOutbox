import { nameKey } from '../leads/text.ts';
import { classifyFieldLabel, type ShareFacts } from './share.ts';

/**
 * What an externally written draft may rest on: every meaningful detail of the recipient, whether or
 * not it was shared with the writer. ColdOutbox keeps only digests of these beside the export and the
 * draft, to notice later changes. They are never put in a prompt, an export or an API response.
 *
 * Contact details, internal notes, statuses, identifiers and the like (fields that are never shared,
 * by name) are left out, so ordinary record keeping raises no warning.
 */

const STANDARD = [
  ['email', 'Email address'],
  ['firstName', 'First name'],
  ['lastName', 'Last name'],
  ['fullName', 'Full name'],
  ['title', 'Job title'],
  ['company', 'Company'],
  ['companyDomain', 'Company domain'],
  ['website', 'Website'],
  ['industry', 'Industry'],
  ['category', 'Category'],
  ['companySize', 'Company size'],
  ['linkedinUrl', 'Personal LinkedIn'],
  ['city', 'City'],
  ['region', 'Region'],
  ['country', 'Country'],
  ['location', 'Location'],
] as const;

export interface RecipientDetail {
  /** A standard field, or "x:" and the Extra Information name. */
  key: string;
  label: string;
  value: string;
}

const clean = (v: string | null | undefined) => (v ?? '').replace(/\s+/g, ' ').trim();

/** Field names repeat across a whole audience, so each is judged once. Bounded. */
const meaningful = new Map<string, boolean>();
function isMeaningful(label: string): boolean {
  let known = meaningful.get(label);
  if (known === undefined) {
    known = classifyFieldLabel(label).privacy !== 'blocked';
    if (meaningful.size < 5_000) meaningful.set(label, known);
  }
  return known;
}

/** Every detail with a value, in a stable order. */
export function recipientDetails(r: ShareFacts): RecipientDetail[] {
  const out: RecipientDetail[] = [];
  for (const [key, label] of STANDARD) {
    const value = key === 'email' ? clean(r.email).toLowerCase() : clean(r[key]);
    if (value) out.push({ key, label, value });
  }
  const extras = Object.entries(r.custom)
    .flatMap(([label, raw]) => {
      const value = clean(raw);
      return value && isMeaningful(label) ? [{ key: `x:${nameKey(label)}`, label, value }] : [];
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  return [...out, ...extras];
}

/** The stored form: a digest per detail, or null when the export recorded none (an older batch). */
export interface RecipientBasis {
  v: 1;
  fields: Record<string, string> | null;
}

export function readRecipientDigests(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** A stored basis, read defensively. Something unreadable counts as unverifiable, never as unchanged. */
export function readRecipientBasis(value: unknown): RecipientBasis | null {
  if (value === null || value === undefined) return null;
  const fields = typeof value === 'object' ? (value as Record<string, unknown>).fields : null;
  return { v: 1, fields: readRecipientDigests(fields) };
}

/** Names of the details that were added, removed or changed. Never their values. */
export function changedDetails(
  then: Record<string, string>,
  now: Record<string, string>,
  current: readonly RecipientDetail[],
): string[] {
  const labels = new Map<string, string>([...STANDARD, ...current.map((d) => [d.key, d.label] as const)]);
  return [...new Set([...Object.keys(then), ...Object.keys(now)])]
    .filter((key) => then[key] !== now[key])
    .map((key) => labels.get(key) ?? key.replace(/^x:/, ''));
}

/** Warning codes for a draft whose recipient details differ, or cannot be checked. */
export const RECIPIENT_REVIEW_CODES = ['recipient_changed', 'recipient_unverified'] as const;
export const isRecipientWarning = (code: string): boolean =>
  (RECIPIENT_REVIEW_CODES as readonly string[]).includes(code);
