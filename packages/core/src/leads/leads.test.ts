import { describe, expect, it } from 'vitest';
import {
  DISPOSABLE_LIST_VERSION,
  FOLLOW_UP_CHOICES,
  NO_PRIOR_OUTREACH,
  assessQuality,
  canStartStep,
  classifyDomain,
  isDomainProblem,
  checkStepOrder,
  classifySupplierResult,
  cleanText,
  csvLine,
  headerKey,
  hostFromInput,
  isReservedDomain,
  isSharedMailbox,
  linkedinKey,
  lookupKeys,
  maxEmailsPerContact,
  mergePriorOutreach,
  parseDateOnly,
  parseEmail,
  parsePriority,
  planImport,
  planMerge,
  plannedMessageCeiling,
  readPriorOutreach,
  readRow,
  readStagedRows,
  recordFromCandidate,
  registrableDomain,
  safeCell,
  splitLists,
  splitTags,
  stepsFor,
  suggestMapping,
  toAsciiDomain,
  toCsv,
  unguardCell,
  validateMapping,
  type ColumnMapping,
  type ExistingLead,
  type PlanOptions,
} from './index.ts';

describe('email format (1.18)', () => {
  it.each([
    ['  Ada.Lovelace+jobs@Example.COM ', 'Ada.Lovelace+jobs@example.com', 'ada.lovelace+jobs@example.com'],
    ['mailto:a@b.example', 'a@b.example', 'a@b.example'],
    ['<x@y.example>', 'x@y.example', 'x@y.example'],
    ['josé@bücher.example', 'josé@xn--bcher-kva.example', 'josé@xn--bcher-kva.example'],
    ['a\u200B@b.example', 'a@b.example', 'a@b.example'],
  ])('accepts %j', (raw, email, key) => {
    const parsed = parseEmail(raw);
    expect(parsed).toMatchObject({ ok: true, email, key });
  });

  it('keeps dots and plus tags in the key, so different mailboxes stay different', () => {
    const a = parseEmail('first.last@mail.example');
    const b = parseEmail('firstlast@mail.example');
    const c = parseEmail('first.last+x@mail.example');
    expect(new Set([a, b, c].map((p) => (p.ok ? p.key : '')))).toHaveProperty('size', 3);
  });

  it.each([
    ['', 'missing'],
    ['N/A', 'missing'],
    ['Ada <ada@x.example>', 'has_name'],
    ['a@x.example; b@x.example', 'several_addresses'],
    ['ada lovelace@x.example', 'has_spaces'],
    ['ada.example.com', 'no_at'],
    ['a@b@c.example', 'several_at'],
    ['@x.example', 'local_missing'],
    ['ada@', 'domain_missing'],
    [`${'a'.repeat(65)}@x.example`, 'local_too_long'],
    ['ad"a@x.example', 'local_characters'],
    ['.ada@x.example', 'local_dots'],
    ['ad..a@x.example', 'local_dots'],
    ['ada@localhost', 'domain_invalid'],
    ['ada@127.0.0.1', 'domain_invalid'],
    ['ada@-bad.example', 'domain_invalid'],
    ['ada@x.123', 'domain_invalid'],
    ['ada@x_y.example', 'domain_invalid'],
  ])('flags %j as %s with a reason', (raw, problem) => {
    expect(parseEmail(raw)).toMatchObject({ ok: false, problem });
  });
});

describe('domains', () => {
  it('converts international names and refuses non-hosts', () => {
    expect(toAsciiDomain('Bücher.Example')).toBe('xn--bcher-kva.example');
    expect(toAsciiDomain('a b.example')).toBeNull();
    expect(toAsciiDomain('[::1]')).toBeNull();
  });
  it('reads hosts from websites as people type them', () => {
    expect(hostFromInput('https://www.Acme.example/careers?x=1')).toBe('acme.example');
    expect(hostFromInput('acme.example')).toBe('acme.example');
    expect(hostFromInput('not a domain')).toBeNull();
  });
  it('uses the public suffix list for registrable domains', () => {
    expect(registrableDomain('jobs.acme.co.uk')).toBe('acme.co.uk');
    expect(registrableDomain('eu.mail.acme.com')).toBe('acme.com');
  });
  it('recognises reserved test names so they are never looked up', () => {
    expect(isReservedDomain('acme.example')).toBe(true);
    expect(isReservedDomain('sub.example.com')).toBe(true);
    expect(isReservedDomain('acme.com')).toBe(false);
    // Internal and non-public names are never looked up (review finding: internal DNS probing).
    for (const name of [
      'metadata.google.internal',
      'ip-10-0-0-5.ec2.internal',
      'db.prod.corp',
      'x.home.arpa',
      'a.onion',
      'a.b',
      'nas.lan',
    ])
      expect(isReservedDomain(name), name).toBe(true);
    expect(isReservedDomain('acme.co.uk')).toBe(false);
    expect(isReservedDomain('xn--80ak6aa92e.com')).toBe(false);
  });
});

