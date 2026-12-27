import { describe, expect, it } from 'vitest';
import { buildDraftPrompt, parseDraftOutput, type DraftRequest } from '../ai/drafting.ts';
import { balancedAssignment } from './assign.ts';
import { draftProblems } from './problems.ts';
import { defaultSettings, normalizeSettings, changedSections } from './settings.ts';
import { PRESET_STRUCTURES } from './structure-presets.ts';
import { renderDraft, type RecipientFacts, type SenderFacts } from './template.ts';
import {
  CATEGORY_LINK_SENTENCES,
  PRESET_LINK_SENTENCES,
  WEBSITE_LINK_PLACEHOLDER,
  adaptStructure,
  countWebsitePlaceholders,
  maskWebsiteLink,
  parseWebsiteLink,
  websiteLinkHold,
  websiteLinkProblems,
  withReferenceCode,
} from './website-link.ts';
import { buildExternalPrompt, parseExternalResponse, STRUCTURE_CATEGORIES } from './writing.ts';

// Synthetic data only: reserved example domains, invented mailboxes and people.
const M1 = 'https://portfolio.example?ref=m1';
const M2 = 'https://portfolio.example?ref=m2';
const HOSTS = new Set(['portfolio.example']);

const person = (i: number): RecipientFacts => ({
  email: `person${String(i)}@client.example`,
  firstName: `P${String(i)}`,
  lastName: null,
  fullName: null,
  title: null,
  company: 'Client Co',
  companyDomain: null,
  website: null,
  city: null,
  region: null,
  country: null,
  location: null,
  industry: null,
  category: null,
  custom: {},
});

const withBody = (body: string, attribution = true) => {
  const s = defaultSettings('UTC');
  s.sequence.initial = { subject: 'Hello', body };
  s.sequence.signature = '';
  if (attribution) s.attribution = { enabled: true };
  return s;
};

describe('mailbox website link (Mailboxes setting)', () => {
  it.each([
    ['https://portfolio.example?ref=m1', 'https://portfolio.example?ref=m1', 'm1'],
    ['https://portfolio.example/?ref=m2', 'https://portfolio.example/?ref=m2', 'm2'],
    ['  https://WWW.Portfolio.example/work?ref=D1M3 ', 'https://www.portfolio.example/work?ref=d1m3', 'd1m3'],
  ])('accepts %s', (input, url, code) => {
    expect(parseWebsiteLink(input)).toEqual({ ok: true, url, host: 'portfolio.example', code });
  });

  it.each([
    ['', 'empty'],
    ['portfolio.example?ref=m1', 'https'],
    ['http://portfolio.example?ref=m1', 'https'],
    ['https://user:pw@portfolio.example?ref=m1', 'credentials'],
    ['https://portfolio.example:8443?ref=m1', 'port'],
    ['https://192.168.0.1?ref=m1', 'host'],
    ['https://localhost?ref=m1', 'host'],
    ['https://bit.ly/abc?ref=m1', 'redirect'],
    ['https://linktr.ee/me?ref=m1', 'redirect'],
    ['https://portfolio.example/redirect?ref=m1', 'redirect'],
    ['https://portfolio.example?ref={{email}}', 'per_person'],
    ['https://portfolio.example/a@b.example?ref=m1', 'per_person'],
    ['https://portfolio.example', 'ref_missing'],
    ['https://portfolio.example?ref=m1&ref=m2', 'ref_repeated'],
    ['https://portfolio.example?ref=m1&utm_source=mail', 'other_params'],
    ['https://portfolio.example?utm_source=mail', 'other_params'],
    ['https://portfolio.example?ref=-x', 'ref_invalid'],
    ['https://portfolio.example?ref=m1#top', 'fragment'],
    ['https://portfolio.example?ref=m%201', 'ref_invalid'],
  ])('refuses %s (%s)', (input, error) => {
    const r = parseWebsiteLink(input);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(error);
      expect(r.message.length).toBeGreaterThan(10);
    }
  });

  it('keeps the approved workspace website', () => {
    expect(parseWebsiteLink('https://other.example?ref=m1', 'portfolio.example')).toMatchObject({
      ok: false,
      error: 'other_site',
    });
    expect(parseWebsiteLink('https://www.portfolio.example?ref=m1', 'portfolio.example').ok).toBe(true);
    expect(withReferenceCode(M1, 'm9')).toBe('https://portfolio.example?ref=m9');
  });
});

