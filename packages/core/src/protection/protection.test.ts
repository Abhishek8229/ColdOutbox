import { describe, expect, it } from 'vitest';
import {
  analyseMessage,
  analyseSpf,
  type SpfResolver,
  type TxtLookup,
  classifyFailure,
  companyGroupKey,
  detectAutoReply,
  evaluateDkim,
  evaluateDmarc,
  evaluateMx,
  evaluateSpf,
  failedRecipients,
  holdApplies,
  isDeliveryReportCandidate,
  grantsSend,
  mailboxReadiness,
  sendingDomainNotes,
  parseReturnDate,
  canRelease,
  blocklistState,
  type AutoHeaders,
} from '../index.ts';

const noHeaders: AutoHeaders = {
  autoSubmitted: null,
  precedence: null,
  xAutoreply: null,
  xAutorespond: null,
  contentType: null,
  failedRecipients: null,
};
const received = new Date('2027-01-04T10:00:00Z');

describe('delivery reports (1.08, 1.09)', () => {
  it('recognises reports by sender, subject and report headers, inbound only', () => {
    const base = { direction: 'inbound' as const, subject: 'Hello', headers: noHeaders };
    expect(isDeliveryReportCandidate({ ...base, from: 'mailer-daemon@googlemail.com' })).toBe(true);
    expect(isDeliveryReportCandidate({ ...base, from: 'a@b.test', subject: 'Undeliverable: Hello' })).toBe(true);
    expect(
      isDeliveryReportCandidate({
        ...base,
        from: 'x@b.test',
        headers: { ...noHeaders, contentType: 'multipart/report; report-type=delivery-status; boundary=x' },
      }),
    ).toBe(true);
    expect(isDeliveryReportCandidate({ ...base, from: 'person@b.test' })).toBe(false);
    expect(isDeliveryReportCandidate({ ...base, direction: 'outbound', from: 'mailer-daemon@b.test' })).toBe(false);
  });

  it('separates permanent address failures, delays, sender restrictions and unclear results', () => {
    expect(classifyFailure('550 5.1.1 The email account that you tried to reach does not exist.')).toMatchObject({
      category: 'permanent',
      scope: 'recipient',
      reason: 'address_not_found',
      statusCode: '5.1.1',
    });
    expect(classifyFailure('Host or domain name not found. DNS error 5.1.2')).toMatchObject({
      category: 'permanent',
      scope: 'recipient_domain',
    });
    expect(classifyFailure('Delivery incomplete. 4.4.1 will retry for 46 more hours')).toMatchObject({
      category: 'temporary',
      reason: 'delivery_delayed',
    });
    expect(classifyFailure('552 5.2.2 The recipient’s mailbox is full')).toMatchObject({
      category: 'temporary',
      reason: 'mailbox_full',
    });
    expect(
      classifyFailure('You have reached a limit for sending mail. 550 5.4.5 Daily user sending limit exceeded.'),
    ).toMatchObject({ category: 'sender_restriction', scope: 'sender', reason: 'provider_limit' });
    expect(
      classifyFailure('550 5.7.26 Unauthenticated email from example.test is not accepted due to DMARC policy'),
    ).toMatchObject({ category: 'sender_restriction', scope: 'sender_domain', reason: 'authentication_failed' });
    expect(classifyFailure('550 5.7.1 Message rejected as spam by Content Filtering')).toMatchObject({
      category: 'sender_restriction',
      reason: 'policy_rejected',
    });
    expect(classifyFailure('Something happened.')).toMatchObject({ category: 'unclear', reason: 'unclear' });
    // An IP address is not a status code.
    expect(classifyFailure('Remote server 192.2.1.5 said nothing useful').statusCode).toBeNull();
  });

  it('finds the failed recipient from headers, report fields or the provider sentence, never guessed', () => {
    expect(failedRecipients({ ...noHeaders, failedRecipients: 'Ana@Client.test' }, '')).toEqual(['ana@client.test']);
    expect(failedRecipients(noHeaders, 'Final-Recipient: rfc822; bo@client.test\nStatus: 5.1.1')).toEqual([
      'bo@client.test',
    ]);
    expect(failedRecipients(noHeaders, "Your message wasn't delivered to cy@client.test because the address")).toEqual([
      'cy@client.test',
    ]);
    expect(failedRecipients(noHeaders, 'Contact help@provider.test for support.')).toEqual([]);
  });

  it('ignores the copy of the original message when reading the reason', () => {
    const body = 'Delivery has failed. 550 5.1.1 user unknown\n----- Original message -----\nPlease buy spam now';
    const s = analyseMessage(
      {
        direction: 'inbound',
        from: 'mailer-daemon@x.test',
        subject: 'Delivery Status Notification (Failure)',
        headers: noHeaders,
        receivedAt: received,
      },
      body,
    );
    expect(s).toMatchObject({
      kind: 'delivery_report',
      verdict: { category: 'permanent', reason: 'address_not_found' },
    });
  });
});

