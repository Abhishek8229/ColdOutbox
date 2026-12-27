import { describe, expect, it } from 'vitest';
import {
  PRESET_STRUCTURES,
  STRUCTURE_CATEGORIES,
  applyStructureStep,
  buildExternalPrompt,
  changedSections,
  defaultSettings,
  defaultWriting,
  normalizeSettings,
  parseExternalResponse,
  planBatches,
  recipientRef,
  renderDraft,
  settingsProblems,
  templateIssues,
  type CampaignSettings,
  type RecipientFacts,
} from '../index.ts';

const facts = (over: Partial<RecipientFacts> = {}): RecipientFacts => ({
  email: 'priya@example.com',
  firstName: 'Priya',
  lastName: 'Shah',
  fullName: null,
  title: 'Engineering Manager',
  company: 'Example Labs',
  companyDomain: 'example.com',
  website: null,
  city: null,
  region: null,
  country: null,
  location: null,
  industry: null,
  category: null,
  custom: {},
  ...over,
});
const sender = { email: 'sam@ours.example', name: 'Sam Rivera' };

const personal = (): CampaignSettings => {
  const s = defaultSettings();
  s.writing = defaultWriting('external_ai');
  s.sequence.followUps = 1;
  s.sequence.signature = 'Best regards,\n{{sender_name}}';
  return s;
};

describe('batches', () => {
  it('splits any size from 1 to 50 without losing or repeating people', () => {
    expect(planBatches(71, 20)).toEqual([20, 20, 20, 11]);
    expect(planBatches(200, 25)).toHaveLength(8);
    for (let size = 1; size <= 50; size += 1) {
      const plan = planBatches(137, size);
      expect(plan.reduce((a, b) => a + b, 0)).toBe(137);
      expect(plan.every((x) => x >= 1 && x <= size)).toBe(true);
    }
    expect(planBatches(0, 20)).toEqual([]);
    expect(planBatches(10, 500)).toEqual([10]);
  });
});

describe('personalised drafts', () => {
  it('never falls back to a shared template and adds the signature once', () => {
    const s = personal();
    s.sequence.initial = { subject: 'Shared subject', body: 'Shared body for everyone' };
    const none = renderDraft(s, 'initial', facts(), sender, null);
    expect(none.missing).toContain('draft');
    expect(none.body).toBe('');
    const own = renderDraft(s, 'initial', facts(), sender, {
      subject: 'Hello {{first_name}}',
      body: 'Hi Priya,\n\nText.',
    });
    expect(own.subject).toBe('Hello Priya');
    expect(own.body).toBe('Hi Priya,\n\nText.\n\nBest regards,\nSam Rivera');
    expect(own.missing).toEqual([]);
    // A draft that already ends with the signature does not get it twice.
    const signed = renderDraft(s, 'initial', facts(), sender, {
      subject: 'Hello',
      body: 'Hi Priya,\n\nText.\n\nBest regards,\n{{sender_name}}',
    });
    expect(signed.body.match(/Best regards/g)).toHaveLength(1);
  });

  it('replies under the person’s own initial subject when a follow-up has none', () => {
    const fu = renderDraft(personal(), 'follow_up_1', facts(), sender, { subject: '', body: 'Following up.' }, 'a', {
      threadSubject: 'Engineering roles at Example Labs',
    });
    expect(fu.subject).toBe('Re: Engineering roles at Example Labs');
  });

  it('keeps legacy campaigns on their shared template', () => {
    const s = defaultSettings();
    s.sequence.initial = { subject: 'Hi {{first_name}}', body: 'Body' };
    const d = renderDraft(s, 'initial', facts(), sender, null);
    expect(d.subject).toBe('Hi Priya');
    expect(d.missing).toEqual([]);
  });

  it('fills a structure from lead fields only and leaves sender fields and notes for later', () => {
    const structure = PRESET_STRUCTURES.find((p) => p.id === 'job-project-led');
    if (!structure) throw new Error('preset missing');
    const filled = applyStructureStep(structure, 'initial', facts());
    expect(filled?.subject).toBe('Interest in engineering opportunities at Example Labs');
    expect(filled?.body).toContain('Hi Priya,');
    expect(templateIssues({ subject: '', body: filled?.body ?? '', signature: '' }).map((i) => i.code)).toContain(
      'fill_in',
    );
    expect(
      applyStructureStep({ ...structure, body: 'Hi {{first_name}} from {{sender_name}}' }, 'initial', facts())?.body,
    ).toBe('Hi Priya from {{sender_name}}');
  });

  it('stores the method, skips template requirements and reports the change', () => {
    const s = normalizeSettings({ ...defaultSettings(), writing: { method: 'manual', batchSize: 99 } });
    expect(s.writing?.method).toBe('manual');
    expect(s.writing?.batchSize).toBe(20);
    expect(settingsProblems('x', s, 3).some((p) => p.field.endsWith('.body'))).toBe(false);
    expect(normalizeSettings({ writing: { method: 'nope' } }).writing).toBeUndefined();
    const other = normalizeSettings({ ...s, writing: { ...s.writing, method: 'external_ai' } });
    expect(changedSections(s, other)).toContain('messages');
  });
});