describe('campaign setting', () => {
  it('is off unless chosen, and saved with the campaign', () => {
    expect(normalizeSettings(defaultSettings('UTC')).attribution).toBeUndefined();
    const on = normalizeSettings({ ...defaultSettings('UTC'), attribution: { enabled: true } });
    expect(on.attribution).toEqual({ enabled: true });
    expect(
      normalizeSettings({ ...defaultSettings('UTC'), attribution: { enabled: 'yes' } }).attribution,
    ).toBeUndefined();
    expect(changedSections(defaultSettings('UTC'), on)).toContain('messages');
  });
});

describe('dynamic email structures', () => {
  it('has its own wording for every predefined structure and outreach type', () => {
    for (const p of PRESET_STRUCTURES) expect(PRESET_LINK_SENTENCES[p.id], p.id).toBeDefined();
    for (const c of STRUCTURE_CATEGORIES) expect(countWebsitePlaceholders(CATEGORY_LINK_SENTENCES[c])).toBe(1);
    expect(new Set(Object.values(PRESET_LINK_SENTENCES)).size).toBeGreaterThan(30);
  });

  it.each(PRESET_STRUCTURES.map((p) => [p.id, p] as const))(
    '%s: adds the link once to the initial email only, and restores it exactly',
    (_id, preset) => {
      const s = { ...preset, source: { kind: 'preset', id: preset.id } };
      const on = adaptStructure(s, true);
      expect(countWebsitePlaceholders(on.body)).toBe(1);
      expect(on.body).toContain(PRESET_LINK_SENTENCES[preset.id]);
      expect(on.followUps).toEqual(preset.followUps);
      expect(on.subject).toBe(preset.subject);
      // The library structure itself never changes.
      expect(countWebsitePlaceholders(preset.body)).toBe(0);
      expect(adaptStructure(on, true)).toBe(on);
      expect(adaptStructure(on, false).body).toBe(preset.body);
    },
  );

  it('switches on and off repeatedly without losing a person’s edits', () => {
    const preset = PRESET_STRUCTURES.find((p) => p.id === 'job-direct-enquiry');
    if (!preset) throw new Error('missing preset');
    let s = { ...preset, source: { kind: 'preset', id: preset.id } };
    s = adaptStructure(s, true);
    s = { ...s, body: s.body.replace('Would you be the right person', 'Could you be the right person') };
    for (let i = 0; i < 4; i += 1) s = adaptStructure(adaptStructure(s, false), true);
    expect(countWebsitePlaceholders(s.body)).toBe(1);
    expect(s.body).toContain('Could you be the right person');
    const off = adaptStructure(s, false);
    expect(off.body).toContain('Could you be the right person');
    expect(countWebsitePlaceholders(off.body)).toBe(0);
    // A sentence the person reworded is theirs: kept when turned off.
    const own = { ...s, body: s.body.replace('here:', 'on my site:') };
    expect(countWebsitePlaceholders(adaptStructure(own, false).body)).toBe(1);
  });

  it('gives custom and blank structures the outreach type’s editable suggestion', () => {
    const custom = {
      name: 'Mine',
      category: 'networking' as const,
      description: '',
      subject: 'Hi',
      body: 'Hi {{first_name}},\n\nShort note.',
      signature: '',
      followUps: [],
      source: { kind: 'custom', id: 'c1' },
    };
    expect(adaptStructure(custom, true).body).toBe(
      `Hi {{first_name}},\n\nShort note.\n\n${CATEGORY_LINK_SENTENCES.networking}`,
    );
    const already = { ...custom, body: `See ${WEBSITE_LINK_PLACEHOLDER} first.` };
    expect(adaptStructure(already, true).body).toBe(already.body);
    expect(adaptStructure({ ...custom, body: '' }, true).body).toBe(CATEGORY_LINK_SENTENCES.networking);
  });
});

