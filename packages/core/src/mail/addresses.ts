import { parseEmail } from '../leads/email.ts';
import { cleanLine, truncate } from '../leads/text.ts';

/**
 * Mailbox and participant addresses (S03).
 *
 * Addresses in mail headers are untrusted. They are reduced to the comparison
 * key the lead tracker uses (whole address lowercased, nothing else removed),
 * so a participant matches a lead only when it is exactly the lead's address.
 * Dots and plus tags are never removed.
 */

export interface MailAddress {
  /** Comparison key: the whole address lowercased. */
  address: string;
  /** Display name from the header, cleaned and bounded. Never used for matching. */
  name: string | null;
}

/** Comparison key for one address, or null when it is not a usable address. */
export function addressKey(raw: string | null | undefined): string | null {
  const parsed = parseEmail(raw ?? '');
  return parsed.ok ? parsed.key : null;
}

export function cleanDisplayName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = cleanLine(cleanLine(raw).replace(/^"+|"+$/g, ''));
  if (cleaned === '') return null;
  return truncate(cleaned, 120).value;
}

/** Domain part of a comparison key. */
export function domainOf(key: string): string {
  return key.slice(key.lastIndexOf('@') + 1);
}

/**
 * Personal Google accounts. AGENTS.md: personal Gmail is never used for
 * outreach, fallback sending or tests, so it can never be connected as a
 * mailbox. Google Workspace accounts on the owner's own domains can.
 */
const PERSONAL_GOOGLE_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

export function isPersonalGoogleAddress(key: string): boolean {
  return PERSONAL_GOOGLE_DOMAINS.has(domainOf(key));
}

/**
 * The Microsoft identity platform's tenant for personal Microsoft accounts
 * (Outlook.com, Hotmail, Live). Personal accounts are not supported as
 * mailboxes in S03 (provider-feasibility.md, decision 11): their sending
 * limits are undocumented and the product targets work mailboxes.
 */
export const MICROSOFT_CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

/**
 * Parse one header value holding a list of addresses (From, To, Cc), such as
 * `"Ana Example" <ana@alpha.test>, bo@beta.test`. Quoted commas are respected.
 * At most `limit` addresses are kept; anything unparsable is dropped.
 */
export function parseAddressList(header: string | null | undefined, limit = 50): MailAddress[] {
  if (!header) return [];
  const value = header.length > 8_000 ? header.slice(0, 8_000) : header;
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = 0;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') angle += 1;
    else if (!quoted && ch === '>') angle = Math.max(0, angle - 1);
    if (ch === ',' && !quoted && angle === 0) {
      parts.push(current);
      current = '';
      if (parts.length >= limit) break;
      continue;
    }
    current += ch;
  }
  if (parts.length < limit && current.trim() !== '') parts.push(current);

  const out: MailAddress[] = [];
  for (const part of parts) {
    const angled = /<([^<>]*)>\s*$/.exec(part);
    const raw = angled ? (angled[1] ?? '') : part;
    const address = addressKey(raw.trim());
    if (!address) continue;
    const name = angled ? cleanDisplayName(part.slice(0, angled.index)) : null;
    out.push({ address, name });
  }
  return out;
}

/** A provider's structured address ({ name, address }) as a MailAddress, or null. */
export function toMailAddress(value: { address?: string | null; name?: string | null } | null | undefined) {
  if (!value) return null;
  const address = addressKey(value.address ?? '');
  if (!address) return null;
  return { address, name: cleanDisplayName(value.name ?? null) } satisfies MailAddress;
}
