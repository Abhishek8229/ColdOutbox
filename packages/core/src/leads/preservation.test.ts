import { describe, expect, it } from 'vitest';
import { MAX_CUSTOM_FIELDS, MAX_CUSTOM_TOTAL, MAX_CUSTOM_VALUE } from './fields.ts';
import {
  ambiguousRememberedColumns,
  MAPPING_TARGETS_VERSION,
  suggestMapping,
  summarizeMapping,
  validateMapping,
  type ColumnMapping,
} from './mapping.ts';
import { planMerge, recordFromCandidate } from './merge.ts';
import { planImport, readStagedRows, type ExistingLead, type PlanOptions } from './plan.ts';
import { readRow } from './rows.ts';

/** The 34 headings of the legacy tracker export (synthetic fixture shape, PRD section 6). */
const LEGACY = [
  'ID',
  'Name',
  'Job Title',
  'Company',
  'Email',
  'Email Verification Status',
  'LinkedIn',
  'Website',
  'Category',
  'Mailed',
  'Follow Up',
  'Interested',
  'Not Interested',
  'First Name',
  'Last Name',
  'Company Domain',
  'Company Size',
  'Industry',
  'Country',
  'City',
  'Technical Area',
  'Hiring Signal',
  'Source',
  'Status',
  'Outcome',
  'Priority',
  'Email Sent Date',
  'Last Contact Date',
  'Next Followup Date',
  'Followup Count',
  'Notes',
  'Archived',
  'Created At',
  'Updated At',
];

const mappingOf = (headers: string[], samples: string[][] = []): ColumnMapping[] =>
  suggestMapping(headers, samples).map((s) =>
    s.target === 'custom' ? { target: s.target, customLabel: s.customLabel ?? '' } : { target: s.target },
  );

describe('Extra Information by default', () => {
  it('maps the 34-column file: 32 standard, 2 Extra Information, nothing discarded', () => {
    const mapping = mappingOf(LEGACY);
    expect(summarizeMapping(mapping)).toEqual({ columns: 34, standard: 16, history: 16, extra: 2, discarded: 0 });
    expect(mapping[LEGACY.indexOf('Technical Area')]).toEqual({ target: 'custom', customLabel: 'Technical Area' });
    expect(mapping[LEGACY.indexOf('Hiring Signal')]).toEqual({ target: 'custom', customLabel: 'Hiring Signal' });
    expect(validateMapping(mapping, LEGACY.length)).toEqual([]);
  });

  it('keeps arbitrary supplier columns, with unique labels that ignore case', () => {
    const s = suggestMapping(['Email', 'Technologies Used', 'Department', 'department', 'Seniority']);
    expect(s.map((x) => [x.target, x.customLabel])).toEqual([
      ['email', undefined],
      ['custom', 'Technologies Used'],
      ['custom', 'Department'],
      ['custom', 'department (2)'],
      ['custom', 'Seniority'],
    ]);
  });

  it('keeps a competing column instead of merging it into the field already filled', () => {
    const s = suggestMapping(['Email', 'Title', 'Headline']);
    expect(s[1]?.target).toBe('title');
    expect(s[2]).toMatchObject({ target: 'custom', customLabel: 'Headline' });
  });

  it('reads a Status column of check results as the supplier result, not outreach history', () => {
    const rows = [
      ['a@x.example', 'Valid'],
      ['b@x.example', 'Invalid'],
      ['c@x.example', 'Catch-all'],
      ['d@x.example', 'Valid'],
    ];
    expect(suggestMapping(['Email', 'Status'], rows)[1]?.target).toBe('supplierVerification');
    const history = [
      ['a@x.example', 'Sent'],
      ['b@x.example', 'Replied'],
      ['c@x.example', 'Not interested'],
    ];
    expect(suggestMapping(['Email', 'Status'], history)[1]?.target).toBe('history.status');
    // With a separate supplier column, a check-like Status becomes Extra Information, never history.
    expect(
      suggestMapping(
        ['Email', 'Email Status', 'Status'],
        rows.map((r) => [r[0] ?? '', 'Valid', r[1] ?? '']),
      )[2]?.target,
    ).toBe('custom');
  });

  it('allows up to 100 Extra Information fields per import', () => {
    const headers = ['Email', ...Array.from({ length: MAX_CUSTOM_FIELDS + 1 }, (_, i) => `Extra ${String(i)}`)];
    const mapping = mappingOf(headers);
    expect(validateMapping(mapping, headers.length)).toEqual([{ code: 'too_many_custom' }]);
    expect(validateMapping(mapping.slice(0, 101), 101)).toEqual([]);
  });
});

