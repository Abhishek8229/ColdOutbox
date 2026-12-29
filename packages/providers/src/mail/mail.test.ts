import { describe, expect, it } from 'vitest';
import { classifyGoogleError, gmailBody, normalizeGmailMessage } from './google.ts';
import { classifyMsalError, normalizeGraphMessage } from './microsoft.ts';
import { MailProviderError } from './types.ts';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

describe('Gmail normalisation', () => {
  it('reads headers, labels and versions', () => {
    const m = normalizeGmailMessage({
      id: 'm1',
      threadId: 't1',
      historyId: '1234',
      internalDate: '1797000000000',
      labelIds: ['INBOX', 'UNREAD'],
      payload: {
        headers: [
          { name: 'From', value: '"Lena Lead" <Lena@Client.test>' },
          { name: 'To', value: 'me@alpha.test' },
          { name: 'Subject', value: 'Re: Hello\u202E' },
          { name: 'Message-ID', value: '<ABC@client.test>' },
          { name: 'In-Reply-To', value: '<prev@alpha.test>' },
          { name: 'References', value: '<root@alpha.test> <prev@alpha.test>' },
          { name: 'Date', value: 'Mon, 30 Nov 2026 10:00:00 +0000' },
        ],
      },
    });
    expect(m).toMatchObject({
      providerMessageId: 'm1',
      providerThreadId: 't1',
      version: 1234,
      internetMessageId: '<abc@client.test>',
      inReplyTo: '<prev@alpha.test>',
      references: ['<root@alpha.test>', '<prev@alpha.test>'],
      from: { address: 'lena@client.test', name: 'Lena Lead' },
      subject: 'Re: Hello',
      unread: true,
      folder: 'inbox',
      draft: false,
    });
    expect(normalizeGmailMessage({ id: 'x', threadId: 't', labelIds: ['TRASH', 'INBOX'] })?.folder).toBe('trash');
    expect(normalizeGmailMessage({ id: 'x', threadId: 't', labelIds: ['SENT'] })?.folder).toBe('sent');
    expect(normalizeGmailMessage({ id: 'x', threadId: 't', labelIds: [] })?.folder).toBe('archive');
    expect(normalizeGmailMessage({ id: 'x' })).toBeNull();
  });

  it('takes the text part, ignores attachments, falls back to cleaned HTML', () => {
    expect(
      gmailBody({
        mimeType: 'multipart/mixed',
        parts: [
          { mimeType: 'text/plain', filename: 'notes.txt', body: { data: b64('attachment text'), size: 15 } },
          {
            mimeType: 'multipart/alternative',
            parts: [
              { mimeType: 'text/plain', filename: '', body: { data: b64('Plain body'), size: 10 } },
              { mimeType: 'text/html', filename: '', body: { data: b64('<p>HTML body</p>'), size: 16 } },
            ],
          },
        ],
      }),
    ).toEqual({ text: 'Plain body', truncated: false });
    expect(
      gmailBody({
        mimeType: 'text/html',
        filename: '',
        body: { data: b64('<script>x</script><b>Only</b>'), size: 30 },
      }),
    ).toEqual({ text: 'Only', truncated: false });
    expect(gmailBody({ mimeType: 'image/png', filename: 'a.png', body: { size: 3 } })).toBeNull();
  });

  it('maps errors to fixed kinds without provider text', () => {
    const err = (status: number, data: unknown, headers: Record<string, string> = {}) => ({
      response: { status, data, headers: { get: (n: string) => headers[n] ?? null } },
    });
    expect(classifyGoogleError(err(400, { error: 'invalid_grant' })).kind).toBe('auth_revoked');
    expect(classifyGoogleError(err(400, { error: 'invalid_grant' }), 'token').kind).toBe('invalid_grant_code');
    expect(classifyGoogleError(err(400, { error: 'admin_policy_enforced' })).kind).toBe('admin_policy');
    const limited = classifyGoogleError(
      err(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, { 'retry-after': '30' }),
    );
    expect([limited.kind, limited.retryAfterSeconds]).toEqual(['rate_limited', 30]);
    expect(classifyGoogleError(err(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } })).kind).toBe(
      'permission_missing',
    );
    expect(classifyGoogleError(err(404, {}), 'history').kind).toBe('history_expired');
    expect(classifyGoogleError(err(404, {})).kind).toBe('not_found');
    expect(classifyGoogleError(err(502, {})).kind).toBe('unavailable');
    expect(classifyGoogleError({ code: 'ECONNREFUSED' }).kind).toBe('network');
    expect(classifyGoogleError(new Error('token ya29.secret leaked')).message).not.toContain('ya29');
  });
});

describe('Graph normalisation', () => {
  const folder = { id: 'f-inbox', name: 'Inbox', wellKnown: 'inbox' };
  it('reads a delta item', () => {
    const m = normalizeGraphMessage(
      {
        id: 'AAMk1',
        conversationId: 'conv1',
        internetMessageId: '<X@client.test>',
        subject: 'Hello',
        from: { emailAddress: { name: 'Lena', address: 'lena@client.test' } },
        toRecipients: [{ emailAddress: { address: 'me@gamma.test' } }],
        ccRecipients: [{ emailAddress: { address: 'not-an-address' } }],
        receivedDateTime: '2026-11-30T10:00:00Z',
        sentDateTime: '2026-11-30T09:59:00Z',
        isRead: false,
        isDraft: false,
        lastModifiedDateTime: '2026-11-30T10:05:00Z',
      },
      folder,
    );
    expect(m).toMatchObject({
      providerMessageId: 'AAMk1',
      providerThreadId: 'conv1',
      version: Date.parse('2026-11-30T10:05:00Z'),
      internetMessageId: '<x@client.test>',
      unread: true,
      folder: 'inbox',
      providerFolderId: 'f-inbox',
      cc: [],
    });
    expect(normalizeGraphMessage({ id: 'x', conversationId: 'c', receivedDateTime: 'nope' }, folder)).toBeNull();
    expect(
      normalizeGraphMessage(
        { id: 'x', conversationId: 'c', receivedDateTime: '2026-11-30T10:00:00Z' },
        { id: 'f', name: 'Clients', wellKnown: null },
      )?.folder,
    ).toBe('other');
  });

  it('maps MSAL errors to fixed kinds', () => {
    const e = (message: string, errorCode = '') => Object.assign(new Error(message), { errorCode });
    expect(classifyMsalError(e('AADSTS65001: consent', 'invalid_grant'), 'silent').kind).toBe('permission_missing');
    expect(classifyMsalError(e('AADSTS53003: blocked by conditional access'), 'silent').kind).toBe('admin_policy');
    expect(classifyMsalError(e('AADSTS70008: expired', 'invalid_grant'), 'token').kind).toBe('invalid_grant_code');
    expect(classifyMsalError(e('AADSTS50173: revoked', 'invalid_grant'), 'silent').kind).toBe('auth_revoked');
    expect(classifyMsalError(new MailProviderError('network'), 'silent').kind).toBe('network');
    expect(classifyMsalError(e('weird'), 'silent').kind).toBe('unexpected');
  });
});