describe('quality checks (1.21, 1.22, 1.25)', () => {
  it('marks shared mailboxes for attention without making them invalid', () => {
    expect(isSharedMailbox('careers')).toBe(true);
    expect(isSharedMailbox('Jobs.India')).toBe(true);
    expect(isSharedMailbox('ada')).toBe(false);
    expect(isSharedMailbox('information')).toBe(false);
    expect(parseEmail('careers@acme.example').ok).toBe(true);
  });
  it('flags disposable services and names the list version', () => {
    const q = assessQuality({ localPart: 'x', emailDomain: 'mailinator.com', companyDomain: null, website: null });
    expect(q).toMatchObject({ disposable: true, disposableList: DISPOSABLE_LIST_VERSION });
  });
  it('compares registrable domains and keeps both when they differ', () => {
    const base = { localPart: 'ada', website: null };
    expect(assessQuality({ ...base, emailDomain: 'eu.acme.example', companyDomain: 'acme.example' }).companyMatch).toBe(
      'match',
    );
    expect(assessQuality({ ...base, emailDomain: 'acme.example', companyDomain: 'other.example' }).companyMatch).toBe(
      'mismatch',
    );
    expect(assessQuality({ ...base, emailDomain: 'gmail.com', companyDomain: 'acme.example' }).companyMatch).toBe(
      'personal',
    );
    expect(assessQuality({ ...base, emailDomain: 'acme.example', companyDomain: null }).companyMatch).toBe('unknown');
    expect(
      assessQuality({
        localPart: 'a',
        emailDomain: 'acme.example',
        companyDomain: null,
        website: 'https://www.acme.example/',
      }).companyMatch,
    ).toBe('match');
  });
});

describe('supplier verification (1.23, 1.24)', () => {
  it.each([
    ['VALID', 'valid'],
    ['good', 'valid'],
    ['Verifying', 'pending'],
    ['catch_all', 'risky'],
    ['INVALID', 'invalid'],
    ['', 'none'],
    ['#N/A', 'none'],
    ['MX_VALID', 'unknown'],
    ['found', 'unknown'],
  ])('classifies %j as %s', (label, cls) => {
    expect(classifySupplierResult(label)).toBe(cls);
  });
  it('reads unambiguous dates and refuses guesses', () => {
    expect(parseDateOnly('2026-10-02')).toBe('2026-10-02');
    expect(parseDateOnly('2026-10-02T09:15:00Z')).toBe('2026-10-02');
    expect(parseDateOnly('25/10/2026')).toBe('2026-10-25');
    expect(parseDateOnly('10/25/2026')).toBe('2026-10-25');
    expect(parseDateOnly('03/04/2026')).toBeNull();
    expect(parseDateOnly('2026-02-30')).toBeNull();
    expect(parseDateOnly('soon')).toBeNull();
  });
});