describe('remembered mappings from before Extra Information', () => {
  it('lists old automatic leave-outs for review and trusts version 3 choices', () => {
    const headers = ['Email', 'Technical Area', 'Notes'];
    const old: ColumnMapping[] = [{ target: 'email' }, { target: 'ignore' }, { target: 'notes' }];
    expect(ambiguousRememberedColumns(old, headers, 2)).toEqual([1]);
    expect(ambiguousRememberedColumns(old, headers, MAPPING_TARGETS_VERSION)).toEqual([]);
  });
});

describe('nothing is lost silently', () => {
  const headers = ['Email', 'Priority', 'Bio', 'Source', 'Dropped'];
  const mapping: ColumnMapping[] = [
    { target: 'email' },
    { target: 'priority' },
    { target: 'custom', customLabel: 'Bio' },
    { target: 'source' },
    { target: 'ignore' },
  ];
  it('keeps an unrecognised priority as written and flags it', () => {
    const c = readRow(['a@x.example', 'Tier 2', '', '', ''], headers, mapping);
    expect(c.priority).toBeNull();
    expect(c.priorityRaw).toBe('Tier 2');
    expect(c.warnings).toContain('priority_unrecognised');
  });
  it('warns before shortening Extra Information, kept columns and sources', () => {
    const long = 'x'.repeat(MAX_CUSTOM_VALUE + 10);
    const c = readRow(['a@x.example', '', long, 's'.repeat(90), long], headers, mapping, { retainUnmapped: true });
    expect(c.custom.Bio).toHaveLength(MAX_CUSTOM_VALUE);
    expect(c.warnings).toEqual(
      expect.arrayContaining(['truncated:custom:Bio', 'truncated:source', 'truncated:Dropped']),
    );
  });
  it('keeps multi-line and non-Latin text intact', () => {
    const value = 'Zürich · 東京\nBackend & data, “quoted”';
    const c = readRow(['a@x.example', '', value, '', ''], headers, mapping);
    expect(c.custom.Bio).toBe(value);
  });
  it('stops at the per-lead size limit and says so', () => {
    const h = ['Email', ...Array.from({ length: 30 }, (_, i) => `F${String(i)}`)];
    const m: ColumnMapping[] = [
      { target: 'email' },
      ...h.slice(1).map((l) => ({ target: 'custom' as const, customLabel: l })),
    ];
    const c = readRow(['a@x.example', ...h.slice(1).map(() => 'v'.repeat(MAX_CUSTOM_VALUE))], h, m);
    expect(Object.keys(c.custom).length).toBeLessThan(30);
    expect(Object.entries(c.custom).reduce((n, [k, v]) => n + k.length + v.length, 0)).toBeLessThanOrEqual(
      MAX_CUSTOM_TOTAL,
    );
    expect(c.warnings).toContain('extra_too_large');
  });
});

