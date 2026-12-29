import { describe, expect, it } from 'vitest';
import { readAbsence } from './absence.ts';

const jane = { address: 'jane@example.test', firstName: 'Jane', lastName: 'Doe', fullName: null };
const receivedAt = new Date('2027-01-04T09:00:00Z');
const read = (body: string, extra: { senderName?: string; signal?: 'auto_reply' } = {}) =>
  readAbsence(
    {
      signal: extra.signal ?? 'out_of_office',
      senderName: extra.senderName ?? null,
      subject: 'Automatic reply: Hello Jane',
      body,
      receivedAt,
    },
    jane,
  );

describe('who an automatic reply says is away', () => {
  it.each([
    'Jane is away until 12 January 2027.',
    'Thank you for your email. Jane Doe is currently on annual leave and will return on 12 January 2027.',
    'jane@example.test is out of the office until 12 January 2027.',
    'Ms. Doe will be back on 12 January 2027.',
    "I am covering in Jane's absence until 12 January 2027.",
  ])('reads the recipient as away: %s', (body) => {
    expect(read(body)).toMatchObject({ recipient: 'absent', returnOn: '2027-01-12' });
  });

  it('takes only the date stated for the recipient when the sender is away too', () => {
    expect(read('I am away until 20 January 2027. Jane is away until 12 January 2027.')).toEqual({
      recipient: 'absent',
      senderAway: true,
      returnOn: '2027-01-12',
    });
  });

  it.each([
    'I am out of the office until 12 January 2027.',
    'I’m on leave. For urgent matters please contact Jane.',
    'Hello, I will be back on 12 January 2027.\n\nOn Mon, Sam wrote:\n> Jane is away until 3 March 2027.',
  ])('leaves the recipient alone when a colleague is away: %s', (body) => {
    expect(read(body)).toEqual({ recipient: 'no', senderAway: true, returnOn: null });
  });

  it.each([
    'Out of office until 12 January 2027.',
    'She is away until 12 January 2027.',
    'John Doe is away until 12 January 2027.',
    'Jane Smith is on leave.',
    'Our office is closed and we are away.',
  ])('is unclear, without a date: %s', (body) => {
    expect(read(body)).toMatchObject({ recipient: 'unclear', returnOn: null });
  });

  it('is unclear when the sender has the recipient’s full name', () => {
    expect(read('I am away.', { senderName: 'Jane Doe' }).recipient).toBe('unclear');
  });

  it.each([
    'Jane is away this week. Bob is away until 3 March 2027.',
    'Jane Doe is on leave. Our office reopens and Bob will be back on 3 March 2027.',
  ])('never gives the recipient a date stated for someone else: %s', (body) => {
    expect(read(body)).toMatchObject({ recipient: 'absent', returnOn: null });
  });

  it('takes the date from a sentence that carries on about the recipient', () => {
    expect(read('Jane is on leave. She will be back on 12 January 2027.').returnOn).toBe('2027-01-12');
  });

  it('does not read a promise to return a call as an absence', () => {
    expect(read('I am away until 20 January 2027. Jane will return your call.').recipient).toBe('no');
  });

  it('is unclear when the sender is away and so is someone unnamed', () => {
    expect(read('I am on leave. She is away until 3 March 2027.')).toMatchObject({
      recipient: 'unclear',
      returnOn: null,
    });
  });

  it('ignores an acknowledgement that names no absence', () => {
    expect(read('Thank you, Jane Doe will answer your ticket.', { signal: 'auto_reply' }).recipient).toBe('no');
  });
});