describe('external AI answers', () => {
  const batch = {
    label: 'B2-7Q2X',
    refs: [recipientRef('7Q2X', 0), recipientRef('7Q2X', 1), recipientRef('7Q2X', 2)],
    steps: ['initial', 'follow_up_1'] as const,
  };
  const draft = (ref: string, extra: Record<string, unknown> = {}) => ({
    ref,
    subject: `Subject ${ref}`,
    body: `Body for ${ref}`,
    follow_ups: [{ step: 1, subject: '', body: `Follow-up for ${ref}` }],
    ...extra,
  });
  const answer = (drafts: unknown[], over: Record<string, unknown> = {}) =>
    JSON.stringify({ version: 1, batch_id: 'B2-7Q2X', drafts, ...over });

  it('matches by reference, not order, and reads fenced JSON', () => {
    const raw = 'Here you go:\n```json\n' + answer([draft('7Q2X-03'), draft('7Q2X-01')]) + '\n```';
    const r = parseExternalResponse(raw, { ...batch, steps: [...batch.steps] });
    if (!r.ok) throw new Error(r.error);
    expect(r.drafts.map((d) => d.ref)).toEqual(['7Q2X-03', '7Q2X-01']);
    expect(r.drafts[0]?.steps.initial?.body).toBe('Body for 7Q2X-03');
    expect(r.drafts[0]?.steps.follow_up_1?.body).toBe('Follow-up for 7Q2X-03');
    expect(r.missingRefs).toEqual(['7Q2X-02']);
  });

  it('refuses malformed answers and another batch without guessing', () => {
    expect(parseExternalResponse('{ not json', { ...batch, steps: [...batch.steps] }).ok).toBe(false);
    expect(parseExternalResponse('Sure! Subject: hi', { ...batch, steps: [...batch.steps] }).ok).toBe(false);
    const other = parseExternalResponse(answer([draft('7Q2X-01')], { batch_id: 'B1-AAAA' }), {
      ...batch,
      steps: [...batch.steps],
    });
    expect(other.ok).toBe(false);
  });

  it('flags unknown, duplicate and incomplete entries', () => {
    const r = parseExternalResponse(
      answer([
        draft('7Q2X-01'),
        draft('7Q2X-01'),
        draft('ZZZZ-01'),
        { subject: 'x', body: 'y' },
        draft('7Q2X-02', { follow_ups: [{ step: 2, body: 'unexpected' }] }),
        draft('7Q2X-03', { body: 'Hi {{first_name}}, <b>bold</b> [[your project]]' }),
      ]),
      { ...batch, steps: [...batch.steps] },
    );
    if (!r.ok) throw new Error(r.error);
    expect(r.rejected.map((x) => x.code).sort()).toEqual(['duplicate_ref', 'missing_ref', 'unknown_ref']);
    expect(r.drafts.find((d) => d.ref === '7Q2X-01')).toBeUndefined();
    const two = r.drafts.find((d) => d.ref === '7Q2X-02');
    expect(two?.problems.map((p) => p.code)).toEqual(['unexpected_step', 'missing_follow_up']);
    const three = r.drafts.find((d) => d.ref === '7Q2X-03');
    expect(three?.problems.map((p) => p.code)).toEqual(expect.arrayContaining(['markup', 'placeholder']));
  });

  it('builds a prompt with references, the schema and no email addresses', () => {
    const prompt = buildExternalPrompt({
      batchLabel: 'B2-7Q2X',
      purpose: 'Backend roles',
      category: 'job',
      background: 'Final-year student.',
      instructions: 'Short.',
      structure: PRESET_STRUCTURES[1] ?? null,
      steps: ['initial', 'follow_up_1'],
      delays: { follow_up_1: 4, follow_up_2: 5 },
      signature: 'Best,\n{{sender_name}}',
      recipients: [
        {
          ref: '7Q2X-01',
          values: [
            { key: 'first_name', label: 'First name', value: 'Priya', extra: false, redacted: false, shortened: false },
          ],
          initial: null,
        },
      ],
    });
    expect(prompt).toContain('"batch_id": "B2-7Q2X"');
    expect(prompt).toContain('{"ref":"7Q2X-01","first_name":"Priya"}');
    expect(prompt).toContain('4 days');
    expect(prompt).toContain('Never pretend you researched');
    expect(prompt).not.toMatch(/@example\.com/);
  });
});

describe('structure presets', () => {
  it('offers five or six distinct structures per category', () => {
    expect(new Set(PRESET_STRUCTURES.map((p) => p.id)).size).toBe(PRESET_STRUCTURES.length);
    for (const c of STRUCTURE_CATEGORIES) {
      const of = PRESET_STRUCTURES.filter((p) => p.category === c);
      expect(of.length).toBeGreaterThanOrEqual(5);
      expect(new Set(of.map((p) => p.body)).size).toBe(of.length);
      for (const p of of)
        expect(
          templateIssues({ subject: p.subject, body: p.body, signature: p.signature }).filter(
            (i) => i.code !== 'fill_in',
          ),
        ).toEqual([]);
    }
  });
});
