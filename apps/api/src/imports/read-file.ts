import { parse, type CsvError } from 'csv-parse';
import { FileRejected } from './errors.ts';
import { readXlsx } from './xlsx.ts';

/**
 * Turns an uploaded file into a header and rows of text, or refuses it with a
 * plain reason. Checks, in order: size, extension, file signature, encoding,
 * row and column limits. Nothing in the file is executed or followed.
 */

export interface ReadLimits {
  maxBytes: number;
  maxRows: number;
  maxColumns: number;
  maxCellChars: number;
  /** XLSX only: bytes the workbook may expand to. */
  maxExpandedBytes: number;
}

export const DEFAULT_LIMITS: ReadLimits = {
  maxBytes: 25 * 1_048_576,
  maxRows: 25_000,
  maxColumns: 200,
  maxCellChars: 20_000,
  maxExpandedBytes: 150 * 1_048_576,
};

export interface ReadRow {
  /** Data row number, starting at 1 after the header. */
  rowNumber: number;
  /** Line (CSV) or row (XLSX) where it starts in the file, for error reports. */
  line: number;
  values: string[];
  /** The line could not be split into values; `values` holds its raw text. */
  unreadable: boolean;
}

export interface ReadResult {
  kind: 'csv' | 'xlsx';
  encoding: string | null;
  /** Shown to the person when the file needed interpretation (encoding, delimiter, sheets). */
  notes: string[];
  delimiter: string | null;
  sheetName: string | null;
  sheetNames: string[];
  headers: string[];
  rows: ReadRow[];
  blankRows: number;
}

const XLSX_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0];

function startsWith(buffer: Uint8Array, signature: number[]): boolean {
  return signature.every((byte, i) => buffer[i] === byte);
}

export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex -- removing control characters is the purpose
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 200);
  return cleaned === '' ? 'upload' : cleaned;
}

function decode(buffer: Uint8Array): { text: string; encoding: string; note: string | null } {
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buffer.subarray(3)), encoding: 'utf-8', note: null };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buffer.subarray(2)), encoding: 'utf-16le', note: null };
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buffer.subarray(2)), encoding: 'utf-16be', note: null };
  }
  const head = buffer.subarray(0, 8192);
  if (head.includes(0)) {
    throw new FileRejected('binary_file', 'This file looks like a binary file, not a CSV. Export the sheet as CSV.');
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer), encoding: 'utf-8', note: null };
  } catch {
    return {
      text: new TextDecoder('windows-1252').decode(buffer),
      encoding: 'windows-1252',
      note: 'The file is not UTF-8, so it was read as Windows-1252 (the usual Excel encoding). Check accented names in the preview.',
    };
  }
}

/** Count delimiters per line outside quotes and pick the most consistent one. */
export function detectDelimiter(text: string): string {
  const lines: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < text.length && lines.length < 30; i += 1) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === '\n' || ch === '\r')) {
      if (current.trim() !== '') lines.push(current);
      current = '';
      continue;
    }
    if (!quoted) current += ch ?? '';
  }
  if (current.trim() !== '' && lines.length < 30) lines.push(current);
  let best = ',';
  let bestScore = 0;
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map((l) => l.split(d).length - 1);
    const first = counts[0] ?? 0;
    if (first === 0) continue;
    const consistent = counts.filter((c) => c === first).length / counts.length;
    const score = consistent * 10 + Math.min(first, 50) / 10;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

function uniqueHeaders(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((value, i) => {
    const base = value.replace(/\s+/g, ' ').trim().slice(0, 200) || `Column ${String(i + 1)}`;
    const n = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), n);
    return n === 1 ? base : `${base} (${String(n)})`;
  });
}

const isBlank = (values: readonly string[]) => values.every((v) => v.trim() === '');

/**
 * PostgreSQL text and jsonb cannot hold NUL or a lone surrogate, so a file
 * carrying one would fail at the database instead of with a plain reason.
 * Both are removed or replaced here, once, for every reader.
 */
export function storableText(value: string): string {
  const withoutNul = value.includes('\u0000') ? value.replaceAll('\u0000', '') : value;
  return withoutNul.isWellFormed() ? withoutNul : withoutNul.toWellFormed();
}

