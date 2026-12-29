import { describe, expect, it } from 'vitest';
import { composeBody, composeProblems, composeRecipient, scheduleInstant } from './compose.ts';
import { limitReached, type LimitCounts } from './dispatch.ts';

const zero: LimitCounts = {
  workspace: 0,
  mailbox: 0,
  domain: 0,
  campaignMailbox: 0,
  campaignDomain: 0,
  campaign: 0,
  company: 0,
  contact: 0,
};

describe('compose rules', () => {
  it('adds the signature exactly once', () => {
    expect(composeBody('Hi Ana,\n\nThanks.\n\n', 'Sam\nExample Ltd')).toBe('Hi Ana,\n\nThanks.\n\nSam\nExample Ltd');
    // Already ending with it (pasted or reopened): not added again.
    expect(composeBody('Hi Ana,\n\nThanks.\n\nSam\nExample Ltd\n', 'Sam\nExample Ltd')).toBe(
      'Hi Ana,\n\nThanks.\n\nSam\nExample Ltd',
    );
    expect(composeBody(composeBody('Hello', 'Sam'), 'Sam')).toBe('Hello\n\nSam');
    expect(composeBody('Hello\r\n', '  ')).toBe('Hello');
    // A word that merely ends like the signature is not the signature.
    expect(composeBody('I am Sam', 'Sam')).toBe('I am Sam\n\nSam');
  });

  it('validates one recipient and the required fields, with the plain-text rules', () => {
    expect(composeRecipient('Ana@Example.COM ')).toEqual({
      ok: true,
      email: 'Ana@example.com',
      key: 'ana@example.com',
    });
    expect(composeRecipient('a@example.com, b@example.com').ok).toBe(false);
    expect(composeRecipient('not-an-address').ok).toBe(false);
    const fields = composeProblems({ mailboxId: null, recipient: '', subject: '', body: '', signature: '' }).map(
      (p) => p.field,
    );
    expect(fields).toEqual(['mailbox', 'recipient', 'subject', 'body']);
    const tracked = composeProblems({
      mailboxId: '00000000-0000-4000-8000-000000000000',
      recipient: 'ana@example.com',
      subject: 'Hello',
      body: 'See https://bit.ly/x and https://example.com/?utm_source=mail',
      signature: '',
    });
    expect(tracked.map((p) => p.field)).toEqual(['body', 'body']);
    expect(
      composeProblems({
        mailboxId: '00000000-0000-4000-8000-000000000000',
        recipient: 'ana@example.com',
        subject: 'Hello',
        body: 'Direct link: https://example.com/work',
        signature: 'Sam',
      }),
    ).toEqual([]);
  });

  it('refuses past, too-soon and invalid times and reads the chosen zone', () => {
    const now = Date.UTC(2026, 0, 10, 12, 0);
    expect(scheduleInstant({ date: '2026-01-10', time: '11:59', timeZone: 'UTC' }, now)).toMatchObject({ ok: false });
    expect(scheduleInstant({ date: '2026-01-10', time: '12:00', timeZone: 'UTC' }, now)).toMatchObject({ ok: false });
    expect(scheduleInstant({ date: '2026-01-11', time: '09:00', timeZone: 'Asia/Kolkata' }, now)).toEqual({
      ok: true,
      at: Date.UTC(2026, 0, 11, 3, 30),
      adjusted: false,
    });
    expect(scheduleInstant({ date: '2026-01-11', time: '25:00', timeZone: 'UTC' }, now).ok).toBe(false);
    expect(scheduleInstant({ date: '2026-01-11', time: '09:00', timeZone: 'Not/AZone' }, now).ok).toBe(false);
    expect(scheduleInstant({ date: '2028-01-11', time: '09:00', timeZone: 'UTC' }, now).ok).toBe(false);
    // A wall time the clocks skip moves to the next valid minute, and says so.
    const spring = scheduleInstant(
      { date: '2026-03-29', time: '01:30', timeZone: 'Europe/London' },
      Date.UTC(2026, 2, 1),
    );
    expect(spring).toMatchObject({ ok: true, adjusted: true, at: Date.UTC(2026, 2, 29, 1, 0) });
  });

  it('applies the one-per-person rule to manual emails only when asked, after the global limits', () => {
    const manual = { workspaceDaily: 10, mailboxDaily: 2, domainDaily: 5, campaign: null, contactLimit: true };
    expect(limitReached({ ...zero, contact: 1 }, manual)).toBe('contact');
    expect(limitReached({ ...zero, mailbox: 2, contact: 1 }, manual)).toBe('mailbox');
    expect(limitReached({ ...zero, contact: 1 }, { ...manual, contactLimit: false })).toBeNull();
    expect(limitReached({ ...zero, workspace: 10 }, manual)).toBe('workspace');
  });
});
