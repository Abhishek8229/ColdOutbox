import { cleanLine, truncate } from '../leads/text.ts';

/**
 * Standard reply headers (RFC 5322 section 3.6.4): Message-ID, In-Reply-To
 * and References. They link a reply to the message it answers across
 * providers. Values are untrusted and bounded.
 */

const MAX_ID_LENGTH = 300;
export const MAX_REFERENCES = 30;

/** Message identifiers in a header, as `<id@host>` lowercased, in order, without repeats. */
export function parseMessageIds(header: string | null | undefined, limit = MAX_REFERENCES): string[] {
  if (!header) return [];
  const value = header.length > 20_000 ? header.slice(-20_000) : header;
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of value.matchAll(/<([^<>\s]{1,300})>/g)) {
    const id = normalizeMessageId(match[1] ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    found.push(id);
  }
  // References lists the oldest first; the most recent ones matter most.
  return found.length > limit ? found.slice(-limit) : found;
}

/** One Message-ID in canonical form `<left@right>`, or null when it is not one. */
export function normalizeMessageId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const inner = raw.trim().replace(/^<|>$/g, '');
  if (inner.length > MAX_ID_LENGTH || !/^[^@\s<>]+@[^@\s<>]+$/.test(inner)) return null;
  return `<${inner.toLowerCase()}>`;
}

const REPLY_PREFIX = /^\s*(?:(?:re|fw|fwd|aw|wg|sv|vs|antw|rif|tr|r)\s*(?:\[\d+\])?\s*:\s*)+/i;

/**
 * Subject without reply and forward prefixes, case-folded. Used only to
 * suggest a possible relationship for a person to review, never to match.
 */
export function subjectKey(subject: string | null | undefined): string {
  return cleanLine(subject ?? '')
    .replace(REPLY_PREFIX, '')
    .toLowerCase();
}

/** A subject fit for display and storage. */
export function cleanSubject(subject: string | null | undefined): string {
  const cleaned = cleanLine(subject ?? '');
  return truncate(cleaned, 300).value;
}
