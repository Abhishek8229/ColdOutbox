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
}

export interface XlsxSheet {
  sheetName: string;
  sheetNames: string[];
  /** One entry per spreadsheet row that holds anything, with its row number. */
  rows: { line: number; values: string[] }[];
}

const ENTITY: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeXml(text: string): string {
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith('#x') || name.startsWith('#X')) return String.fromCodePoint(parseInt(name.slice(2), 16));
      if (name.startsWith('#')) return String.fromCodePoint(parseInt(name.slice(1), 10));
      return ENTITY[name] ?? whole;
    })
    .replace(/_x([0-9a-f]{4})_/gi, (_w, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1] ?? '') : null;
};

/** Text of every <t> in a string item or inline string, excluding phonetic runs. */
function itemText(xml: string): string {
  const withoutPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of withoutPhonetic.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>|<t\b[^>]*\/>/g)) out += decodeXml(m[1] ?? '');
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
  for (const m of stylesXml.matchAll(/<numFmt\b[^>]*>/g)) {
    const id = Number(attr(m[0], 'numFmtId'));
    const code = attr(m[0], 'formatCode') ?? '';
    custom.set(id, code);
  }
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? '';
  const result: boolean[] = [];
  for (const m of cellXfs.matchAll(/<xf\b[^>]*>/g)) {
    const id = Number(attr(m[0], 'numFmtId') ?? '0');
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
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const target = attr(m[0], 'Target');
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  }
  const sheets: { name: string; path: string; hidden: boolean }[] = [];
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], 'name') ?? '';
    const id = attr(m[0], 'r:id');
    const path = id ? targets.get(id) : undefined;
    if (path)
      sheets.push({
        name,
        path: path.replace(/\/\.\//g, '/'),
        hidden: attr(m[0], 'state') !== null && attr(m[0], 'state') !== 'visible',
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
  const date1904 = /<workbookPr\b[^>]*date1904="(?:1|true)"/.test(workbook);

  const shared: string[] = [];
  const sst = text('xl/sharedStrings.xml');
  if (sst)
    for (const m of sst.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)) shared.push(itemText(m[1] ?? ''));
  const dates = dateStyles(text('xl/styles.xml'));

  const rows: { line: number; values: string[] }[] = [];
  let lastRow = 0;
  for (const rm of sheetXml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNumber = Number(attr(rm[1] ?? '', 'r') ?? lastRow + 1);
    lastRow = rowNumber;
    const values: string[] = [];
    let nextColumn = 0;
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = cm[1] ?? '';
      const body = cm[2] ?? '';
      const ref = attr(tag, 'r');
      const column = ref ? columnIndex(ref) : nextColumn;
      nextColumn = column + 1;
      if (column < 0 || column > 16_383) continue;
      const type = attr(tag, 't') ?? 'n';
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = '';
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = itemText(/<is>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? '');
      else if (type === 'b') value = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
      else if (type === 'e') value = '';
      else if (type === 'str' || type === 'd') value = decodeXml(v ?? '');
      else if (v !== undefined) {
        const style = Number(attr(tag, 's') ?? '0');
        const n = Number(v);
        value = dates[style] && Number.isFinite(n) ? serialToDate(n, date1904) : numberText(v);
      }
      while (values.length < column) values.push('');
      values[column] = value;
    }
    rows.push({ line: rowNumber, values });
  }
  return { sheetName: chosen.name, sheetNames: sheets.map((s) => s.name), rows };
}
