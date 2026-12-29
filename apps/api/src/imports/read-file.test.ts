import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { FileRejected } from './errors.ts';
import { detectDelimiter, readSpreadsheet, safeFileName } from './read-file.ts';
import { decodeXml, serialToDate } from './xlsx.ts';

const utf8 = (text: string) => new TextEncoder().encode(text);

async function rejected(promise: Promise<unknown>): Promise<FileRejected> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FileRejected) return error;
    throw error;
  }
  throw new Error('expected the file to be refused');
}

/** A minimal .xlsx with shared strings, an inline string, a number, a date and a formula. */
function workbook(options: { extraSheet?: boolean; bomb?: number; sheet?: string } = {}): Uint8Array {
  const sheets = options.extraSheet
    ? '<sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/><sheet name="Leads" sheetId="1" r:id="rId1"/>'
    : '<sheet name="Leads" sheetId="1" r:id="rId1"/>';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8('<Types/>'),
    'xl/workbook.xml': strToU8(`<workbook xmlns:r="r"><workbookPr/><sheets>${sheets}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    ),
    'xl/sharedStrings.xml': strToU8(
      '<sst><si><t>Email</t></si><si><t>Name</t></si><si><t>Joined</t></si><si><t>Score</t></si><si><r><t>ada@</t></r><r><t xml:space="preserve">acme.example</t></r><rPh><t>x</t></rPh></si><si><t>Ada &amp; Co</t></si></sst>',
    ),
    'xl/styles.xml': strToU8(
      '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      options.sheet ??
        '<worksheet><sheetData>' +
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>' +
          '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2" t="s"><v>5</v></c><c r="C2" s="1"><v>46296</v></c><c r="D2"><f>1+1</f><v>2</v></c></row>' +
          '<row r="4"><c r="A4" t="inlineStr"><is><t>bob@acme.example</t></is></c><c r="D4" t="str"><f>HYPERLINK("x")</f><v>=HYPERLINK("x")</v></c></row>' +
          '</sheetData></worksheet>',
    ),
    'xl/worksheets/sheet2.xml': strToU8(
      options.bomb ? `<worksheet>${' '.repeat(options.bomb)}</worksheet>` : '<worksheet><sheetData/></worksheet>',
    ),
  };
  return zipSync(files, { level: 9 });
}

describe('reading CSV files', () => {
  it('reads quoted values, embedded newlines and a byte order mark', async () => {
    const csv =
      '\uFEFFEmail,Name,Notes\r\nada@acme.example,"Lovelace, Ada","line one\nline two"\r\n\r\nbob@acme.example,Bob,\r\n';
    const result = await readSpreadsheet(utf8(csv), 'leads.csv');
    expect(result).toMatchObject({
      kind: 'csv',
      encoding: 'utf-8',
      delimiter: ',',
      headers: ['Email', 'Name', 'Notes'],
    });
    expect(result.rows.map((r) => r.values)).toEqual([
      ['ada@acme.example', 'Lovelace, Ada', 'line one\nline two'],
      ['bob@acme.example', 'Bob', ''],
    ]);
    expect(result.rows.map((r) => r.line)).toEqual([2, 5]);
    expect(result.blankRows).toBe(1);
  });

  it('detects semicolons and tabs', async () => {
    expect(detectDelimiter('a;b;c\n1;2;3\n')).toBe(';');
    expect(detectDelimiter('a\tb\n1\t2\n')).toBe('\t');
    expect(detectDelimiter('"a,b";c;d\n1;2;3')).toBe(';');
    const result = await readSpreadsheet(utf8('Email;Name\nada@acme.example;Ada\n'), 'x.csv');
    expect(result.rows[0]?.values).toEqual(['ada@acme.example', 'Ada']);
    expect(result.notes.join(' ')).toContain('";"');
  });

  it('falls back to Windows-1252 and says so', async () => {
    const bytes = new Uint8Array([...utf8('Email,Name\nj@acme.example,Jos'), 0xe9, 0x0a]);
    const result = await readSpreadsheet(bytes, 'excel.csv');
    expect(result.encoding).toBe('windows-1252');
    expect(result.rows[0]?.values[1]).toBe('José');
    expect(result.notes[0]).toContain('Windows-1252');
  });

  it('reads UTF-16 exports', async () => {
    const text = 'Email\tName\nada@acme.example\tÅda\n';
    const body = new Uint8Array(2 + text.length * 2);
    body[0] = 0xff;
    body[1] = 0xfe;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      body[2 + i * 2] = code & 0xff;
      body[3 + i * 2] = code >> 8;
    }
    const result = await readSpreadsheet(body, 'export.txt');
    expect(result.encoding).toBe('utf-16le');
    expect(result.rows[0]?.values).toEqual(['ada@acme.example', 'Åda']);
  });

  it('keeps short, long and unreadable rows instead of dropping them', async () => {
    const csv = 'Email,Name\nada@acme.example\nbob@acme.example,Bob,extra\n"bad"x,y\ncy@acme.example,Cy\n';
    const result = await readSpreadsheet(utf8(csv), 'x.csv');
    expect(result.rows.map((r) => [r.values.length, r.unreadable])).toEqual([
      [1, false],
      [3, false],
      [2, false],
      [2, false],
    ]);
    // A stray quote is kept as written, so nothing is lost.
    expect(result.rows[2]?.values[0]).toBe('"bad"x');
    expect(result.rows[3]).toMatchObject({ rowNumber: 4, line: 5 });
  });

  it('names blank and repeated headings', async () => {
    const result = await readSpreadsheet(utf8('Email,,Email\na@b.example,1,2\n'), 'x.csv');
    expect(result.headers).toEqual(['Email', 'Column 2', 'Email (2)']);
  });

  it.each([
    ['an empty file', '', 'empty_file'],
    ['only blank lines', '\n\n,,\n', 'empty_file'],
    ['a header without rows', 'Email,Name\n', 'no_data_rows'],
    ['an unclosed quote', 'Email,Name\n"ada@acme.example,Ada\nbob,x\n', 'unclosed_quote'],
  ])('refuses %s with a reason', async (_label, csv, code) => {
    expect((await rejected(readSpreadsheet(utf8(csv), 'x.csv'))).code).toBe(code);
  });

  it('enforces the size, row, column and cell limits', async () => {
    const big = utf8(`Email\n${'a@b.example\n'.repeat(20)}`);
    expect((await rejected(readSpreadsheet(big, 'x.csv', { limits: { maxBytes: 50 } }))).code).toBe('file_too_large');
    expect((await rejected(readSpreadsheet(big, 'x.csv', { limits: { maxRows: 10 } }))).code).toBe('too_many_rows');
    const wide = utf8(`${Array.from({ length: 5 }, (_, i) => `c${String(i)}`).join(',')}\n1,2,3,4,5\n`);
    expect((await rejected(readSpreadsheet(wide, 'x.csv', { limits: { maxColumns: 4 } }))).code).toBe(
      'too_many_columns',
    );
    const long = utf8(`Email,Notes\na@b.example,${'x'.repeat(200)}\n`);
    expect((await rejected(readSpreadsheet(long, 'x.csv', { limits: { maxCellChars: 100 } }))).code).toBe(
      'cell_too_long',
    );
  });

  it('reads a row of many full cells, as a lead export with long imported notes produces', async () => {
    const cells = Array.from({ length: 8 }, () => 'n'.repeat(19_999));
    const result = await readSpreadsheet(utf8(`a,b,c,d,e,f,g,h\n${cells.join(',')}\n1,2,3,4,5,6,7,8\n`), 'x.csv');
    expect(result.rows.map((r) => r.unreadable)).toEqual([false, false]);
    expect(result.rows[0]?.values).toEqual(cells);
  });

  it('refuses binary files, old workbooks and other types', async () => {
    expect((await rejected(readSpreadsheet(new Uint8Array([1, 0, 2, 3]), 'x.csv'))).code).toBe('binary_file');
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0]);
    expect((await rejected(readSpreadsheet(ole, 'x.xlsx'))).code).toBe('unsupported_workbook');
    expect((await rejected(readSpreadsheet(utf8('x'), 'x.xls'))).code).toBe('unsupported_workbook');
    expect((await rejected(readSpreadsheet(utf8('x'), 'macro.xlsm'))).code).toBe('unsupported_workbook');
    expect((await rejected(readSpreadsheet(utf8('x'), 'x.pdf'))).code).toBe('unsupported_type');
    expect((await rejected(readSpreadsheet(utf8('Email\nx'), 'fake.xlsx'))).code).toBe('not_xlsx');
  });

  it('keeps formula-like text as text', async () => {
    const result = await readSpreadsheet(utf8('Email,Name\nada@acme.example,=HYPERLINK("http://x")\n'), 'x.csv');
    expect(result.rows[0]?.values[1]).toBe('=HYPERLINK("http://x")');
  });

  it('cleans file names', () => {
    expect(safeFileName('C:\\Users\\x\\leads\u202E.csv')).toBe('leads.csv');
    expect(safeFileName('')).toBe('upload');
  });
});

describe('reading XLSX workbooks', () => {
  it('reads shared and inline strings, numbers, dates and cached formula values', async () => {
    const result = await readSpreadsheet(workbook(), 'leads.xlsx');
    expect(result).toMatchObject({ kind: 'xlsx', sheetName: 'Leads', headers: ['Email', 'Name', 'Joined', 'Score'] });
    expect(result.rows.map((r) => [r.line, r.values])).toEqual([
      [2, ['ada@acme.example', 'Ada & Co', '2026-10-01', '2']],
      [4, ['bob@acme.example', '', '', '=HYPERLINK("x")']],
    ]);
  });

  it('opens the first visible sheet, says which, and can open another by name', async () => {
    const result = await readSpreadsheet(workbook({ extraSheet: true }), 'leads.xlsx');
    expect(result.sheetName).toBe('Leads');
    expect(result.sheetNames).toEqual(['Hidden', 'Leads']);
    expect(result.notes[0]).toContain('2 sheets');
    const missing = await rejected(readSpreadsheet(workbook(), 'leads.xlsx', { sheet: 'Nope' }));
    expect(missing.code).toBe('sheet_not_found');
  });

  it('stops a workbook that expands too far', async () => {
    const bomb = workbook({ bomb: 3_000_000 });
    expect(bomb.length).toBeLessThan(100_000);
    const error = await rejected(readSpreadsheet(bomb, 'bomb.xlsx', { limits: { maxExpandedBytes: 1_000_000 } }));
    expect(error.code).toBe('xlsx_too_large');
  });

  it('refuses a damaged workbook', async () => {
    const broken = workbook().slice(0, 200);
    expect(['xlsx_unreadable']).toContain((await rejected(readSpreadsheet(broken, 'x.xlsx'))).code);
  });

  // Review findings: hostile sheets must be refused or read in bounded time and memory.
  const sheetOf = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
  const header = '<row r="1"><c r="A1" t="inlineStr"><is><t>Email</t></is></c></row>';

  it('ignores formatted empty cells far to the right and counts empty rows instead of keeping them', async () => {
    const rows = `${header}<row r="2"><c r="A2" t="inlineStr"><is><t>a@b.example</t></is></c></row>${'<row><c r="XFD9" s="1"/></row>'.repeat(50_000)}`;
    const started = performance.now();
    const result = await readSpreadsheet(workbook({ sheet: sheetOf(rows) }), 'wide.xlsx');
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result.headers).toEqual(['Email']);
    expect(result.rows.map((r) => r.values)).toEqual([['a@b.example']]);
    expect(result.blankRows).toBe(50_000);
  });

  it('refuses a value past the column limit and too many rows while reading', async () => {
    const far = `${header}<row r="2"><c r="XFD2" t="inlineStr"><is><t>x</t></is></c></row>`;
    expect((await rejected(readSpreadsheet(workbook({ sheet: sheetOf(far) }), 'far.xlsx'))).code).toBe(
      'too_many_columns',
    );
    const many = header + '<row><c t="inlineStr"><is><t>a@b.example</t></is></c></row>'.repeat(30);
    const error = await rejected(
      readSpreadsheet(workbook({ sheet: sheetOf(many) }), 'many.xlsx', { limits: { maxRows: 20 } }),
    );
    expect(error.code).toBe('too_many_rows');
  });

  it('reads unclosed tags in linear time', async () => {
    const started = performance.now();
    const result = await rejected(
      readSpreadsheet(workbook({ sheet: `<worksheet><sheetData>${'<row>'.repeat(200_000)}` }), 'open.xlsx'),
    );
    expect(result.code).toBe('empty_file');
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('turns impossible character references into a replacement character, not a failure', async () => {
    const rows = `${header}<row r="2"><c r="A2" t="inlineStr"><is><t>a&#x110000;b&#0;c</t></is></c></row>`;
    const result = await readSpreadsheet(workbook({ sheet: sheetOf(rows) }), 'chars.xlsx');
    expect(result.rows[0]?.values).toEqual(['a\uFFFDb\uFFFDc']);
  });

  it('decodes XML entities and Excel escapes', () => {
    expect(decodeXml('a &lt;b&gt; &#233; &#x4E2D; _x000D_')).toBe('a <b> é 中 \r');
    expect(serialToDate(46296, false)).toBe('2026-10-01');
    expect(serialToDate(46296.5, false)).toBe('2026-10-01 12:00');
  });
});

describe('hostile CSV content', () => {
  it('refuses a line with far too many values before holding them all', async () => {
    const line = ','.repeat(2_000_000);
    const error = await rejected(readSpreadsheet(utf8(`Email,Name\n${line}\n`), 'commas.csv'));
    expect(error.code).toBe('too_many_columns');
  });

  it('removes NUL characters and repairs lone surrogates so the database can store every value', async () => {
    const padding = 'x'.repeat(9_000);
    const result = await readSpreadsheet(
      utf8(`Email,Notes\na@b.example,${padding}\nc@d.example,n\u0000ul\uD800\n`),
      'nul.csv',
    );
    expect(result.rows[1]?.values).toEqual(['c@d.example', 'nul\uFFFD']);
  });
});