describe('automatic replies (1.54)', () => {
  const msg = (subject: string, headers: AutoHeaders = noHeaders) => ({
    direction: 'inbound' as const,
    from: 'lead@client.test',
    subject,
    headers,
  });

  it('needs headers or an unmistakable subject, never body wording alone', () => {
    expect(detectAutoReply(msg('Re: Hello'), 'I am out of the office next week but happy to talk')).toBeNull();
    expect(detectAutoReply(msg('Automatic reply: Hello'), 'I am out of the office until 12 January.')).toBe(
      'out_of_office',
    );
    expect(
      detectAutoReply(msg('Re: Hello', { ...noHeaders, autoSubmitted: 'auto-replied' }), 'Thanks, ticket #42 opened.'),
    ).toBe('auto_reply');
    expect(detectAutoReply(msg('Re: Hello', { ...noHeaders, autoSubmitted: 'no' }), 'On vacation')).toBeNull();
  });

  it('reads a return date only when it is unambiguous and within 180 days', () => {
    expect(parseReturnDate('I will be back on 12 January 2027.', '', received)).toBe('2027-01-12');
    expect(parseReturnDate('Back on January 15.', '', received)).toBe('2027-01-15');
    expect(parseReturnDate('Returning 2027-02-01.', '', received)).toBe('2027-02-01');
    expect(parseReturnDate('I return on 03/04/2027.', '', received)).toBeNull();
    expect(parseReturnDate('I return on 25/01/2027.', '', received)).toBe('2027-01-25');
    expect(parseReturnDate('Back on 1 March 2030.', '', received)).toBeNull();
    expect(parseReturnDate('I am away with limited access.', '', received)).toBeNull();
  });

  const reply = {
    direction: 'inbound' as const,
    from: 'lead@client.test',
    subject: 'Re: Hello',
    headers: noHeaders,
    receivedAt: received,
  };
  const quoted =
    '\n\nOn Mon, 4 Jan 2027, Sam wrote:\n> Hello\n> If you would rather not hear from me again, reply "stop" and I will not write again.';

  it.each([
    'stop',
    'STOP',
    'Stop.',
    '"stop"',
    'please stop',
    'Stop please',
    'Kindly stop.',
    'Stop it',
    'Hi Sam,\n\nstop\n\nJordan Lee\nHead of Platform',
    'Hi Sam, STOP!',
    'Unsubscribe',
    'unsubscribe me please',
    'remove',
    'Remove me',
    'Please remove me from your list.',
    'Please remove my email',
    'Please remove my address from your list',
    'Never contact me again',
    'Do not email me again.',
    'Stop emailing me.',
    'Thanks for reaching out, but please stop sending me these.',
  ])('reads %j as an explicit refusal', (body) => {
    expect(analyseMessage(reply, `${body}${quoted}`)).toEqual({ kind: 'stop_request', explicit: true });
  });

  it.each(['Not interested', 'No thanks.', 'Please unsubscribe from whatever list this is', 'We might opt out later.'])(
    'holds %j for a person to decide',
    (body) => {
      expect(analyseMessage(reply, `${body}${quoted}`)).toEqual({ kind: 'stop_request', explicit: false });
    },
  );

  it.each([
    'Thanks, noted.',
    'Sounds good!\n> Reply STOP to unsubscribe',
    "Don't stop building, this is great.",
    'Can you stop by the office on Tuesday?',
    'Happy to chat. We had to stop hiring in March but it reopened.',
    'Yes, send me your CV. If you no longer want the role, tell me.',
  ])('leaves the ordinary reply %j alone', (body) => {
    expect(analyseMessage(reply, `${body}${quoted}`)).toEqual({ kind: 'none' });
  });

  it('ignores the footer quoted back without quote marks, and automatic messages that say stop', () => {
    expect(
      analyseMessage(
        reply,
        'Great, talk soon.\nIf you would rather not hear from me again, reply "stop" and I will not write again.',
      ),
    ).toEqual({ kind: 'none' });
    expect(
      analyseMessage({ ...reply, headers: { ...noHeaders, autoSubmitted: 'auto-replied' } }, 'unsubscribe me'),
    ).toEqual({ kind: 'auto_reply' });
    expect(analyseMessage({ ...reply, direction: 'outbound' }, 'stop')).toEqual({ kind: 'none' });
    // A reply that is only a subject line.
    expect(analyseMessage({ ...reply, subject: 'Re: STOP' }, '')).toEqual({ kind: 'stop_request', explicit: true });
  });
});
// The redirect target's lookup never finishes here, so that redirect cannot be followed.
const dns: SpfResolver = {
  txt: (name) =>
    Promise.resolve(
      name === '_spf.google.com'
        ? { kind: 'found', records: ['v=spf1 ip4:192.0.2.0/24 ~all'] }
        : { kind: 'failed', code: 'ETIMEOUT' },
    ),
  mx: () => Promise.resolve({ kind: 'not_found' }),
  address: () => Promise.resolve({ kind: 'not_found' }),
};
const evaluateLookup = async (root: TxtLookup, providers: ('google' | 'microsoft')[]) =>
  evaluateSpf(root, providers, await analyseSpf('send.test', root, dns, providers));
