/**
 * Spreadsheet-safe CSV (1.36). Every exported file, including import problem
 * reports, goes through here.
 *
 * - A cell that a spreadsheet could read as a formula (it starts with =, +,
 *   -, @, a tab or a carriage return, or their full-width forms) gets a
 *   leading apostrophe, as OWASP recommends for CSV injection. ColdOutbox's
 *   importer removes that apostrophe again, so an export re-imports unchanged.
 * - Fields are quoted when needed (RFC 4180), lines end with CRLF.
 * - The file starts with a UTF-8 byte order mark so Excel reads accented and
 *   non-Latin characters correctly.
 */

const RISKY_START = /^[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/;

export function safeCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return RISKY_START.test(text) ? `'${text}` : text;
}

function quote(value: string): string {
  return /[",\r\n]/.test(value) || value !== value.trim() ? `"${value.replace(/"/g, '""')}"` : value;
}

export function csvLine(cells: readonly (string | number | null | undefined)[]): string {
  return `${cells.map((c) => quote(safeCell(c))).join(',')}\r\n`;
}

export const CSV_BOM = '\uFEFF';

export function toCsv(
  header: readonly string[],
  rows: Iterable<readonly (string | number | null | undefined)[]>,
): string {
  let out = CSV_BOM + csvLine(header);
  for (const row of rows) out += csvLine(row);
  return out;
}