describe('follow-up options', () => {
  it('offers zero, one or two follow-ups with at most three emails', () => {
    expect(FOLLOW_UP_CHOICES).toEqual([0, 1, 2]);
    expect(stepsFor(0)).toEqual(['initial']);
    expect(stepsFor(2)).toEqual(['initial', 'follow_up_1', 'follow_up_2']);
    expect(maxEmailsPerContact(2)).toBe(3);
    expect(plannedMessageCeiling(12_000, 2)).toBe(36_000);
    expect(plannedMessageCeiling(12_000, 1)).toBe(24_000);
  });
  it('never lets Follow-up 2 start before Follow-up 1 was sent', () => {
    expect(canStartStep('follow_up_2', 2, { initial: 'sent', follow_up_1: 'planned' })).toEqual({
      ok: false,
      reason: 'previous_not_sent',
    });
    expect(canStartStep('follow_up_2', 2, { initial: 'sent', follow_up_1: 'uncertain' }).ok).toBe(false);
    expect(canStartStep('follow_up_2', 2, { initial: 'sent', follow_up_1: 'sent' })).toEqual({ ok: true });
    expect(canStartStep('follow_up_2', 1, { initial: 'sent', follow_up_1: 'sent' })).toEqual({
      ok: false,
      reason: 'not_in_plan',
    });
    expect(canStartStep('follow_up_1', 1, { initial: 'held' }).ok).toBe(false);
  });
  it('checks recorded history is in step order', () => {
    expect(checkStepOrder({}, { follow_up_2: true })).toBe('later_step_without_earlier');
    expect(checkStepOrder({ initial: '2026-10-05', follow_up_1: '2026-10-01' }, {})).toBe('later_step_dated_earlier');
    expect(checkStepOrder({ initial: '2026-10-01', follow_up_1: '2026-10-05', follow_up_2: '2026-10-09' }, {})).toBe(
      'ok',
    );
  });
});

describe('imported outreach history', () => {
  it('keeps initial, Follow-up 1 and Follow-up 2 separately', () => {
    const p = readPriorOutreach({
      'history.mailed': 'Yes',
      'history.followUp1': 'yes',
      'history.followUp2': 'yes',
      'history.initialDate': '2026-10-01',
      'history.followUp1Date': '2026-10-05',
      'history.followUp2Date': '2026-10-10',
    });
    expect(p).toMatchObject({
      state: 'contacted',
      emailsSent: 3,
      initialOn: '2026-10-01',
      followUp1On: '2026-10-05',
      followUp2On: '2026-10-10',
      problems: [],
    });
  });
  it('holds a Follow-up 2 recorded without Follow-up 1 for review', () => {
    const p = readPriorOutreach({ 'history.mailed': 'yes', 'history.followUp2': 'yes' });
    expect(p.problems).toContain('later_step_without_earlier');
    expect(p.emailsSent).toBeNull();
    expect(p.state).toBe('contacted');
  });
  it('treats a refusal as the strongest state', () => {
    expect(readPriorOutreach({ 'history.notInterested': 'TRUE' }).state).toBe('not_interested');
    expect(readPriorOutreach({ 'history.outcome': 'DO NOT CONTACT' }).state).toBe('not_interested');
    expect(readPriorOutreach({ 'history.status': 'REPLIED' }).state).toBe('replied');
    expect(readPriorOutreach({ 'history.status': 'NEW', 'history.outcome': 'NONE' }).state).toBe('none');
    expect(readPriorOutreach({ 'history.mailed': 'maybe' }).state).toBe('unclear');
    const merged = mergePriorOutreach(readPriorOutreach({ 'history.notInterested': 'yes' }), readPriorOutreach({}));
    expect(merged.state).toBe('not_interested');
  });
  it('keeps follow-up dates when the initial email was marked sent without a date (review finding)', () => {
    const first = readPriorOutreach({
      'history.mailed': 'yes',
      'history.followUp1': 'yes',
      'history.followUp1Date': '2026-01-10',
    });
    expect(first).toMatchObject({ emailsSent: 2, initialOn: null, followUp1On: '2026-01-10' });
    const again = mergePriorOutreach(first, readPriorOutreach({}));
    expect(again).toMatchObject({ emailsSent: 2, followUp1On: '2026-01-10', problems: [] });
    expect(mergePriorOutreach(first, first)).toEqual(first);
  });
  it('never schedules from a next follow-up date', () => {
    const p = readPriorOutreach({ 'history.nextFollowUpDate': '2027-01-05' });
    expect(p).toEqual(NO_PRIOR_OUTREACH);
  });
});