function finish(
  base: Omit<ReadResult, 'headers' | 'rows' | 'blankRows'>,
  records: { line: number; values: string[]; unreadable: boolean }[],
  limits: ReadLimits,
): ReadResult {
  let blankRows = 0;
  let headerIndex = records.findIndex((r) => !r.unreadable && !isBlank(r.values));
  if (headerIndex === -1) throw new FileRejected('empty_file', 'This file has no rows to import.');
  blankRows += headerIndex;
  const header = records[headerIndex];
  if (!header) throw new FileRejected('empty_file', 'This file has no rows to import.');
  let width = header.values.length;
  while (width > 0 && (header.values[width - 1] ?? '').trim() === '') width -= 1;
  if (width > limits.maxColumns) {
    throw new FileRejected(
      'too_many_columns',
      `This file has ${String(width)} columns. ColdOutbox reads at most ${String(limits.maxColumns)}.`,
    );
  }
  const headers = uniqueHeaders(header.values.slice(0, width).map(storableText));
  const rows: ReadRow[] = [];
  headerIndex += 1;
  for (const record of records.slice(headerIndex)) {
    if (!record.unreadable && isBlank(record.values)) {
      blankRows += 1;
      continue;
    }
    if (rows.length >= limits.maxRows) {
      throw new FileRejected(
        'too_many_rows',
        `This file has more than ${limits.maxRows.toLocaleString('en')} rows. Split it into smaller files and import them one after another.`,
      );
    }
    // Trailing empty cells beyond the header are not "extra values".
    let values = record.values;
    if (!record.unreadable && values.length > headers.length) {
      let end = values.length;
      while (end > headers.length && (values[end - 1] ?? '').trim() === '') end -= 1;
      values = values.slice(0, end);
    }
    for (const v of values) {
      if (v.length > limits.maxCellChars) {
        throw new FileRejected(
          'cell_too_long',
          `A value on line ${String(record.line)} is longer than ${limits.maxCellChars.toLocaleString('en')} characters. Check that the file is a lead list.`,
        );
      }
    }
    rows.push({
      rowNumber: rows.length + 1,
      line: record.line,
      values: values.map(storableText),
      unreadable: record.unreadable,
    });
  }
  if (rows.length === 0) throw new FileRejected('no_data_rows', 'This file has a header but no rows below it.');
  return { ...base, headers, rows, blankRows };
}

async function readCsv(buffer: Uint8Array, limits: ReadLimits, delimiterHint: string | null): Promise<ReadResult> {
  const { text, encoding, note } = decode(buffer);
  const delimiter = delimiterHint ?? detectDelimiter(text);
  const notes: string[] = note ? [note] : [];
  if (delimiter !== ',') {
    notes.push(`Values are separated by ${delimiter === '\t' ? 'tabs' : `"${delimiter}"`}.`);
  }
  const records: { line: number; values: string[]; unreadable: boolean }[] = [];
  let lastLine = 0;
  // Held in an object: the parser's callbacks set it, which flow analysis cannot see.
  const state: { fatal: FileRejected | null } = { fatal: null };
  const parser = parse({
    delimiter,
    bom: true,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: false,
    skip_records_with_error: true,
    info: true,
    raw: true,
    // Room for many full cells: a lead export with long notes and Extra Information must read back.
    max_record_size: limits.maxCellChars * 50,
    // Empty values add nothing to the record size, so a line of commas is capped by count instead.
    // The write loop below stops at the next slice once this is set.
    cast: (value: string, context: { index: number; lines: number }) => {
      if (context.index >= limits.maxColumns * 2) {
        state.fatal ??= new FileRejected(
          'too_many_columns',
          `Line ${String(context.lines)} has more than ${String(limits.maxColumns * 2)} values. ColdOutbox reads at most ${String(limits.maxColumns)} columns.`,
        );
      }
      return value;
    },
  });
  // 'data' and 'skip' fire in file order while the parser runs, so rows keep their order.
  parser.on('skip', (err: CsvError & { raw?: string; lines?: number }) => {
    if (err.code === 'CSV_QUOTE_NOT_CLOSED') {
      state.fatal ??= new FileRejected(
        'unclosed_quote',
        `A quoted value that starts after line ${String(lastLine)} is never closed, so the rest of the file cannot be read safely. Fix the quote and upload again.`,
      );
      return;
    }
    records.push({ line: lastLine + 1, values: [(err.raw ?? '').slice(0, 2000)], unreadable: true });
    lastLine = typeof err.lines === 'number' ? err.lines : lastLine + 1;
  });
  parser.on('data', (item: { record: string[]; info: { lines: number } }) => {
    records.push({ line: lastLine + 1, values: item.record, unreadable: false });
    lastLine = item.info.lines;
    if (records.length > limits.maxRows + 10_000) {
      state.fatal ??= new FileRejected(
        'too_many_rows',
        `This file has more than ${limits.maxRows.toLocaleString('en')} rows. Split it into smaller files and import them one after another.`,
      );
    }
  });
  const done = new Promise<void>((resolve, reject) => {
    parser.on('end', resolve);
    parser.on('error', reject);
  });
  try {
    // Feed the text in slices, yielding between them, so a large file does not hold the event loop.
    for (let i = 0; i < text.length && state.fatal === null; i += 64 * 1024) {
      parser.write(text.slice(i, i + 64 * 1024));
      await new Promise((resolve) => setImmediate(resolve));
    }
    parser.end();
    await done;
  } catch (error) {
    const err = error as CsvError;
    if (err.code === 'CSV_QUOTE_NOT_CLOSED') {
      throw new FileRejected(
        'unclosed_quote',
        `A quoted value that starts after line ${String(lastLine)} is never closed, so the rest of the file cannot be read safely. Fix the quote and upload again.`,
      );
    }
    throw new FileRejected('csv_unreadable', 'This CSV file could not be read. Check that it is a plain CSV export.');
  }
  if (state.fatal) throw state.fatal;
  return finish({ kind: 'csv', encoding, notes, delimiter, sheetName: null, sheetNames: [] }, records, limits);
}