describe('mailbox-specific links follow the stable assignment', () => {
  const sender = (i: number, link: string | null): SenderFacts => ({
    email: `box${String(i)}@send.example`,
    name: null,
    websiteLink: link,
  });
  const settings = withBody(`Hi {{first_name}},\n\nMy work: ${WEBSITE_LINK_PLACEHOLDER}\n\nReply stop to opt out.`);

  const renderAll = (count: number, boxes: number) => {
    const ids = Array.from({ length: boxes }, (_, i) => `mbx-${String(i)}`);
    const links = ids.map((_, i) => `https://portfolio.example?ref=m${String(i + 1)}`);
    const people = Array.from({ length: count }, (_, i) => `lead-${String(i)}`);
    const assigned = balancedAssignment('campaign-1', people, ids);
    return people.map((id, i) => {
      const box = assigned.get(id) ?? -1;
      const draft = renderDraft(settings, 'initial', person(i), sender(box, links[box] ?? null));
      return { box, link: links[box], body: draft.body, missing: draft.missing };
    });
  };

  it.each([
    [71, 1, [71]],
    [71, 2, [36, 35]],
    [900, 9, Array<number>(9).fill(100)],
  ])('%i people over %i mailbox(es): each gets only their mailbox’s link', (count, boxes, split) => {
    const rows = renderAll(count, boxes);
    expect(Array.from({ length: boxes }, (_, b) => rows.filter((r) => r.box === b).length)).toEqual(split);
    for (const r of rows) {
      expect(r.missing).toEqual([]);
      expect(r.body).toContain(r.link);
      expect(countWebsitePlaceholders(r.body)).toBe(0);
      expect(websiteLinkProblems(r.body, r.link ?? null, HOSTS)).toEqual([]);
      for (let other = 0; other < boxes; other += 1)
        if (other !== r.box) expect(r.body).not.toContain(`ref=m${String(other + 1)}\n`);
    }
  });

  it('never fills the placeholder without the sending mailbox’s own link', () => {
    const missing = renderDraft(settings, 'initial', person(1), sender(0, null));
    expect(missing.missing).toContain('portfolio_link');
    expect(missing.body).toContain(WEBSITE_LINK_PLACEHOLDER);
    // A fallback is never used for the link.
    const fallback = renderDraft(withBody('See {{portfolio_link|my site}}'), 'initial', person(1), sender(0, null));
    expect(fallback.missing).toContain('portfolio_link');
    const problems = draftProblems({
      step: 'initial',
      subject: 'Hello',
      body: settings.sequence.initial.body,
      signature: '',
      issues: [],
      missing: ['portfolio_link'],
    });
    expect(problems[0]).toMatchObject({ code: 'website_link', field: 'body', fix: 'edit' });
  });

  it('flags repeated and other mailboxes’ links, and holds unresolved placeholders', () => {
    expect(websiteLinkProblems(`${M1} and again ${M1}`, M1, HOSTS)).toEqual(['website_link_repeated']);
    expect(websiteLinkProblems(`See ${M2}`, M1, HOSTS)).toEqual(['website_link_foreign']);
    expect(websiteLinkProblems('See https://portfolio.example/?ref=m1', M1, HOSTS)).toEqual([]);
    expect(websiteLinkProblems('See https://portfolio.example/about', M1, HOSTS)).toEqual([]);
    expect(websiteLinkHold(`See ${WEBSITE_LINK_PLACEHOLDER}`, M1, HOSTS)).toBe('unresolved');
    expect(websiteLinkHold('See {portfolio_link}', M1, HOSTS)).toBe('unresolved');
    expect(websiteLinkHold(`See ${M2}`, M1, HOSTS)).toBe('website_link_foreign');
    expect(websiteLinkHold(`See ${M1}`, M1, HOSTS)).toBeNull();
    expect(maskWebsiteLink(`See ${M1}.`, M1)).toBe(`See ${WEBSITE_LINK_PLACEHOLDER}.`);
  });
});

