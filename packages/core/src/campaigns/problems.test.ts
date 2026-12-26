import { describe, expect, it } from 'vitest';
import { draftProblems, fieldProblems, suggestPlaceholder, templateIssues } from '../index.ts';

const parts = (over: Partial<{ subject: string; body: string; signature: string }>) => ({
  subject: '',
  body: '',
  signature: '',
  ...over,
});

describe('specific draft problems', () => {
  it('names the exact unknown placeholder and where it is', () => {
    const [p] = fieldProblems('initial', 'signature', 'Best,\n{{Jordan}}');
    expect(p).toMatchObject({
      code: 'unknown_placeholder',
      field: 'signature',
      token: '{{Jordan}}',
      fix: 'signature',
    });
    expect(p?.message).toBe(
      'Unknown placeholder {{Jordan}} in Signature. Use Jordan as plain text or {{sender_name}} for automatic personalisation.',
    );
    const [fu] = fieldProblems('follow_up_1', 'subject', 'Hi {{FirstName}}');
    expect(fu?.location).toBe('Follow-up 1 subject');
    expect(fu?.message).toContain('Did you mean {{first_name}}?');
    expect(suggestPlaceholder('Company Name')).toBe('company');
    expect(suggestPlaceholder('Jordan')).toBeNull();
  });

  it('explains merge tags, notes, broken braces and missing values with their fix', () => {
    expect(fieldProblems('initial', 'body', 'Hi [First Name],')[0]?.message).toContain('Use {{first_name}} instead');
    expect(fieldProblems('initial', 'body', 'About [[your project]].')[0]).toMatchObject({
      code: 'fill_in',
      token: '[[your project]]',
    });
    expect(fieldProblems('initial', 'body', 'Hi {{first_name, how')[0]?.message).toContain('near “');
    const body = 'Hi {{first_name}}, about {{company}}.';
    const problems = draftProblems({
      step: 'initial',
      ...parts({ subject: 'Hello', body }),
      issues: templateIssues(parts({ subject: 'Hello', body })),
      missing: ['first_name', 'sender', 'placeholder'],
    });
    expect(problems.map((p) => p.code)).toEqual(['missing_value', 'missing_sender']);
    expect(problems[0]).toMatchObject({ field: 'body', token: '{{first_name}}', location: 'Email body', fix: 'edit' });
    expect(problems[0]?.message).toContain('{{first_name|there}}');
    expect(problems[1]?.fix).toBe('senders');
  });

  it('says plainly when a personalised draft is missing', () => {
    const [p] = draftProblems({ step: 'follow_up_2', ...parts({}), issues: [], missing: ['draft'] });
    expect(p).toMatchObject({ code: 'missing_draft', fix: 'write' });
    expect(p?.message).toContain('no personalised follow-up 2');
  });
});
