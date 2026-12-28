import { describe, expect, it } from 'vitest';
import {
  attributeMessage,
  attributedLinks,
  composeWebsiteMessage,
  attributionFingerprintPart,
  findSiteMentions,
  normalizeSiteHost,
  otherMailboxReference,
  suggestedCode,
} from './attribution.ts';
import { OPT_OUT_FOOTER } from './dispatch.ts';
import { classifyOutreach, performanceNotes, type OutreachFacts } from './outreach.ts';

const site = { host: 'example.com', plainText: 'as_written' as const };
const tail = `\n\n${OPT_OUT_FOOTER}`;

describe('website attribution', () => {
  it('normalises the website a person types', () => {
    expect(normalizeSiteHost('https://www.Example.com/work?x=1')).toBe('example.com');
    expect(normalizeSiteHost('example.com')).toBe('example.com');
    expect(normalizeSiteHost('localhost')).toBeNull();
    expect(normalizeSiteHost('192.168.1.10')).toBeNull();
    expect(normalizeSiteHost('not a site')).toBeNull();
    expect(suggestedCode(2, 1)).toBe('d2m1');
  });

  it('links a bare domain with the sender code and keeps the visible text', () => {
    const out = attributeMessage('My work is at example.com.', tail, site, 'd1m1');
    expect(out.text).toBe(`My work is at example.com.${tail}`);
    expect(out.html).toContain('<a href="https://example.com/?ref=d1m1">example.com</a>.');
    expect(out.links).toEqual(['https://example.com/?ref=d1m1']);
  });

  it('keeps paths, query parameters and fragments, and adds one ref', () => {
    expect(attributedLinks('See https://www.example.com/work?tab=2#top', 'example.com', 'd2m1')).toEqual([
      'https://www.example.com/work?tab=2&ref=d2m1#top',
    ]);
    expect(attributedLinks('(example.com/cv)', 'example.com', 'x')).toEqual(['https://example.com/cv?ref=x']);
  });

  it('leaves an authored ref, other websites, addresses, subdomains and quoted lines alone', () => {
    const text = [
      'Mine: https://example.com/?ref=own',
      'Other: https://other.example/example.com and example.com.evil.net',
      'Mail me at me@example.com or see blog.example.com',
      '> quoted example.com',
    ].join('\n');
    const mentions = findSiteMentions(text, 'example.com', 'd1m1');
    expect(mentions.filter((m) => m.href)).toEqual([]);
    expect(mentions.map((m) => m.skipped)).toEqual(['own_attribution', 'quoted']);
    expect(attributeMessage(text, tail, site, 'd1m1').html).toBeNull();
  });

  it('links every occurrence once, never the opt-out footer, and links other URLs as written', () => {
    const out = attributeMessage('example.com and example.com/a\nhttps://other.example/x', tail, site, 'c');
    expect(out.html?.match(/\?ref=c/g)).toHaveLength(2);
    expect(out.html).toContain('<a href="https://other.example/x">https://other.example/x</a>');
    expect(out.html).toContain(OPT_OUT_FOOTER.replace(/"/g, '&quot;'));
  });

  it('escapes the text in the HTML part', () => {
    const out = attributeMessage('<b>x</b> & example.com', tail, site, 'c');
    expect(out.html).toContain('&lt;b&gt;x&lt;/b&gt; &amp; <a');
  });

  it('shows the full link in plain text only when chosen', () => {
    const full = attributeMessage('Visit example.com today', '', { ...site, plainText: 'full_url' }, 'd1m2');
    expect(full.text).toBe('Visit https://example.com/?ref=d1m2 today');
  });

  it('binds the approval to the sender code only when a link gets one', () => {
    expect(attributionFingerprintPart('No site here', site, 'd1m1')).toBeNull();
    expect(attributionFingerprintPart('example.com', null, null)).toBeNull();
    const a = attributionFingerprintPart('example.com', site, 'd1m1');
    const b = attributionFingerprintPart('example.com', site, 'd1m2');
    expect(a).not.toBeNull();
    expect(a).not.toBe(b);
  });
});

const base: OutreachFacts = {
  suppression: null,
  archived: false,
  priorState: 'none',
  existingConversation: false,
  deliveryReport: false,
  inCurrentAudience: false,
  campaigns: [],
  sentCount: 0,
};

describe('outreach history', () => {
  it('tells never contacted, draft membership and actual sending apart', () => {
    expect(classifyOutreach(base).category).toBe('new');
    const draft = { id: 'c', name: 'Other', status: 'draft' as const, runState: 'not_launched', sent: 0 };
    expect(classifyOutreach({ ...base, campaigns: [draft] }).category).toBe('draft_campaign');
    expect(classifyOutreach({ ...base, campaigns: [{ ...draft, runState: 'running' }] }).category).toBe(
      'active_campaign',
    );
    expect(classifyOutreach({ ...base, campaigns: [{ ...draft, runState: 'completed' }] }).category).toBe(
      'past_campaign',
    );
    expect(classifyOutreach({ ...base, sentCount: 1 }).category).toBe('contacted');
  });

  it('keeps mandatory blocks first, with every other fact as a flag', () => {
    const out = classifyOutreach({ ...base, suppression: 'recipient_request', sentCount: 2, inCurrentAudience: true });
    expect(out.category).toBe('blocked');
    expect(out.flags).toEqual(expect.arrayContaining(['unsubscribed', 'contacted_here', 'in_audience']));
    expect(classifyOutreach({ ...base, priorState: 'bounced' }).category).toBe('blocked');
  });
});

describe('performance notes', () => {
  const quiet = { sent: 0, replies: 0, bounces: 0, visits: null };
  it('stays quiet on small samples and never treats missing analytics as zero', () => {
    expect(performanceNotes({ ...quiet, previous: quiet, peers: quiet })).toEqual([]);
    expect(performanceNotes({ ...quiet, sent: 10, previous: quiet, peers: quiet })).toEqual(['insufficient_data']);
    expect(
      performanceNotes({ sent: 150, replies: 5, bounces: 1, visits: null, previous: quiet, peers: quiet }),
    ).toEqual([]);
  });

  it('flags a mailbox that needs a look', () => {
    const notes = performanceNotes({
      sent: 150,
      replies: 0,
      bounces: 8,
      visits: 0,
      previous: quiet,
      peers: { sent: 150, replies: 5, bounces: 1 },
    });
    expect(notes).toEqual(['high_bounce_rate', 'replies_below_peers', 'no_recorded_visits']);
  });
});

describe('Compose under a mailbox link', () => {
  const link = 'https://example.com/?ref=m1';
  it('links a bare mention to exactly the approved link and leaves everything else as written', () => {
    const out = composeWebsiteMessage(
      'See example.com or http://www.example.com/ and example.com/cv?x=1 and other.example',
      tail,
      site,
      link,
    );
    expect(out.links).toEqual([link]);
    expect(out.html).toContain(`<a href="${link}">example.com</a>`);
    expect(out.html).not.toContain('cv?x=1&');
    expect(out.html).not.toContain('http://www.example.com/?ref');
  });

  it('names a link carrying another mailbox’s code', () => {
    const others = new Set(['m2']);
    expect(otherMailboxReference('At https://example.com/?ref=m2 now', 'example.com', 'm1', others)).toBe(
      'https://example.com/?ref=m2',
    );
    expect(otherMailboxReference('At example.com/?ref=m1', 'example.com', 'm1', others)).toBeNull();
    expect(otherMailboxReference('At example.com/?ref=friend', 'example.com', 'm1', others)).toBeNull();
  });
});