const evaluateRoot = (records: string[], providers: ('google' | 'microsoft')[]) =>
  evaluateLookup({ kind: 'found', records }, providers);

describe('domain health (1.03)', () => {
  it('explains SPF problems', async () => {
    expect((await evaluateRoot(['v=spf1 include:_spf.google.com ~all'], ['google'])).status).toBe('ok');
    expect((await evaluateRoot(['v=spf1 -all', 'v=spf1 ~all'], [])).status).toBe('incorrect');
    expect((await evaluateRoot(['v=spf1 +all'], [])).status).toBe('incorrect');
    expect((await evaluateRoot(['v=spf1 ~all'], ['microsoft'])).status).toBe('incorrect');
    expect((await evaluateRoot(['v=spf1 include:_spf.google.com ?all'], ['google'])).status).toBe('warning');
    expect((await evaluateLookup({ kind: 'none' }, ['google'])).status).toBe('missing');
    expect((await evaluateLookup({ kind: 'failed', code: 'ETIMEOUT' }, ['google'])).status).toBe('unknown');
  });

  it('explains DMARC, DKIM and MX', () => {
    expect(evaluateDmarc({ kind: 'found', records: ['v=DMARC1; p=none; rua=mailto:r@x.test'] }).status).toBe('warning');
    expect(evaluateDmarc({ kind: 'found', records: ['v=DMARC1; p=reject; rua=mailto:r@x.test'] }).status).toBe('ok');
    expect(evaluateDmarc({ kind: 'not_found' }).status).toBe('missing');
    expect(
      evaluateDkim([{ selector: 'google', lookup: { kind: 'found', records: ['v=DKIM1; k=rsa; p=MIIB'] } }]).status,
    ).toBe('ok');
    expect(evaluateDkim([{ selector: 'google', lookup: { kind: 'found', records: ['v=DKIM1; p='] } }]).status).toBe(
      'incorrect',
    );
    expect(evaluateDkim([{ selector: 'google', lookup: { kind: 'not_found' } }]).status).toBe('missing');
    expect(evaluateMx({ kind: 'null_mx' }, ['google']).status).toBe('incorrect');
    expect(evaluateMx({ kind: 'mx', hosts: ['x.mail.protection.outlook.com'] }, ['google']).status).toBe('warning');
  });
});

