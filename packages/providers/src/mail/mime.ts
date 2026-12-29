import { randomBytes } from 'node:crypto';
import { headerSafe } from '@coldoutbox/core';
import type { OutboundMessage } from './types.ts';

/**
 * A plain-text RFC 5322 message for the Gmail API's messages.send. UTF-8 body
 * in base64, an RFC 2047 encoded subject and display name when needed, and
 * only the headers a normal message has: From, To, Subject, Date,
 * Message-ID, MIME headers, In-Reply-To and References, plus List-Unsubscribe
 * for one-click opt-out. The Message-ID is random per message, as every mail
 * program makes one; it is never per recipient and never used for tracking.
 * No tracking header and no hidden marker. Every header value is one line, so
 * text can never start a new header. Used for Gmail's messages.send and
 * Graph's sendMail alike.
 */

const ascii = (v: string) => /^[\x20-\x7e]*$/.test(v);

function encodeWord(value: string): string {
  const clean = headerSafe(value, 900);
  return ascii(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function mailbox(address: string, name: string | null): string {
  const addr = headerSafe(address, 254).replace(/[<>"\s]/g, '');
  if (!name) return addr;
  const display = headerSafe(name, 120).replace(/["\\]/g, '');
  return ascii(display) ? `"${display}" <${addr}>` : `${encodeWord(display)} <${addr}>`;
}

const messageIdList = (ids: string[]) =>
  ids
    .map((id) => headerSafe(id, 300).replace(/\s/g, ''))
    .filter((id) => /^<[^<>]+>$/.test(id))
    .slice(-20)
    .join(' ');

export function buildMime(m: OutboundMessage): string {
  // Website attribution only: the same text as plain text and as simple HTML, so the website's
  // name stays as written and still links with the mailbox's code. Random boundary, never per recipient.
  const boundary = m.html ? `=_alt_${randomBytes(12).toString('hex')}` : null;
  const lines = [
    `From: ${mailbox(m.from.address, m.from.name)}`,
    `To: ${mailbox(m.to, null)}`,
    `Subject: ${encodeWord(m.subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageIdList([m.messageId])}`,
    'MIME-Version: 1.0',
    ...(boundary
      ? [`Content-Type: multipart/alternative; boundary="${boundary}"`]
      : ['Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64']),
  ];
  const inReplyTo = m.inReplyTo ? messageIdList([m.inReplyTo]) : '';
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  const refs = messageIdList(m.references);
  if (refs) lines.push(`References: ${refs}`);
  if (
    m.listUnsubscribe &&
    /^https:\/\/[^\s<>]+$|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[^\s<>]*$/.test(m.listUnsubscribe)
  ) {
    lines.push(`List-Unsubscribe: <${m.listUnsubscribe}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  }
  const encode = (v: string) =>
    Buffer.from(v.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  if (!boundary || !m.html) return `${lines.join('\r\n')}\r\n\r\n${encode(m.body)}\r\n`;
  const part = (type: string, value: string) =>
    [
      `--${boundary}`,
      `Content-Type: ${type}; charset="UTF-8"`,
      'Content-Transfer-Encoding: base64',
      '',
      encode(value),
    ].join('\r\n');
  return `${lines.join('\r\n')}\r\n\r\n${part('text/plain', m.body)}\r\n${part('text/html', m.html)}\r\n--${boundary}--\r\n`;
}
