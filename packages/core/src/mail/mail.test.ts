import { describe, expect, it } from 'vitest';
import {
  addressKey,
  cleanBodyText,
  counterparts,
  htmlToText,
  isOutbound,
  isPersonalGoogleAddress,
  matchMessage,
  normalizeMessageId,
  parseAddressList,
  parseMessageIds,
  previewOf,
  retryDelaySeconds,
  safeBody,
  subjectKey,
  MAX_BODY_CHARS,
  type MatchContext,
  type MessageFacts,
} from '../index.ts';

const own = new Set(['me@alpha.test', 'alias@alpha.test']);

function facts(over: Partial<MessageFacts> = {}): MessageFacts {
  return {
    providerThreadId: 't1',
    internetMessageId: '<m1@x.test>',
    inReplyTo: null,
    references: [],
    from: { address: 'lena@client.test', name: 'Lena' },
    to: [{ address: 'me@alpha.test', name: null }],
    cc: [],
    subject: 'Hello',
    ...over,
  };
}

function ctx(over: Partial<MatchContext> = {}): MatchContext {
  return {
    ownAddresses: own,
    leadByAddress: new Map([['lena@client.test', 'lead-1']]),
    outreachSince: new Map([['lena@client.test', null]]),
    conversationByThread: new Map(),
    conversationByMessageId: new Map(),
    conversationsBySubject: new Map(),
    dismissed: new Set(),
    ...over,
  };
}

describe('addresses', () => {
  it('parses header lists with quoted commas and names, keeping exact addresses', () => {
    expect(parseAddressList('"Doe, Jane" <Jane.Doe+x@Client.TEST>, bo@beta.test, not an address')).toEqual([
      { address: 'jane.doe+x@client.test', name: 'Doe, Jane' },
      { address: 'bo@beta.test', name: null },
    ]);
    expect(addressKey('A.B@Example.TEST')).toBe('a.b@example.test');
    expect(parseAddressList('x@y.test, '.repeat(200))).toHaveLength(50);
  });

  it('knows personal Gmail addresses', () => {
    expect(isPersonalGoogleAddress('someone@gmail.com')).toBe(true);
    expect(isPersonalGoogleAddress('someone@googlemail.com')).toBe(true);
    expect(isPersonalGoogleAddress('someone@company.test')).toBe(false);
  });

  it('separates the mailbox from the other participants', () => {
    const f = facts({
      cc: [
        { address: 'alias@alpha.test', name: null },
        { address: 'omar@two.test', name: null },
      ],
    });
    expect(counterparts(f, own)).toEqual(['lena@client.test', 'omar@two.test']);
    expect(isOutbound(f, own)).toBe(false);
    expect(isOutbound(facts({ from: { address: 'alias@alpha.test', name: null } }), own)).toBe(true);
  });
});

describe('reply headers', () => {
  it('reads message IDs in order, without repeats, bounded', () => {
    expect(parseMessageIds('<A@x.test> <b@x.test>\r\n <a@x.test> junk <c@>')).toEqual(['<a@x.test>', '<b@x.test>']);
    const many = Array.from({ length: 50 }, (_, i) => `<id${String(i)}@x.test>`).join(' ');
    const parsed = parseMessageIds(many);
    expect(parsed).toHaveLength(30);
    expect(parsed.at(-1)).toBe('<id49@x.test>');
    expect(normalizeMessageId('no-at-sign')).toBeNull();
    expect(normalizeMessageId(` <X@Y.test> `)).toBe('<x@y.test>');
  });

  it('strips reply prefixes for subject keys only', () => {
    expect(subjectKey('RE: Fwd: AW:  Hello   World')).toBe('hello world');
    expect(subjectKey('Re[2]: hi')).toBe('hi');
  });
});

