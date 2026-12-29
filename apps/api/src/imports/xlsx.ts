import { Unzip, UnzipInflate, type UnzipFile } from 'fflate';
import { FileRejected } from './errors.ts';

/**
 * A bounded reader for the first sheet (or a named sheet) of an .xlsx file.
 *
 * Only the workbook, its relationships, shared strings, styles and the chosen
 * worksheet are decompressed, and every byte is counted as it is inflated, so
 * a compressed bomb is stopped early. Formulas are never evaluated: a cell's
 * cached value is read as text. Macros, external links and embedded objects
 * are never opened.
 */

export interface XlsxLimits {
  /** Total bytes ColdOutbox will inflate from one workbook. */
  maxExpandedBytes: number;
  maxEntries: number;
  /** Rows holding anything, header included, before the workbook is refused. */
  maxRows: number;
  /** A value in a column at or past this index refuses the workbook. */
  maxColumns: number;
}

export interface XlsxSheet {
  sheetName: string;
  sheetNames: string[];
  /** One entry per spreadsheet row that holds anything, with its row number. */
  rows: { line: number; values: string[] }[];
  /** Rows with no values, counted rather than kept (a sheet can format a million empty rows). */
  blankRows: number;
}

/** No tag ColdOutbox reads is anywhere near this long; a longer one is not a normal workbook. */
const MAX_TAG_CHARS = 16_384;

const tooComplex = () =>
  new FileRejected('xlsx_too_complex', 'This workbook is too unusual to read safely. Save it as CSV.');

function isNameEnd(code: number): boolean {
  // space, tab, newline, carriage return, '>' or '/'
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 62 || code === 47;
}

/**
 * Every `<name …>…</name>` or `<name …/>` in document order, found with indexOf
 * so the work stays linear in the size of the text. A regex with a lazy span
 * rescans to the end from every unclosed tag, which a hostile sheet can make
 * quadratic. An unclosed element ends the scan, as a damaged part would.
 */
export function* xmlElements(xml: string, name: string): Generator<{ attrs: string; body: string }, void, undefined> {
  const open = `<${name}`;
  const close = `</${name}>`;
  let i = 0;
  for (;;) {
    i = xml.indexOf(open, i);
    if (i === -1) return;
    if (!isNameEnd(xml.charCodeAt(i + open.length))) {
      i += open.length;
      continue;
    }
    const end = xml.indexOf('>', i + open.length);
    if (end === -1) return;
    if (end - i > MAX_TAG_CHARS) throw tooComplex();
    const selfClosing = xml.charCodeAt(end - 1) === 47;
    const attrs = xml.slice(i + open.length, selfClosing ? end - 1 : end);
    if (selfClosing) {
      yield { attrs, body: '' };
      i = end + 1;
      continue;
    }
    const stop = xml.indexOf(close, end + 1);
    if (stop === -1) return;
    yield { attrs, body: xml.slice(end + 1, stop) };
    i = stop + close.length;
  }
}

/** The opening tags `<name …>` only, for elements whose attributes are all that matter. */
function* xmlTags(xml: string, name: string): Generator<string, void, undefined> {
  const open = `<${name}`;
  let i = 0;
  for (;;) {
    i = xml.indexOf(open, i);
    if (i === -1) return;
    if (!isNameEnd(xml.charCodeAt(i + open.length))) {
      i += open.length;
      continue;
    }
    const end = xml.indexOf('>', i + open.length);
    if (end === -1) return;
    if (end - i > MAX_TAG_CHARS) throw tooComplex();
    yield xml.slice(i + open.length, end);
    i = end + 1;
  }
}

/** The body of the first `<name>…</name>`, or undefined. */
function firstBody(xml: string, name: string): string | undefined {
  for (const element of xmlElements(xml, name)) return element.body;
  return undefined;
}