describe('column matching (1.27)', () => {
  it('normalises headings', () => {
    expect(headerKey('First_Name')).toBe('first name');
    expect(headerKey('firstName')).toBe('first name');
    expect(headerKey('  E-MAIL  ')).toBe('e mail');
  });
  it('suggests each field once and keeps the rest as Extra Information', () => {
    const s = suggestMapping(['Email', 'firstName', 'Work Email', 'Hiring Signal', 'email_verification_status']);
    expect(s.map((x) => x.target)).toEqual(['email', 'firstName', 'custom', 'custom', 'supplierVerification']);
    // A second column for a field already filled is kept, never merged into it and never dropped.
    expect(s[2]).toMatchObject({ customLabel: 'Work Email', confidence: 'extra' });
    expect(s[2]?.reason).toContain('already fills');
    expect(s[3]).toMatchObject({ customLabel: 'Hiring Signal', confidence: 'extra' });
    expect(s[0]?.confidence).toBe('exact');
  });
  it('validates a mapping', () => {
    const ok: ColumnMapping[] = [{ target: 'email' }, { target: 'custom', customLabel: 'Hiring signal' }];
    expect(validateMapping(ok, 2)).toEqual([]);
    expect(validateMapping([{ target: 'ignore' }], 1)).toEqual([{ code: 'no_email' }]);
    expect(validateMapping([{ target: 'email' }, { target: 'email' }], 2)[0]).toMatchObject({ code: 'target_twice' });
    expect(validateMapping([{ target: 'email' }, { target: 'custom' }], 2)[0]).toMatchObject({
      code: 'custom_label_missing',
    });
    expect(validateMapping([{ target: 'email' }], 3)).toEqual([{ code: 'wrong_length' }]);
  });
});

describe('reading rows', () => {
  const headers = ['Email', 'First', 'Last', 'Company Domain', 'Tags', 'Priority', 'Extra', 'Note'];
  const mapping: ColumnMapping[] = [
    { target: 'email' },
    { target: 'firstName' },
    { target: 'lastName' },
    { target: 'companyDomain' },
    { target: 'tags' },
    { target: 'priority' },
    { target: 'ignore' },
    { target: 'custom', customLabel: 'Note' },
  ];
  it('keeps only present values, splits tags and derives the full name', () => {
    const c = readRow(
      ['ada@acme.example', ' Ada ', 'n/a', 'https://www.acme.example', 'remote; Backend,remote', 'HIGH', 'x', '  hi '],
      headers,
      mapping,
      { retainUnmapped: true },
    );
    expect(c.values).toEqual({ firstName: 'Ada', fullName: 'Ada', companyDomain: 'acme.example' });
    expect(c.tags).toEqual(['remote', 'Backend']);
    expect(c.priority).toBe(3);
    expect(c.custom).toEqual({ Note: 'hi' });
    expect(c.retained).toEqual({ Extra: 'x' });
  });
  it('restores values an export protected with an apostrophe', () => {
    expect(unguardCell("'=SUM(A1)")).toBe('=SUM(A1)');
    expect(unguardCell("'+1 555 0100")).toBe('+1 555 0100');
    expect(unguardCell("it's")).toBe("it's");
    const row = readRow(["'=SUM(A1)", 'a@acme.example'], ['Company', 'Email'], [
      { target: 'company' },
      { target: 'email' },
    ] as ColumnMapping[]);
    expect(row.values.company).toBe('=SUM(A1)');
  });
  it('strips controls and bidirectional overrides', () => {
    expect(cleanText('ad\u202Ema\u0000')).toBe('adma');
  });
  it('reads LinkedIn profiles into one key', () => {
    expect(linkedinKey('https://www.linkedin.com/in/Ada-L/')).toBe('linkedin.com/in/ada-l');
    expect(linkedinKey('linkedin.com/in/ada-l?trk=x')).toBe('linkedin.com/in/ada-l');
    expect(linkedinKey('https://example.com/in/ada')).toBeNull();
  });
  it('limits tags', () => {
    const many = Array.from({ length: 60 }, (_, i) => `t${String(i)}`).join(',');
    expect(splitTags(many)).toMatchObject({ dropped: true });
    expect(splitTags(many).tags).toHaveLength(50);
    expect(parsePriority('weird')).toBeNull();
  });
});

