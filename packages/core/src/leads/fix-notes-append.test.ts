import { describe, expect, it } from 'vitest';
import type { ColumnMapping } from './mapping.ts';
import { planMerge, recordFromCandidate } from './merge.ts';
import { planImport, readStagedRows, type ExistingLead, type PlanOptions } from './plan.ts';
import { NOTE_NOT_APPENDED_LABEL } from './preserved-notes.ts';
import { readRow } from './rows.ts';

const headers = ['Email', 'Notes'];
const mapping: ColumnMapping[] = [{ target: 'email' }, { target: 'notes' }];
const options: PlanOptions = { headers, mapping, retainUnmapped: false, policy: {} };
const candidate = (note: string) => readRow(['ada@acme.test', note], headers, mapping);

function plan(oldNote: string | null, ...incoming: string[]) {
  const lead: ExistingLead = {
    id: 'l1',
    key: 'ada@acme.test',
    record: recordFromCandidate(candidate(oldNote ?? '')),
    archived: false,
    deleted: false,
    tagKeys: new Set(),
    stage: null,
    listKeys: new Set(),
  };
  const rows = incoming.map((note, i) => ({ rowNumber: i + 1, values: ['ada@acme.test', note] }));
  return planImport(
    rows,
    readStagedRows(rows, options),
    {
      existing: oldNote === null ? new Map() : new Map([[lead.key, lead]]),
      suppressed: new Set(),
      linkedin: new Map(),
      stages: new Map(),
      lists: new Map(),
    },
    options,
  );
}

describe('appending an imported note', () => {
  // 10,000 characters is the limit; the separator takes two.
  it('appends a note that fills the limit exactly', () => {
    const merge = planMerge(recordFromCandidate(candidate('x'.repeat(9_990))), candidate('y'.repeat(8)));
    expect(merge).toMatchObject({ notesAppended: true, notesNotAppended: null });
    expect(merge.values.notes).toHaveLength(10_000);
  });

  it.each([
    ['partly fits', 'x'.repeat(9_990)],
    ['nothing fits', 'x'.repeat(10_000)],
  ])('leaves the notes unchanged and reports it when the new one %s', (_, old) => {
    const merge = planMerge(recordFromCandidate(candidate(old)), candidate('y'.repeat(9)));
    expect(merge).toMatchObject({ notesAppended: false, notesNotAppended: 'y'.repeat(9), changed: false });
    expect(merge.values.notes).toBeUndefined();

    const result = plan(old, 'y'.repeat(9));
    expect(result.leads.get('ada@acme.test')?.record.values.notes).toBe(old);
    expect(result.rows[0]).toMatchObject({ outcome: 'unchanged', flags: ['notes_not_appended'] });
    expect(result.rows[0]?.candidate?.retained).toEqual({ [NOTE_NOT_APPENDED_LABEL]: 'y'.repeat(9) });
    expect(result.counts.flags.notes_not_appended).toBe(1);
    expect(result.skipped).toEqual([{ field: 'notes', count: 1 }]);
  });

  it('reports a repeated row of a new lead whose note does not fit', () => {
    const result = plan(null, 'x'.repeat(9_999), 'call in March');
    expect(result.rows[1]).toMatchObject({ outcome: 'repeat', flags: ['notes_not_appended'] });
    expect(result.rows[1]?.candidate?.retained).toEqual({ [NOTE_NOT_APPENDED_LABEL]: 'call in March' });
    expect(result.rows[0]?.candidate?.retained).toEqual({});
  });
});
