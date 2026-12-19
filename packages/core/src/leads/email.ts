import { toAsciiDomain } from './domains.ts';
import { isPlaceholder } from './text.ts';

/**
 * Email address format checks and the comparison key used to find repeats.
 *
 * Deliberately conservative (ARCHITECTURE.md, "Importing and validating
 * leads"): whitespace and an unambiguous mailto: prefix are removed, the
 * domain is lowercased and converted to its ASCII form, and the local part is
 * kept exactly as written. The comparison key lowercases the whole address
 * and nothing else. Dots and plus tags are never removed, because for most
 * providers they name different mailboxes.
 *
 * A valid format says nothing about whether the mailbox exists.
 */

export const EMAIL_PROBLEMS = [
  'missing',
  'has_name',
  'several_addresses',
  'has_spaces',
  'no_at',
  'several_at',
  'local_missing',
  'local_too_long',
  'local_characters',
  'local_dots',
  'domain_missing',
  'domain_invalid',
  'too_long',
] as const;
export type EmailProblem = (typeof EMAIL_PROBLEMS)[number];

export const EMAIL_PROBLEM_TEXT: Record<EmailProblem, string> = {
  missing: 'No email address.',
  has_name: 'The cell holds a name as well as an address. Keep only the address.',
  several_addresses: 'The cell holds more than one address. Keep one address per row.',
  has_spaces: 'The address contains spaces.',
  no_at: 'The address has no @.',
  several_at: 'The address has more than one @.',
  local_missing: 'Nothing comes before the @.',
  local_too_long: 'The part before the @ is longer than 64 characters.',
  local_characters: 'The part before the @ contains characters an address cannot use.',
  local_dots: 'The part before the @ starts or ends with a dot, or has two dots together.',
  domain_missing: 'Nothing comes after the @.',
  domain_invalid: 'The part after the @ is not a valid domain name.',
  too_long: 'The address is longer than 254 characters.',
};

export type ParsedEmail =
  | {
      ok: true;
      /** The cell as written, before tidying. Kept with the source row. */
      input: string;
      /** As written, trimmed, with the domain lowercased in its ASCII form. */
      email: string;
      /** Comparison key: the whole address lowercased. Unique per workspace. */
      key: string;
      localPart: string;
      /** ASCII, lowercased. */
      domain: string;
    }
  | { ok: false; problem: EmailProblem; input: string };

// Letters and digits from any script (RFC 6531), plus RFC 5322 atext symbols.
const LOCAL_CHAR = /^[\p{L}\p{N}!#$%&'*+/=?^_`{|}~.-]+$/u;

export function parseEmail(raw: string | null | undefined): ParsedEmail {
  const input = (raw ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  const fail = (problem: EmailProblem): ParsedEmail => ({ ok: false, problem, input });
  if (input === '' || isPlaceholder(input)) return fail('missing');

  let value = input.replace(/^mailto:/i, '').trim();
  const angled = /^<([^<>]*)>$/.exec(value);
  if (angled) value = (angled[1] ?? '').trim();
  if (/<[^<>]*@[^<>]*>/.test(value)) return fail('has_name');
  if (/[,;]/.test(value) && (value.match(/@/g) ?? []).length > 1) return fail('several_addresses');
  if (/\s/.test(value)) return fail('has_spaces');

  const at = value.split('@');
  if (at.length === 1) return fail('no_at');
  if (at.length > 2) return fail('several_at');
  const [localRaw = '', domainRaw = ''] = at;
  const localPart = localRaw.normalize('NFC');
  if (localPart === '') return fail('local_missing');
  if (domainRaw === '') return fail('domain_missing');
  if (new TextEncoder().encode(localPart).length > 64) return fail('local_too_long');
  if (!LOCAL_CHAR.test(localPart)) return fail('local_characters');
  if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return fail('local_dots');

  const domain = toAsciiDomain(domainRaw);
  if (!domain) return fail('domain_invalid');
  const email = `${localPart}@${domain}`;
  if (new TextEncoder().encode(email).length > 254) return fail('too_long');
  return { ok: true, input, email, key: email.toLowerCase(), localPart, domain };
}

/** Comparison key for an address already known to be valid (as stored), or null. */
export function emailKey(raw: string): string | null {
  const parsed = parseEmail(raw);
  return parsed.ok ? parsed.key : null;
}