describe('merging (never overwrite with blanks)', () => {
  const headers = ['Email', 'Title', 'Company', 'Notes', 'City'];
  const mapping: ColumnMapping[] = headers.map((_, i) => ({
    target: (['email', 'title', 'company', 'notes', 'city'] as const)[i] ?? 'ignore',
  }));
  const existing = recordFromCandidate(
    readRow(['ada@acme.example', 'Engineer', 'Acme', 'met at a meetup', ''], headers, mapping),
  );
  it('fills blanks, keeps differing values by default and appends notes', () => {
    const incoming = readRow(['ada@acme.example', 'Staff Engineer', '', 'prefers email', 'Pune'], headers, mapping);
    const plan = planMerge(existing, incoming);
    expect(plan.values).toEqual({ city: 'Pune', notes: 'met at a meetup\n\nprefers email' });
    expect(plan.conflicts).toEqual([
      { field: 'title', existing: 'Engineer', incoming: 'Staff Engineer', resolution: 'keep' },
    ]);
    expect(plan.values.company).toBeUndefined();
  });
  it('uses the file value only when asked, per field', () => {
    const incoming = readRow(['ada@acme.example', 'Staff Engineer', 'Acme Ltd', '', ''], headers, mapping);
    const plan = planMerge(existing, incoming, { title: 'replace' });
    expect(plan.values).toEqual({ title: 'Staff Engineer' });
    expect(plan.conflicts.map((c) => [c.field, c.resolution])).toEqual([
      ['title', 'replace'],
      ['company', 'keep'],
    ]);
  });
  it('treats case and spacing differences as the same fact', () => {
    const incoming = readRow(['ada@acme.example', 'ENGINEER', ' acme ', '', ''], headers, mapping);
    expect(planMerge(existing, incoming).changed).toBe(false);
  });
});

describe('import plan', () => {
  const headers = ['Email', 'Company Domain', 'Not Interested', 'LinkedIn', 'Tags'];
  const options: PlanOptions = {
    headers,
    mapping: [
      { target: 'email' },
      { target: 'companyDomain' },
      { target: 'history.notInterested' },
      { target: 'linkedinUrl' },
      { target: 'tags' },
    ],
    retainUnmapped: false,
    policy: {},
  };
  const rows = [
    ['new@acme.example', 'acme.example', '', 'linkedin.com/in/new', ''],
    ['NEW@acme.example', 'acme.example', '', '', 'extra'],
    ['old@acme.example', 'acme.example', '', '', ''],
    ['careers@other.example', 'acme.example', '', '', ''],
    ['bad@@x', '', '', '', ''],
    ['', '', '', '', ''],
    ['no@acme.example', 'acme.example', 'yes', '', ''],
    ['dnc@acme.example', '', '', '', ''],
    ['other@acme.example', '', '', 'https://linkedin.com/in/new/', ''],
  ].map((values, i) => ({ rowNumber: i + 1, values }));
  const unreadable = { rowNumber: 10, values: ['broken "line'], unreadable: true };
  const all = [...rows, unreadable];
  const candidates = readStagedRows(all, options);
  const existingOld = readStagedRows([rows[2] ?? unreadable], options)[0];
  const existing: ExistingLead = {
    id: '00000000-0000-4000-8000-000000000001',
    key: 'old@acme.example',
    record: recordFromCandidate(existingOld ?? candidates[0]!),
    archived: true,
    deleted: false,
    tagKeys: new Set(),
    stage: null,
    listKeys: new Set(),
  };
  const plan = planImport(
    all,
    candidates,
    {
      existing: new Map([[existing.key, existing]]),
      suppressed: new Set(['dnc@acme.example']),
      linkedin: new Map(),
      stages: new Map(),
      lists: new Map(),
    },
    options,
  );
  it('gives every row an outcome and counts distinct leads', () => {
    expect(plan.rows.map((r) => r.outcome)).toEqual([
      'created',
      'repeat',
      'unchanged',
      'created',
      'invalid_email',
      'missing_email',
      'created',
      'created',
      'created',
      'unreadable',
    ]);
    expect(plan.counts).toMatchObject({ rows: 10, created: 5, repeat: 1, unchanged: 1, invalid_email: 1, leads: 6 });
    expect(plan.leads.get('new@acme.example')?.tags).toEqual(new Set(['extra']));
  });
  it('raises every flag a person needs to review', () => {
    const flags = (n: number) => plan.rows[n]?.flags ?? [];
    expect(flags(2)).toContain('archived_lead');
    expect(flags(3)).toEqual(expect.arrayContaining(['shared', 'company_mismatch']));
    expect(flags(6)).toContain('prior_refusal');
    expect(plan.leads.get('no@acme.example')?.refusal).toBe(true);
    expect(flags(7)).toContain('suppressed');
    expect(flags(8)).toContain('possible_duplicate');
    expect(plan.leads.get('old@acme.example')?.archived).toBe(true);
  });
  it('lists the keys to look up', () => {
    expect(lookupKeys(candidates).keys).toContain('new@acme.example');
    expect(lookupKeys(candidates).linkedin).toEqual(['linkedin.com/in/new']);
  });
});

