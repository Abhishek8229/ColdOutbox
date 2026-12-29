/**
 * Imported note text that did not fit a field. It is kept, whole, with the row
 * it came from (the source record's retained columns) and read back from there
 * as the lead's "Additional imported notes": on the lead and in the export. It
 * therefore goes wherever the lead goes, including deletion.
 */

export const NOTE_NOT_APPENDED_LABEL = 'Note not appended';
export const FULL_NOTE_LABEL = 'Full imported note';
export const ADDITIONAL_NOTE_LABEL = 'Additional imported note';

/** Matches the retained names above and their variants. Also used as a PostgreSQL regular expression. */
export const PRESERVED_NOTE_KEY_PATTERN = `^(${[NOTE_NOT_APPENDED_LABEL, FULL_NOTE_LABEL, ADDITIONAL_NOTE_LABEL].join('|')})`;
const PRESERVED_NOTE_KEY = new RegExp(PRESERVED_NOTE_KEY_PATTERN);

export const isPreservedNoteKey = (key: string): boolean => PRESERVED_NOTE_KEY.test(key);

/** Add a note to a row's retained values under `label`, never over a value already there. */
export function keepPreservedNote(
  retained: Readonly<Record<string, string>>,
  label: string,
  text: string,
): Record<string, string> {
  let key = label;
  while (key in retained) key += ' (new)';
  return { ...retained, [key]: text };
}

/**
 * The preserved notes of one lead, oldest first: each distinct text once, and
 * none that the Notes field already contains (the same rule appending uses).
 */
export function preservedNotes<S extends { retained: Readonly<Record<string, string>> }>(
  notes: string | null,
  sources: readonly S[],
): { text: string; source: S }[] {
  const found = new Map<string, S>();
  for (const source of sources) {
    for (const [key, text] of Object.entries(source.retained)) {
      if (isPreservedNoteKey(key) && !found.has(text) && !(notes ?? '').includes(text)) found.set(text, source);
    }
  }
  return [...found].map(([text, source]) => ({ text, source }));
}

export const ADDITIONAL_NOTES_HEADER = 'Additional imported notes';
export const additionalNotesHeader = (column: number): string =>
  column === 0 ? ADDITIONAL_NOTES_HEADER : `${ADDITIONAL_NOTES_HEADER} (${String(column + 1)})`;

const SEPARATOR = '\n\n----- Next imported note -----\n\n';

/**
 * Characters per exported cell. Below the importer's 20,000 limit (and so
 * Excel's 32,767), with room for the apostrophe that guards a formula.
 */
export const ADDITIONAL_NOTES_CELL_MAX = 19_999;

/** The export cells for a lead's preserved notes: all of them, split over as many cells as they need. */
export function additionalNotesCells(texts: readonly string[]): string[] {
  const joined = texts.join(SEPARATOR);
  const cells: string[] = [];
  for (let start = 0; start < joined.length;) {
    let end = Math.min(start + ADDITIONAL_NOTES_CELL_MAX, joined.length);
    // Never between the two halves of a surrogate pair.
    const last = joined.charCodeAt(end - 1);
    if (end < joined.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    cells.push(joined.slice(start, end));
    start = end;
  }
  return cells;
}

/**
 * The notes back from mapped cells, given in column order. A full cell continues into the next one (that is
 * how the export splits long text); any other cell ends its note, so separate columns are never run together.
 */
export function splitAdditionalNotes(cells: readonly string[]): string[] {
  let joined = '';
  let full = false;
  for (const cell of cells) {
    if (cell === '') continue;
    joined += joined === '' || full ? cell : SEPARATOR + cell;
    // One short of the limit when the cut moved back to keep a surrogate pair whole.
    full = cell.length >= ADDITIONAL_NOTES_CELL_MAX - 1;
  }
  return joined.split(SEPARATOR);
}