describe('readiness, holds and blocklists (2.07, 1.17, 2.05)', () => {
  const ready = {
    mailbox: { status: 'connected' as const, coverage: 'complete' as const, lastSuccessAt: received, canSend: true },
    domain: { checkedAt: received, statuses: { spf: 'ok', dkim: 'ok', dmarc: 'ok', mx: 'ok' } as const },
    blocklist: 'not_listed' as const,
    holds: [],
    failures30: { permanent: 0, temporary: 0, senderRestriction: 0, unclear: 0 },
    now: received,
  };

  it('never claims more than the evidence: a hold blocks, missing evidence is incomplete', () => {
    expect(mailboxReadiness(ready).overall).toBe('no_known_problems');
    expect(mailboxReadiness({ ...ready, mailbox: { ...ready.mailbox, canSend: false } }).overall).toBe('incomplete');
    expect(mailboxReadiness({ ...ready, blocklist: 'unconfigured' }).overall).toBe('incomplete');
    expect(mailboxReadiness({ ...ready, holds: [{ reason: 'provider_restriction', scope: 'mailbox' }] }).overall).toBe(
      'blocked',
    );
    expect(mailboxReadiness({ ...ready, domain: { checkedAt: received, statuses: { spf: 'missing' } } }).overall).toBe(
      'needs_attention',
    );
  });

  it('lets only owners release sending holds, and ends an out-of-office hold after its date', () => {
    expect(canRelease('operator', 'mailbox', 'provider_restriction')).toBe(false);
    expect(canRelease('owner', 'domain', 'blocklist_listing')).toBe(true);
    expect(canRelease('operator', 'lead', 'out_of_office')).toBe(true);
    expect(canRelease('reviewer', 'lead', 'delivery_delayed')).toBe(false);
    expect(holdApplies({ reason: 'out_of_office', untilOn: '2027-01-12' }, '2027-01-12')).toBe(true);
    expect(holdApplies({ reason: 'out_of_office', untilOn: '2027-01-12' }, '2027-01-13')).toBe(false);
    expect(holdApplies({ reason: 'provider_restriction', untilOn: null }, '2099-01-01')).toBe(true);
  });

  it('keeps missing, stale and unmonitored blocklist data apart from "not listed"', () => {
    const now = new Date('2027-01-10T00:00:00Z');
    expect(blocklistState(null, now)).toBe('not_monitored');
    expect(blocklistState({ target: 'a.test', listed: [], lastCheckAt: null, active: true }, now)).toBe('not_checked');
    expect(
      blocklistState({ target: 'a.test', listed: [], lastCheckAt: new Date('2027-01-01'), active: true }, now),
    ).toBe('stale');
    expect(
      blocklistState({ target: 'a.test', listed: ['X'], lastCheckAt: new Date('2027-01-09'), active: true }, now),
    ).toBe('listed');
  });

  it('groups companies without lumping public mail users together', () => {
    const base = {
      companyKey: null,
      companyMatch: 'unknown',
      emailDomain: 'acme.test',
      isDisposable: false,
      company: null,
    };
    expect(companyGroupKey({ ...base, companyKey: 'acme.test' })).toBe('acme.test');
    expect(companyGroupKey(base)).toBe('acme.test');
    expect(companyGroupKey({ ...base, companyMatch: 'personal', emailDomain: 'gmail.com' })).toBeNull();
    expect(
      companyGroupKey({ ...base, companyMatch: 'personal', emailDomain: 'gmail.com', company: ' Acme  Corp ' }),
    ).toBe('name:acme corp');
  });
});