describe('stages and lists in a file', () => {
  const headers = ['Email', 'Stage', 'Lists'];
  const options: PlanOptions = {
    headers,
    mapping: suggestMapping(headers).map((s) => ({ target: s.target })),
    retainUnmapped: false,
    policy: {},
  };
  const staged = (rows: string[][]) => rows.map((values, i) => ({ rowNumber: i + 1, values }));
  const lead = (key: string, stage: { key: string; name: string } | null, listKeys: string[]): ExistingLead => ({
    id: `00000000-0000-4000-8000-00000000000${String(key.length % 10)}`,
    key,
    record: recordFromCandidate(readStagedRows(staged([[key, '', '']]), options)[0]!),
    archived: false,
    deleted: false,
    tagKeys: new Set(),
    stage,
    listKeys: new Set(listKeys),
  });
  const plan = (rows: string[][], existing: ExistingLead[], policy: PlanOptions['policy'] = {}) => {
    const s = staged(rows);
    return planImport(
      s,
      readStagedRows(s, { ...options, policy }),
      {
        existing: new Map(existing.map((e) => [e.key, e])),
        suppressed: new Set(),
        linkedin: new Map(),
        stages: new Map([['shortlisted', 'Shortlisted']]),
        lists: new Map([['warm intros', 'Warm intros']]),
      },
      { ...options, policy },
    );
  };

  it('suggests the export headings and splits lists on semicolons only', () => {
    expect(options.mapping.map((m) => m.target)).toEqual(['email', 'stage', 'lists']);
    expect(splitLists('Warm intros; Sales, EMEA | warm INTROS').lists).toEqual(['Warm intros', 'Sales, EMEA']);
  });

  it('sets stages and lists on new leads and names what it would create', () => {
    const p = plan([['a@x.example', 'shortlisted', 'Warm intros; Batch A']], []);
    const a = p.leads.get('a@x.example');
    expect(a?.stage).toBe('shortlisted');
    expect([...(a?.lists.values() ?? [])]).toEqual(['Warm intros', 'Batch A']);
    // Matched by name whatever the case, so no duplicate stage or list is made.
    expect(p.newStages).toEqual([]);
    expect(p.newLists).toEqual(['Batch A']);
  });

  it('fills an empty stage, keeps a different one unless replaced, and only adds lists', () => {
    const existing = [
      lead('none@x.example', null, []),
      lead('same@x.example', { key: 'shortlisted', name: 'Shortlisted' }, ['warm intros']),
      lead('diff@x.example', { key: 'interview', name: 'Interview' }, []),
    ];
    const rows = [
      ['none@x.example', 'Shortlisted', ''],
      ['same@x.example', 'SHORTLISTED', 'warm intros'],
      ['diff@x.example', 'Shortlisted', 'Warm intros'],
    ];
    const keep = plan(rows, existing);
    expect(keep.rows.map((r) => r.outcome)).toEqual(['updated', 'unchanged', 'updated']);
    expect(keep.leads.get('none@x.example')?.stage).toBe('Shortlisted');
    expect(keep.leads.get('diff@x.example')?.stage).toBeNull();
    expect(keep.conflicts).toEqual([
      {
        field: 'stage',
        count: 1,
        samples: [{ rowNumber: 3, email: 'diff@x.example', existing: 'Interview', incoming: 'Shortlisted' }],
      },
    ]);
    expect(plan(rows, existing, { stage: 'replace' }).leads.get('diff@x.example')?.stage).toBe('Shortlisted');
  });

  it('leaves out an overlong stage name and says so', () => {
    const p = plan([['long@x.example', 'x'.repeat(41), '']], []);
    expect(p.leads.get('long@x.example')?.stage).toBeNull();
    expect(p.rows[0]?.flags).toContain('name_too_long');
  });
});

