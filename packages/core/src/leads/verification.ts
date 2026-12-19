import { presentLine } from './text.ts';

/**
 * Verification results reported by a list supplier (1.23). They are the
 * supplier's claim, kept exactly as written next to the source that made it.
 * The class only groups labels for filtering; it never becomes a ColdOutbox
 * check, a permission or a send decision.
 */

export const SUPPLIER_CLASSES = ['valid', 'risky', 'invalid', 'pending', 'unknown', 'none'] as const;
export type SupplierClass = (typeof SUPPLIER_CLASSES)[number];

export const SUPPLIER_CLASS_LABELS: Record<SupplierClass, string> = {
  valid: 'Supplier: valid',
  risky: 'Supplier: risky or catch-all',
  invalid: 'Supplier: invalid',
  pending: 'Supplier: still checking',
  unknown: 'Supplier: other result',
  none: 'No supplier result',
};

const RULES: [RegExp, SupplierClass][] = [
  [
    /^(?:in ?valid|undeliverable|bad|bounced?|not ?valid|failed|rejected|does not exist|no ?mailbox|syntax error)$/i,
    'invalid',
  ],
  [/^(?:catch[ _-]?all.*|accept[ _-]?all|risky|role|disposable|spamtrap|unknown[ _-]?catch.*)$/i, 'risky'],
  [/^(?:verifying|pending|in progress|processing|queued|checking)$/i, 'pending'],
  [/^(?:valid|verified|validated|deliverable|good|safe|ok|passed|accepted)$/i, 'valid'],
];

export function classifySupplierResult(label: string | null | undefined): SupplierClass {
  const value = presentLine(label);
  if (!value) return 'none';
  for (const [pattern, result] of RULES) if (pattern.test(value)) return result;
  return 'unknown';
}

/**
 * A calendar date (YYYY-MM-DD) from text, or null when the text is not a date
 * this function can read without guessing. Day-month order is decided only
 * when one part is above 12; otherwise the value stays unread.
 */
export function parseDateOnly(text: string | null | undefined): string | null {
  const value = presentLine(text);
  if (!value) return null;
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  const build = (y: number, m: number, d: number): string | null => {
    if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCMonth() !== m - 1) return null;
    return `${String(y)}-${pad(m)}-${pad(d)}`;
  };
  if (iso) return build(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[T ,].*)?$/.exec(value);
  if (dmy) {
    const a = Number(dmy[1]);
    const b = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (a > 12 && b <= 12) return build(y, b, a);
    if (b > 12 && a <= 12) return build(y, a, b);
    return a === b ? build(y, a, b) : null;
  }
  const named = Date.parse(value);
  if (/[a-z]{3}/i.test(value) && Number.isFinite(named)) {
    const date = new Date(named);
    return build(date.getFullYear(), date.getMonth() + 1, date.getDate());
  }
  return null;
}
