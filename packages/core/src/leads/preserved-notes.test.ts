import { describe, expect, it } from 'vitest';
import { suggestMapping, validateMapping } from './mapping.ts';
import {
  ADDITIONAL_NOTES_CELL_MAX,
  additionalNotesCells,
  preservedNotes,
  splitAdditionalNotes,
} from './preserved-notes.ts';
import { readRow } from './rows.ts';

describe('preserved imported notes', () => {
  it('splits long text into cells without loss and without halving a surrogate pair', () => {
    const texts = [`${'a'.repeat(ADDITIONAL_NOTES_CELL_MAX - 1)}😀 tail`, 'second\nline'];
    const cells = additionalNotesCells(texts);
    expect(cells.length).toBe(2);
    for (const cell of cells) {
      expect(cell.length).toBeLessThanOrEqual(ADDITIONAL_NOTES_CELL_MAX);
      expect(cell.isWellFormed()).toBe(true);
    }
    expect(splitAdditionalNotes(cells)).toEqual(texts);
    expect(additionalNotesCells([])).toEqual([]);
  });

  it('lists each distinct note once, leaving out what the Notes field holds and other kept columns', () => {
    const sources: { id: number; retained: Record<string, string> }[] = [
      { id: 1, retained: { 'Note not appended': 'call in March', Department: 'Ops' } },
      { id: 2, retained: { 'Full imported note': 'call in March', 'Additional imported note': 'already there' } },
    ];
    expect(preservedNotes('already there', sources)).toEqual([{ text: 'call in March', source: sources[0] }]);
  });

  it('keeps separate columns as separate notes; only a full cell continues into the next', () => {
    expect(splitAdditionalNotes(['called Monday', '', 'sent pricing'])).toEqual(['called Monday', 'sent pricing']);
    const long = 'b'.repeat(ADDITIONAL_NOTES_CELL_MAX + 5);
    expect(splitAdditionalNotes(additionalNotesCells([long]))).toEqual([long]);
  });

  it('keeps the whole note separately only from one character over the Notes limit', () => {
    const headers = ['Email', 'Notes'];
    const read = (length: number) =>
      readRow(['ada@acme.test', 'n'.repeat(length)], headers, suggestMapping(headers)).retained;
    expect(read(10_000)).toEqual({});
    expect(read(10_001)).toEqual({ 'Full imported note': 'n'.repeat(10_001) });
  });

  it('reads all the numbered columns of an export back into one field', () => {
    const headers = ['Email', 'Additional imported notes', 'Additional imported notes (2)'];
    const mapping = suggestMapping(headers);
    expect(mapping.map((m) => m.target)).toEqual(['email', 'additionalNotes', 'additionalNotes']);
    expect(validateMapping(mapping, headers.length)).toEqual([]);
  });
});