describe('spreadsheet safety (1.36)', () => {
  it.each([
    '=1+2',
    '+44 20',
    '-5',
    '@SUM(A1)',
    '\tx',
    '\rx',
    '\uFF1D1',
    ' =1',
    '\n+1',
    '\u2212 1',
    '\uFE62x',
    '\uFE66x',
  ])('neutralises %j', (v) => {
    expect(safeCell(v).startsWith("'")).toBe(true);
  });
  it('removes only its own guard, and only from file cells', () => {
    for (const v of ['=1+2', ' =1', '\u2212 1', 'plain']) expect(unguardCell(safeCell(v))).toBe(v);
    expect(unguardCell("'plain")).toBe("'plain");
    // A typed apostrophe is kept everywhere else (review finding).
    expect(cleanText("'+44 20")).toBe("'+44 20");
  });
  it('quotes and keeps characters', () => {
    expect(csvLine(['a,b', 'say "hi"', 'José 日本', null])).toBe('"a,b","say ""hi""",José 日本,\r\n');
    expect(toCsv(['h'], [['x']]).startsWith('\uFEFFh\r\n')).toBe(true);
  });
});

describe('domain checks (1.19, 1.20)', () => {
  it('separates a missing domain from an unfinished lookup', () => {
    expect(classifyDomain({ kind: 'not_found' }, null)).toMatchObject({
      domainState: 'not_found',
      mailRoute: 'none',
      failure: null,
    });
    expect(classifyDomain({ kind: 'failed', code: 'ETIMEOUT' }, null)).toMatchObject({
      domainState: 'unknown',
      mailRoute: 'unknown',
      failure: 'ETIMEOUT',
    });
  });
  it('distinguishes receiving, refusing and uncertain mail routes', () => {
    const many = Array.from({ length: 10 }, (_, i) => `mx${String(i)}.a.example`);
    expect(classifyDomain({ kind: 'mx', hosts: many }, null).mxHosts).toEqual(many.slice(0, 5));
    expect(classifyDomain({ kind: 'mx', hosts: ['mx.a.example'] }, null)).toMatchObject({
      mailRoute: 'mx',
      ttlHours: 168,
    });
    expect(classifyDomain({ kind: 'null_mx' }, null).mailRoute).toBe('null_mx');
    expect(classifyDomain({ kind: 'no_records' }, { kind: 'found' }).mailRoute).toBe('implicit');
    expect(classifyDomain({ kind: 'no_records' }, { kind: 'no_records' }).mailRoute).toBe('none');
    expect(classifyDomain({ kind: 'no_records' }, { kind: 'failed', code: 'ESERVFAIL' })).toMatchObject({
      domainState: 'exists',
      mailRoute: 'unknown',
    });
    expect(isDomainProblem('exists', 'null_mx')).toBe(true);
    expect(isDomainProblem('exists', 'implicit')).toBe(false);
  });
  it('backs off failed lookups and caps the wait at a day', () => {
    expect(classifyDomain({ kind: 'failed', code: 'X' }, null, 0).ttlHours).toBe(1);
    expect(classifyDomain({ kind: 'failed', code: 'X' }, null, 3).ttlHours).toBe(8);
    expect(classifyDomain({ kind: 'failed', code: 'X' }, null, 9).ttlHours).toBe(24);
  });
});

describe('literal apostrophes', () => {
  it('round-trip beside guarded values without collapsing into them', () => {
    for (const v of ['+Studio', "'+Studio", "''=x", "'plain", "it's"]) expect(unguardCell(safeCell(v))).toBe(v);
    expect(safeCell("'+Studio")).not.toBe(safeCell('+Studio'));
  });
});