describe('External AI', () => {
  const structure = adaptStructure(
    { ...PRESET_STRUCTURES[0]!, source: { kind: 'preset', id: PRESET_STRUCTURES[0]!.id } },
    true,
  );
  const input = {
    batchLabel: 'B1-7Q2X',
    purpose: 'Roles',
    category: 'job' as const,
    background: '',
    instructions: '',
    structure,
    steps: ['initial' as const],
    delays: { follow_up_1: 3, follow_up_2: 5 },
    signature: '',
    recipients: [{ ref: '7Q2X-01', values: [], initial: null }],
  };

  it('asks to keep the placeholder exactly once and never shares a link or code', () => {
    const prompt = buildExternalPrompt({ ...input, websiteLink: true });
    expect(prompt).toContain('Include the literal placeholder {{portfolio_link}} exactly once in the initial email.');
    expect(prompt).toContain(WEBSITE_LINK_PLACEHOLDER);
    expect(prompt).not.toMatch(/ref=/);
    expect(buildExternalPrompt({ ...input, structure: PRESET_STRUCTURES[0]! })).not.toContain('portfolio_link');
  });

  const answer = (body: string) =>
    JSON.stringify({ version: 1, batch_id: 'B1-7Q2X', drafts: [{ ref: '7Q2X-01', subject: 'Hi', body }] });
  const batch = { label: 'B1-7Q2X', refs: ['7Q2X-01'], steps: ['initial' as const], websiteLink: true };
  const problemsOf = (body: string, websiteLink = true) => {
    const r = parseExternalResponse(answer(body), { ...batch, websiteLink });
    if (!r.ok) throw new Error(r.error);
    return r.drafts[0]?.problems.map((p) => p.code) ?? [];
  };

  it.each([
    [`Hi Priya,\n\nMy work: ${WEBSITE_LINK_PLACEHOLDER}`, true, []],
    ['Hi Priya,\n\nNo link here.', true, ['website_link_missing']],
    [`Hi,\n\n${WEBSITE_LINK_PLACEHOLDER} and ${WEBSITE_LINK_PLACEHOLDER}`, true, ['website_link_repeated']],
    ['Hi,\n\nMy work: {portfolio_link}', true, ['website_link_malformed']],
    ['Hi,\n\nMy work: {{website_link}}', true, ['website_link_malformed']],
    [`Hi,\n\n${WEBSITE_LINK_PLACEHOLDER} or https://portfolio.example?ref=m1`, true, ['website_link_invented']],
    [`Hi,\n\nMy work: ${WEBSITE_LINK_PLACEHOLDER}`, false, ['website_link_off']],
    ['Hi,\n\nPlain email.', false, []],
  ])('%j (attribution %s) -> %j', (body, on, codes) => {
    expect(problemsOf(body, on)).toEqual(codes);
  });

  it('keeps valid drafts of the same answer when one is wrong', () => {
    const raw = JSON.stringify({
      version: 1,
      batch_id: 'B1-7Q2X',
      drafts: [
        { ref: '7Q2X-01', subject: 'Hi', body: `Hi,\n\n${WEBSITE_LINK_PLACEHOLDER}` },
        { ref: '7Q2X-02', subject: 'Hi', body: 'Hi, no link' },
      ],
    });
    const r = parseExternalResponse(raw, { ...batch, refs: ['7Q2X-01', '7Q2X-02'] });
    expect(r.ok && r.drafts.map((d) => d.problems.length)).toEqual([0, 1]);
  });
});

describe('Built-in AI', () => {
  const request: DraftRequest = {
    step: 'initial',
    purpose: 'Roles',
    brief: '',
    senderName: null,
    recipient: [],
    facts: [],
    samples: [],
    threadSubject: null,
    allowedLinks: [],
    websiteLink: true,
  };
  const out = (body: string) => JSON.stringify({ subject: 'Hello', body });

  it('asks for the placeholder and accepts it exactly once', () => {
    expect(buildDraftPrompt(request)).toContain('Include the literal placeholder {{portfolio_link}} exactly once.');
    expect(parseDraftOutput(out(`My work: ${WEBSITE_LINK_PLACEHOLDER}`), request)).toMatchObject({ ok: true });
    expect(parseDraftOutput(out('No link'), request)).toEqual({ ok: false, problem: 'website_link' });
    expect(parseDraftOutput(out(`${WEBSITE_LINK_PLACEHOLDER} ${WEBSITE_LINK_PLACEHOLDER}`), request)).toEqual({
      ok: false,
      problem: 'website_link',
    });
    expect(parseDraftOutput(out(`My work: ${M1}`), request)).toEqual({ ok: false, problem: 'website_link' });
    const off = { ...request, websiteLink: false };
    expect(parseDraftOutput(out(`My work: ${WEBSITE_LINK_PLACEHOLDER}`), off)).toEqual({
      ok: false,
      problem: 'placeholder',
    });
  });
});