describe('merging and reimporting', () => {
  const headers = ['Email', 'Title', 'Technical Area'];
  const mapping: ColumnMapping[] = [
    { target: 'email' },
    { target: 'title' },
    { target: 'custom', customLabel: 'technical area' },
  ];
  const options: PlanOptions = { headers, mapping, retainUnmapped: false, policy: {} };
  const existing = (custom: Record<string, string>, deleted = false): ExistingLead => {
    const c = readRow(['old@x.example', 'Engineer', ''], headers, mapping);
    return {
      id: '00000000-0000-4000-8000-000000000001',
      key: 'old@x.example',
      record: { ...recordFromCandidate(c), custom },
      archived: deleted,
      deleted,
      tagKeys: new Set(),
      stage: null,
      listKeys: new Set(),
    };
  };
  const plan = (rows: string[][], lead: ExistingLead) => {
    const staged = rows.map((values, i) => ({ rowNumber: i + 1, values }));
    const candidates = readStagedRows(staged, options);
    return planImport(
      staged,
      candidates,
      {
        existing: new Map([[lead.key, lead]]),
        suppressed: new Set(),
        linkedin: new Map(),
        stages: new Map(),
        lists: new Map(),
      },
      options,
    );
  };

  it('fills a missing extra field under the label the lead already has, ignoring case', () => {
    const lead = existing({ 'Technical Area': '' });
    const p = plan([['old@x.example', 'Engineer', 'Cloud']], lead);
    expect(p.leads.get('old@x.example')?.record.custom).toEqual({ 'Technical Area': 'Cloud' });
    expect(p.counts.updated).toBe(1);
  });

  it('keeps a hand-edited value on conflict unless replacing is chosen, and reports it', () => {
    const lead = existing({ 'Technical Area': 'Edited by hand' });
    const p = plan([['old@x.example', 'Senior Engineer', 'Cloud']], lead);
    const planned = p.leads.get('old@x.example');
    expect(planned?.record.custom['Technical Area']).toBe('Edited by hand');
    expect(planned?.record.values.title).toBe('Engineer');
    expect(p.conflicts.map((c) => c.field).sort()).toEqual(['custom:Technical Area', 'title']);
  });

  it('never blanks a value and reports differences between repeated rows', () => {
    const lead = existing({});
    const p = plan(
      [
        ['new@x.example', 'Analyst', 'Data'],
        ['new@x.example', 'Manager', ''],
      ],
      lead,
    );
    expect(p.leads.get('new@x.example')?.record.values.title).toBe('Analyst');
    expect(p.repeatConflicts).toEqual([
      expect.objectContaining({
        field: 'title',
        count: 1,
        samples: [expect.objectContaining({ existing: 'Analyst', incoming: 'Manager' })],
      }),
    ]);
    expect(p.rows[1]?.flags).toContain('repeat_conflict');
  });

  it('never changes or duplicates a lead in the Recycle Bin, but keeps a recorded refusal', () => {
    const lead = existing({}, true);
    const refusing: PlanOptions = {
      ...options,
      headers: [...headers, 'Not Interested'],
      mapping: [...mapping, { target: 'history.notInterested' }],
    };
    const staged = [{ rowNumber: 1, values: ['old@x.example', 'CEO', 'Cloud', 'yes'] }];
    const p = planImport(
      staged,
      readStagedRows(staged, refusing),
      {
        existing: new Map([[lead.key, lead]]),
        suppressed: new Set(),
        linkedin: new Map(),
        stages: new Map(),
        lists: new Map(),
      },
      refusing,
    );
    const planned = p.leads.get('old@x.example');
    expect(planned).toMatchObject({ deleted: true, changed: false, refusal: true, existingId: lead.id });
    expect(planned?.record.values.title).toBe('Engineer');
    expect(p.counts).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    expect(p.rows[0]?.flags).toContain('deleted_lead');
  });

  it('reports Extra Information left out at a lead’s limit', () => {
    const full = Object.fromEntries(Array.from({ length: MAX_CUSTOM_FIELDS }, (_, i) => [`F${String(i)}`, 'v']));
    const lead = existing(full);
    const merge = planMerge(lead.record, readRow(['old@x.example', '', 'Cloud'], headers, mapping));
    expect(merge.skipped).toEqual(['custom:technical area']);
    expect(merge.changed).toBe(false);
  });
});