describe('send permission in readiness', () => {
  it('reports only granted and currently confirmable permission', () => {
    expect(grantsSend(['https://www.googleapis.com/auth/gmail.readonly'])).toBe(false);
    expect(grantsSend(['https://www.googleapis.com/auth/gmail.send'])).toBe(true);
    expect(grantsSend(['User.Read', 'Mail.Read', 'Mail.Send'])).toBe(true);
    expect(grantsSend(['https://graph.microsoft.com/Mail.Send'])).toBe(true);
    expect(grantsSend(['Mail.Send.Shared'])).toBe(false);
    const item = (status: 'connected' | 'reconnect_required', canSend: boolean) =>
      mailboxReadiness({
        mailbox: { status, coverage: 'complete', lastSuccessAt: new Date(), canSend },
        domain: null,
        blocklist: 'unconfigured',
        holds: [],
        failures30: { permanent: 0, temporary: 0, senderRestriction: 0, unclear: 0 },
        now: new Date(),
      }).items.find((i) => i.key === 'send_permission')?.status;
    expect(item('connected', true)).toBe('ok');
    expect(item('connected', false)).toBe('unknown');
    expect(item('reconnect_required', true)).toBe('unknown');
  });
});

describe('incomplete domain evidence', () => {
  const spf = async (record: string) => (await evaluateRoot([record], ['google'])).status;
  it('never calls a negative include, an unfollowed redirect or a keyless DKIM record healthy', async () => {
    expect(await spf('v=spf1 -include:_spf.google.com -all')).toBe('incorrect');
    expect(await spf('v=spf1 ~include:_spf.google.com ~all')).toBe('incorrect');
    expect(await spf('v=spf1 +include:_spf.google.com -all')).toBe('ok');
    expect(await spf('v=spf1 redirect=_spf.example.net')).toBe('unknown');
    const dkim = (record: string) =>
      evaluateDkim([{ selector: 'google', lookup: { kind: 'found', records: [record] } }]).status;
    expect(dkim('v=DKIM1; k=rsa')).toBe('incorrect');
    expect(dkim('v=DKIM1; k=rsa; p=MIIBIjANBg')).toBe('ok');
  });
});

describe('domain evidence at launch', () => {
  const now = new Date('2026-12-28T00:00:00Z');
  it('names unchecked, failed, unknown and stale records, and domains with neither SPF nor DKIM', () => {
    const r = sendingDomainNotes(
      [
        { domain: 'new.test', checkedAt: null, statuses: {} },
        { domain: 'bare.test', checkedAt: now, statuses: { spf: 'missing', dkim: 'missing', dmarc: 'missing' } },
        { domain: 'slow.test', checkedAt: now, statuses: { spf: 'ok', dkim: 'unknown', dmarc: 'ok' } },
        {
          domain: 'old.test',
          checkedAt: new Date('2026-12-01T00:00:00Z'),
          statuses: { spf: 'ok', dkim: 'ok', dmarc: 'ok' },
        },
      ],
      now,
    );
    expect(r.unauthenticated).toEqual(['bare.test']);
    expect(r.notes.join('\n')).toContain('new.test: SPF, DKIM and DMARC have not been checked yet');
    expect(r.notes.join('\n')).toContain('bare.test: SPF is missing, DKIM is missing, DMARC is missing');
    expect(r.notes.join('\n')).toContain('slow.test: DKIM could not be confirmed');
    expect(r.notes.join('\n')).toContain('old.test: the records were last checked');
  });
});