export async function readSpreadsheet(
  buffer: Uint8Array,
  fileName: string,
  options: { limits?: Partial<ReadLimits>; sheet?: string } = {},
): Promise<ReadResult> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  if (buffer.length === 0) throw new FileRejected('empty_file', 'The file is empty.');
  if (buffer.length > limits.maxBytes) {
    throw new FileRejected(
      'file_too_large',
      `The file is larger than ${String(Math.round(limits.maxBytes / 1_048_576))} MB. Split it into smaller files.`,
    );
  }
  const extension = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase() ?? '';
  if (['xls', 'xlsm', 'xlsb', 'ods', 'numbers'].includes(extension) || startsWith(buffer, OLE_SIGNATURE)) {
    throw new FileRejected(
      'unsupported_workbook',
      'ColdOutbox reads .xlsx workbooks and CSV files. Save this file as .xlsx (without macros or a password) or as CSV.',
    );
  }
  if (extension === 'xlsx' || startsWith(buffer, XLSX_SIGNATURE)) {
    if (!startsWith(buffer, XLSX_SIGNATURE)) {
      throw new FileRejected('not_xlsx', 'This file has an .xlsx name but is not an Excel workbook.');
    }
    const sheet = readXlsx(
      buffer,
      {
        maxExpandedBytes: limits.maxExpandedBytes,
        maxEntries: 5_000,
        maxRows: limits.maxRows,
        maxColumns: limits.maxColumns,
      },
      options.sheet,
    );
    const notes =
      sheet.sheetNames.length > 1
        ? [`This workbook has ${String(sheet.sheetNames.length)} sheets. ColdOutbox read "${sheet.sheetName}".`]
        : [];
    const result = finish(
      {
        kind: 'xlsx',
        encoding: null,
        notes,
        delimiter: null,
        sheetName: sheet.sheetName,
        sheetNames: sheet.sheetNames,
      },
      sheet.rows.map((r) => ({ line: r.line, values: r.values, unreadable: false })),
      limits,
    );
    return { ...result, blankRows: result.blankRows + sheet.blankRows };
  }
  if (!['csv', 'tsv', 'txt', ''].includes(extension)) {
    throw new FileRejected('unsupported_type', 'Upload a CSV file or an .xlsx workbook.');
  }
  return readCsv(buffer, limits, extension === 'tsv' ? '\t' : null);
}