describe('which messages are kept', () => {
  it('keeps a message from a lead in a new conversation', () => {
    expect(matchMessage('p1', facts(), ctx())).toEqual({
      kind: 'include',
      basis: 'lead_address',
      conversationId: null,
      leadIds: ['lead-1'],
    });
  });

  it('keeps anyone in a known provider thread, with the thread leads', () => {
    const decision = matchMessage(
      'p2',
      facts({ from: { address: 'colleague@client.test', name: null } }),
      ctx({ conversationByThread: new Map([['t1', { id: 'c1', leadIds: ['lead-1'] }]]) }),
    );
    expect(decision).toMatchObject({ kind: 'include', basis: 'thread', conversationId: 'c1', leadIds: ['lead-1'] });
  });

  it('keeps a reply that names a kept message in its headers, even in a new thread', () => {
    const decision = matchMessage(
      'p3',
      facts({ providerThreadId: 't9', from: { address: 'other@x.test', name: null }, references: ['<kept@x.test>'] }),
      ctx({ conversationByMessageId: new Map([['<kept@x.test>', { id: 'c1', leadIds: ['lead-1'] }]]) }),
    );
    expect(decision).toMatchObject({ kind: 'include', basis: 'reply_headers', conversationId: null });
  });

  it('needs outreach to the lead, after it, from or to their own address', () => {
    const since = Date.parse('2026-11-02T00:00:00Z');
    const at = (iso: string) => ({ receivedAt: new Date(iso) });
    const contacted = ctx({ outreachSince: new Map([['lena@client.test', since]]) });
    const excluded = { kind: 'exclude', reason: 'not_work' };
    // A lead never written to: their unrelated mail stays in the mailbox.
    expect(matchMessage('p1', facts(), ctx({ outreachSince: new Map() }))).toEqual(excluded);
    // Mail from before the first message is earlier, unrelated history.
    expect(matchMessage('p1', facts(at('2026-11-01T00:00:00Z')), contacted)).toEqual(excluded);
    expect(matchMessage('p1', facts(at('2026-11-03T00:00:00Z')), contacted)).toMatchObject({ kind: 'include' });
    // Only copied on someone else's message.
    const copied = facts({
      from: { address: 'colleague@other.test', name: null },
      cc: [{ address: 'lena@client.test', name: null }],
      ...at('2026-11-03T00:00:00Z'),
    });
    expect(matchMessage('p1', copied, contacted)).toEqual(excluded);
    // This mailbox writing to them is part of the conversation.
    const outbound = facts({
      from: { address: 'me@alpha.test', name: null },
      to: [{ address: 'lena@client.test', name: null }],
      ...at('2026-11-03T00:00:00Z'),
    });
    expect(matchMessage('p1', outbound, contacted)).toMatchObject({ kind: 'include', leadIds: ['lead-1'] });
  });

  it('never matches by subject alone: a matching subject from a lead domain is held for review', () => {
    const subjectOnly = facts({ from: { address: 'someone@client.test', name: null }, subject: 'Re: Hello' });
    const context = ctx({
      leadByAddress: new Map(),
      conversationsBySubject: new Map([['hello', [{ id: 'c1', leadDomains: ['client.test'] }]]]),
    });
    expect(matchMessage('p4', subjectOnly, context)).toEqual({
      kind: 'review',
      reason: 'subject_only',
      candidateConversationId: 'c1',
    });
    // The same subject from an unrelated domain is not even held.
    expect(matchMessage('p5', { ...subjectOnly, from: { address: 'shop@news.test', name: null } }, context)).toEqual({
      kind: 'exclude',
      reason: 'not_work',
    });
  });

  it('leaves personal and unrelated mail alone, and respects a dismissal', () => {
    const personal = facts({ from: { address: 'friend@home.test', name: null } });
    expect(matchMessage('p6', personal, ctx())).toEqual({ kind: 'exclude', reason: 'not_work' });
    expect(matchMessage('p7', facts(), ctx({ dismissed: new Set(['p7']) }))).toEqual({
      kind: 'exclude',
      reason: 'dismissed',
    });
    // Mail between the mailbox and its own alias is not a work conversation.
    const self = facts({
      from: { address: 'me@alpha.test', name: null },
      to: [{ address: 'alias@alpha.test', name: null }],
    });
    expect(matchMessage('p8', self, ctx())).toEqual({ kind: 'exclude', reason: 'not_work' });
  });
});

describe('untrusted content', () => {
  it('turns HTML into inert text without scripts, styles, remote resources or comments', () => {
    const html = `<html><head><title>T</title><style>p{color:red}</style><script>evil()</script></head>
      <body><!-- hidden --><p>Hello&nbsp;<b>Ana</b> &amp; team</p><img src="https://track.example/p.gif" onerror="x()">
      <iframe src="https://evil.example"></iframe><a href="https://example.com/a">Docs</a><br>Line two
      <ul><li>One</li><li>Two</li></ul><svg><text>no</text></svg>&#x1F600;&#0;&#xD800;</body></html>`;
    const text = cleanBodyText(htmlToText(html));
    expect(text).toContain('Hello Ana & team');
    expect(text).toContain('Docs');
    expect(text).toContain('- One');
    expect(text).toContain('😀');
    expect(text).not.toMatch(/evil|color:red|hidden|track\.example|onerror|<|>|no$/);
  });

  it('removes control, bidi and zero-width characters and bounds the size', () => {
    expect(cleanBodyText('a\u0000b\u202Ec\u200Bd\r\ne\n\n\n\nf')).toBe('abcd\ne\n\nf');
    const big = safeBody({ text: 'x'.repeat(MAX_BODY_CHARS + 10) });
    expect(big.truncated).toBe(true);
    expect(big.text.length).toBe(MAX_BODY_CHARS);
    expect(safeBody({ text: '', html: '<p>From HTML</p>' }).text).toBe('From HTML');
  });

  it('handles an unclosed tag in linear time', () => {
    const started = Date.now();
    htmlToText(`<p>${'<'.repeat(200_000)}`);
    htmlToText(`<script>${'a'.repeat(200_000)}`);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('previews without quoted text', () => {
    expect(previewOf('Thanks!\n> earlier\n> text\nBest')).toBe('Thanks! Best');
  });
});

describe('retries', () => {
  it('backs off exponentially up to an hour and honours Retry-After', () => {
    expect([1, 2, 3, 7, 20].map((n) => retryDelaySeconds(n))).toEqual([60, 120, 240, 3600, 3600]);
    expect(retryDelaySeconds(1, 120)).toBe(120);
    expect(retryDelaySeconds(1, 5)).toBe(30);
    expect(retryDelaySeconds(1, 7200)).toBe(7200);
    expect(retryDelaySeconds(1, 999_999)).toBe(86_400);
  });
});