const ENTITY: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeXml(text: string): string {
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith('#')) {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        // An impossible code point becomes the replacement character instead of failing the upload.
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
      }
      return ENTITY[name] ?? whole;
    })
    .replace(/_x([0-9a-f]{4})_/gi, (_w, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** An attribute's value, found with indexOf (linear, like the element scan). */
const attr = (tag: string, name: string): string | null => {
  const needle = `${name}="`;
  let i = 0;
  for (;;) {
    i = tag.indexOf(needle, i);
    if (i === -1) return null;
    const before = i === 0 ? 32 : tag.charCodeAt(i - 1);
    if (before === 32 || before === 9 || before === 10 || before === 13) {
      const end = tag.indexOf('"', i + needle.length);
      return end === -1 ? null : decodeXml(tag.slice(i + needle.length, end));
    }
    i += needle.length;
  }
};

/** Text of every <t> in a string item or inline string, excluding phonetic runs. */
function itemText(xml: string): string {
  let withoutPhonetic = '';
  let from = 0;
  for (;;) {
    const start = xml.indexOf('<rPh', from);
    if (start === -1) break;
    const stop = xml.indexOf('</rPh>', start);
    withoutPhonetic += xml.slice(from, start);
    if (stop === -1) {
      from = xml.length;
      break;
    }
    from = stop + '</rPh>'.length;
  }
  withoutPhonetic += xml.slice(from);
  let out = '';
  for (const t of xmlElements(withoutPhonetic, 't')) out += decodeXml(t.body);
  return out;
}

function columnIndex(ref: string): number {
  const letters = /^([A-Z]+)/.exec(ref)?.[1] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Built-in number formats that display a date or time. */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);

function isDateFormat(code: string): boolean {
  const stripped = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
  return /[dmyhs]/i.test(stripped) && !/^[#0.,%E+-]*$/i.test(stripped);
}

function dateStyles(stylesXml: string | undefined): boolean[] {
  if (!stylesXml) return [];
  const custom = new Map<number, string>();
  for (const tag of xmlTags(stylesXml, 'numFmt')) {
    const id = Number(attr(tag, 'numFmtId'));
    const code = attr(tag, 'formatCode') ?? '';
    custom.set(id, code);
  }
  const cellXfs = firstBody(stylesXml, 'cellXfs') ?? '';
  const result: boolean[] = [];
  for (const tag of xmlTags(cellXfs, 'xf')) {
    const id = Number(attr(tag, 'numFmtId') ?? '0');
    const code = custom.get(id);
    result.push(DATE_FORMAT_IDS.has(id) || (code !== undefined && isDateFormat(code)));
  }
  return result;
}

/** An Excel serial date as YYYY-MM-DD (and time when present). */
export function serialToDate(serial: number, date1904: boolean): string {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const ms = Math.round(serial * 86_400_000);
  const d = new Date(epoch + ms);
  const iso = d.toISOString();
  return serial % 1 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function numberText(raw: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  if (Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return String(n);
  return String(n);
}

export function readXlsx(buffer: Uint8Array, limits: XlsxLimits, wantedSheet?: string): XlsxSheet {
  const entries = new Map<string, Uint8Array[]>();
  const complete = new Set<string>();
  let expanded = 0;
  let count = 0;
  // Held in an object: the unzip callbacks set it, which flow analysis cannot see.
  const state: { failure: FileRejected | null } = { failure: null };
  const wanted = (name: string) =>
    name === 'xl/workbook.xml' ||
    name === 'xl/_rels/workbook.xml.rels' ||
    name === 'xl/sharedStrings.xml' ||
    name === 'xl/styles.xml' ||
    /^xl\/worksheets\/[^/]+\.xml$/.test(name);

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.onfile = (file: UnzipFile) => {
    count += 1;
    if (count > limits.maxEntries) {
      state.failure ??= new FileRejected('xlsx_too_complex', 'This workbook has too many parts to read safely.');
      return;
    }
    if (!wanted(file.name) || state.failure) return;
    const chunks: Uint8Array[] = [];
    entries.set(file.name, chunks);
    file.ondata = (err, chunk, final) => {
      if (err) {
        state.failure ??= new FileRejected('xlsx_unreadable', 'This workbook is damaged and could not be read.');
        return;
      }
      expanded += chunk.length;
      if (expanded > limits.maxExpandedBytes) {
        state.failure ??= new FileRejected(
          'xlsx_too_large',
          `This workbook expands to more than ${String(Math.round(limits.maxExpandedBytes / 1_048_576))} MB. Save the sheet as CSV, or split it.`,
        );
        file.terminate();
        return;
      }
      chunks.push(chunk);
      if (final) complete.add(file.name);
    };
    file.start();
  };
  try {
    unzip.push(buffer, true);
  } catch {
    throw new FileRejected('xlsx_unreadable', 'This workbook is damaged and could not be read.');
  }
  if (state.failure) throw state.failure;

  const text = (name: string): string | undefined => {
    const chunks = entries.get(name);
    // A part that never reached its end means the file was cut short.
    if (!chunks || !complete.has(name)) return undefined;
    return Buffer.concat(chunks).toString('utf8');
  };
  const workbook = text('xl/workbook.xml');
  if (!workbook) throw new FileRejected('xlsx_unreadable', 'This file is not an Excel workbook ColdOutbox can read.');
  const rels = text('xl/_rels/workbook.xml.rels');
  if (rels === undefined) throw new FileRejected('xlsx_unreadable', 'This workbook is damaged and could not be read.');
  const targets = new Map<string, string>();
  for (const tag of xmlTags(rels, 'Relationship')) {
    const id = attr(tag, 'Id');
    const target = attr(tag, 'Target');
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  }
  const sheets: { name: string; path: string; hidden: boolean }[] = [];
  for (const tag of xmlTags(workbook, 'sheet')) {
    const name = attr(tag, 'name') ?? '';
    const id = attr(tag, 'r:id');
    const path = id ? targets.get(id) : undefined;
    if (path)
      sheets.push({
        name,
        path: path.replace(/\/\.\//g, '/'),
        hidden: attr(tag, 'state') !== null && attr(tag, 'state') !== 'visible',
      });
  }
  const chosen = wantedSheet
    ? sheets.find((s) => s.name === wantedSheet)
    : (sheets.find((s) => !s.hidden) ?? sheets[0]);
  if (!chosen) {
    throw new FileRejected(
      wantedSheet ? 'sheet_not_found' : 'xlsx_empty',
      wantedSheet ? 'That sheet is not in this workbook.' : 'This workbook has no sheets.',
    );
  }
  const sheetXml = text(chosen.path);
  if (sheetXml === undefined) throw new FileRejected('xlsx_unreadable', 'The chosen sheet could not be read.');
  let date1904 = false;
  for (const tag of xmlTags(workbook, 'workbookPr')) {
    date1904 = /\bdate1904="(?:1|true)"/.test(tag);
    break;
  }

  const shared: string[] = [];
  const sst = text('xl/sharedStrings.xml');
  if (sst) for (const si of xmlElements(sst, 'si')) shared.push(itemText(si.body));
  const dates = dateStyles(text('xl/styles.xml'));

  const rows: { line: number; values: string[] }[] = [];
  let blankRows = 0;
  let lastRow = 0;
  for (const row of xmlElements(sheetXml, 'row')) {
    const rowNumber = Number(attr(row.attrs, 'r') ?? lastRow + 1);
    lastRow = rowNumber;
    const values: string[] = [];
    let nextColumn = 0;
    for (const cell of xmlElements(row.body, 'c')) {
      const tag = cell.attrs;
      const body = cell.body;
      const ref = attr(tag, 'r');
      const column = ref ? columnIndex(ref) : nextColumn;
      nextColumn = column + 1;
      if (column < 0 || column > 16_383) continue;
      const type = attr(tag, 't') ?? 'n';
      const v = firstBody(body, 'v');
      let value = '';
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = itemText(firstBody(body, 'is') ?? '');
      else if (type === 'b') value = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
      else if (type === 'e') value = '';
      else if (type === 'str' || type === 'd') value = decodeXml(v ?? '');
      else if (v !== undefined) {
        const style = Number(attr(tag, 's') ?? '0');
        const n = Number(v);
        value = dates[style] && Number.isFinite(n) ? serialToDate(n, date1904) : numberText(v);
      }
      // Formatted empty cells can sit far to the right; only a value counts towards the width.
      if (value === '') continue;
      if (column >= limits.maxColumns) {
        throw new FileRejected(
          'too_many_columns',
          `Row ${String(rowNumber)} has a value in column ${String(column + 1)}. ColdOutbox reads at most ${String(limits.maxColumns)} columns.`,
        );
      }
      while (values.length < column) values.push('');
      values[column] = value;
    }
    if (values.every((x) => x.trim() === '')) {
      blankRows += 1;
      continue;
    }
    if (rows.length > limits.maxRows) {
      throw new FileRejected(
        'too_many_rows',
        `This file has more than ${limits.maxRows.toLocaleString('en')} rows. Split it into smaller files and import them one after another.`,
      );
    }
    rows.push({ line: rowNumber, values });
  }
  return { sheetName: chosen.name, sheetNames: sheets.map((s) => s.name), rows, blankRows };
}
