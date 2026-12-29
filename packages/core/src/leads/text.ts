/**
 * Text cleaning shared by imports, edits and exports. Imported spreadsheets
 * are untrusted: values are kept as plain text, never interpreted.
 */

// C0 controls except tab and newline, DEL, bidirectional overrides and
// invisible characters. Bidi controls can make a displayed address read
// differently from the stored one, so they never reach a lead record.
// eslint-disable-next-line no-control-regex -- removing control characters is the purpose
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** Values that spreadsheets and CRMs use to mean "nothing here". Treated as blank. */
const PLACEHOLDER = /^(?:n\/?a|null|nil|none|nan|undefined|-+|\?+|#n\/a|#value!|#ref!|#name\?|not available)$/i;

/**
 * Characters a spreadsheet may read as the start of a formula: = + - @, their
 * full-width and small forms, and the minus sign. A cell is risky when it
 * starts with one (after optional spaces or line breaks) or with a tab or CR.
 */
const FORMULA_CHARS = '=+\\-@\\uFF1D\\uFF0B\\uFF0D\\uFF20\\uFE62\\uFE63\\uFE66\\uFE6B\\u2212';
// Apostrophes already in front do not make it safe: they are kept, and one more goes before them.
export const RISKY_CELL = new RegExp(`^'*(?:[ \\t\\r\\n]*[${FORMULA_CHARS}]|[\\t\\r])`);

/**
 * Exports prefix risky cells with an apostrophe (see spreadsheet.ts). On the
 * way back in, the importer removes exactly that apostrophe, so an export can
 * be re-imported without changing any value. Only file cells go through this:
 * an apostrophe typed into the editor is kept.
 */
const EXPORT_GUARD = new RegExp(`^'(?='*(?:[ \\t\\r\\n]*[${FORMULA_CHARS}]|[\\t\\r]))`);

export function unguardCell(value: string): string {
  return value.startsWith("'") ? value.replace(EXPORT_GUARD, '') : value;
}

/** Clean a multi-line value: line endings normalised, controls removed, NFC, trimmed. */
export function cleanText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(CONTROL, '').replace(INVISIBLE, '').normalize('NFC').trim();
}

/** Clean a one-line value: as cleanText, with every run of whitespace collapsed to one space. */
export function cleanLine(value: string): string {
  return cleanText(value).replace(/\s+/g, ' ');
}

export function isPlaceholder(value: string): boolean {
  return PLACEHOLDER.test(value.trim());
}

/** A cleaned one-line value, or null when the cell is blank or a placeholder. */
export function presentLine(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = cleanLine(value);
  return cleaned === '' || isPlaceholder(cleaned) ? null : cleaned;
}

/** A cleaned multi-line value, or null when blank or a placeholder. */
export function presentText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = cleanText(value);
  return cleaned === '' || isPlaceholder(cleaned) ? null : cleaned;
}

/** Case- and space-insensitive key for names of tags, lists, stages and sources. */
export function nameKey(value: string): string {
  return cleanLine(value).toLowerCase();
}

/** Cut a value to `max` characters without splitting a surrogate pair. */
export function truncate(value: string, max: number): { value: string; truncated: boolean } {
  if (value.length <= max) return { value, truncated: false };
  const chars = Array.from(value);
  if (chars.length <= max) return { value, truncated: false };
  return { value: chars.slice(0, max).join(''), truncated: true };
}

/** Two values that differ only in case, spacing or a trailing slash are the same fact. */
export function sameFact(a: string, b: string): boolean {
  const norm = (v: string) => cleanLine(v).toLowerCase().replace(/\/+$/, '');
  return norm(a) === norm(b);
}
