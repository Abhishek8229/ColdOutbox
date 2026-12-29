import { linksIn } from './template.ts';

/**
 * Rule-based message checks (1.15, 2.14). Ordinary, deterministic rules; no
 * model is involved.
 *
 * - Blocking problems keep a message from existing for approval: tracking
 *   links or parameters, shortened links, images, hidden characters. They are
 *   product rules (no tracking, plain text, direct links) and cannot be
 *   acknowledged away.
 * - Warnings are advice. A person can tick "I reviewed this warning" for that
 *   exact version and continue. Changing the text asks again. A warning
 *   acknowledgment never changes permission, suppression, sender limits or
 *   any other safety rule.
 */

export const BLOCKING_RULES = ['tracking_parameter', 'shortened_link', 'image_or_pixel', 'hidden_characters'] as const;
export type BlockingRule = (typeof BLOCKING_RULES)[number];

export const WARNING_RULES = [
  'subject_all_caps',
  'shouting',
  'exclamations',
  'repeated_punctuation',
  'too_many_links',
  'spam_phrases',
  'long_subject',
  'long_body',
  'html_markup',
  'blank_lines',
  'no_opt_out',
  'reply_style_subject',
  // Set by the draft evaluation, not by a text rule (see recipient-basis.ts).
  'recipient_changed',
  'recipient_unverified',
] as const;
export type WarningRule = (typeof WARNING_RULES)[number];

export const QUALITY_TEXT: Record<BlockingRule | WarningRule, { label: string; explanation: string }> = {
  tracking_parameter: {
    label: 'Tracking parameters in a link',
    explanation:
      'A link carries analytics parameters such as utm_source or gclid. ColdOutbox sends direct links only. Remove the parameters.',
  },
  shortened_link: {
    label: 'Shortened link',
    explanation:
      'A link shortener hides the destination and usually counts clicks. Use the full, direct address instead.',
  },
  image_or_pixel: {
    label: 'Image or pixel',
    explanation: 'Messages are plain text. An image tag can act as a tracking pixel and is not allowed.',
  },
  hidden_characters: {
    label: 'Hidden characters',
    explanation:
      'Invisible characters (zero-width spaces, direction marks) can act as hidden markers. Retype the affected text.',
  },
  subject_all_caps: {
    label: 'Subject in capitals',
    explanation: 'The subject is all capitals. It reads as shouting and many filters treat it as spam.',
  },
  shouting: {
    label: 'Many words in capitals',
    explanation: 'Several words are written in capitals. Consider normal case.',
  },
  exclamations: {
    label: 'Exclamation marks',
    explanation: 'The message uses several exclamation marks, or the subject has one. It can read as pushy.',
  },
  repeated_punctuation: {
    label: 'Repeated punctuation',
    explanation: 'Sequences such as "!!", "??" or "$$$" look like promotional mail.',
  },
  too_many_links: {
    label: 'Many links',
    explanation: 'The message has more than three links, including the signature. Fewer links read as more personal.',
  },
  spam_phrases: {
    label: 'Promotional wording',
    explanation: 'Phrases such as "act now" or "100% free" are typical of bulk promotions.',
  },
  long_subject: { label: 'Long subject', explanation: 'The subject is longer than 80 characters and may be cut off.' },
  long_body: {
    label: 'Long message',
    explanation: 'The message is longer than about 250 words. Short first messages are easier to answer.',
  },
  html_markup: {
    label: 'HTML markup',
    explanation: 'The text contains HTML tags. Messages are sent as plain text, so the tags would show as written.',
  },
  blank_lines: {
    label: 'Unusual spacing',
    explanation: 'The message has three or more blank lines in a row, or long runs of spaces.',
  },
  reply_style_subject: {
    label: 'Subject looks like a reply',
    explanation:
      'A first message starting with "Re:" or "Fwd:" suggests a conversation that never happened. Use a plain subject.',
  },
  recipient_changed: {
    label: 'Recipient details changed',
    explanation:
      'These details changed after the text for this person was exported to an AI tool, so it may be out of date. Read it against their current details, edit it, or discard it and write it again.',
  },
  recipient_unverified: {
    label: 'Recipient details not verified',
    explanation:
      'This text came from a batch prepared before ColdOutbox recorded recipient details, so a change cannot be ruled out. Read it against their current details before approving it.',
  },
  no_opt_out: {
    label: 'No way to opt out mentioned',
    explanation:
      'Nothing tells the person how to stop further messages. A plain line such as "Reply stop and I will not write again" is enough.',
  },
};

export interface QualityFinding {
  code: BlockingRule | WarningRule;
  blocking: boolean;
  field: 'subject' | 'body';
  /** A short excerpt that triggered the rule, when useful. */
  sample: string | null;
}

const TRACKING_PARAMS =
  /^(utm_[a-z_]+|gclid|gbraid|wbraid|dclid|fbclid|msclkid|yclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi|__hssc|__hstc|hsctatracking|mkt_tok|trk|trkcampaign|oly_enc_id|oly_anon_id|vero_id|vero_conv|sc_cid|ck_subscriber_id|_kx|ttclid|li_fat_id|twclid|s_cid|ml_subscriber|ml_subscriber_hash)$/i;

const SHORTENERS = new Set([
  'bit.ly',
  'bitly.com',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'ow.ly',
  'buff.ly',
  'is.gd',
  'v.gd',
  'rebrand.ly',
  'cutt.ly',
  'shorturl.at',
  'lnkd.in',
  'rb.gy',
  't.ly',
  'tiny.cc',
  'bl.ink',
  'soo.gd',
  's.id',
  'trib.al',
  'dlvr.it',
  'clck.ru',
  'shorte.st',
  'adf.ly',
  'qr.ae',
  'po.st',
  'mcaf.ee',
  'hubs.ly',
  'hubs.la',
  'lnk.to',
  'linktr.ee',
]);

/** A link shortener or link-in-bio service: hides the destination and usually counts clicks. */
export const isShortenerHost = (host: string): boolean => SHORTENERS.has(host.toLowerCase().replace(/^www\./, ''));

/** Analytics or click-tracking parameter names (utm_source, gclid and similar). */
export const isTrackingParam = (key: string): boolean => TRACKING_PARAMS.test(key);

const SPAM_PHRASES = [
  'act now',
  '100% free',
  'risk-free',
  'risk free',
  'guaranteed',
  'click here',
  'limited time',
  'winner',
  'congratulations',
  'cash bonus',
  'no obligation',
  'urgent response',
  'once in a lifetime',
  'double your',
  'earn money',
  'best price',
  'buy now',
  'order now',
  'special promotion',
  'this is not spam',
];

const OPT_OUT =
  /\b(unsubscribe|opt[ -]?out|reply\s+["'“”‘’]?(stop|no|unsubscribe)|not interested|stop (hearing|receiving|getting)|won'?t (write|email|contact)|will not (write|email|contact)|no more (emails|messages)|let me know if you('| a)?d (rather|prefer) not)\b/i;

const HIDDEN = /[\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069\u00AD]/;

function hostOf(link: string): string | null {
  try {
    return new URL(link.startsWith('www.') ? `https://${link}` : link).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function trackingParam(link: string): string | null {
  try {
    const url = new URL(link.startsWith('www.') ? `https://${link}` : link);
    for (const key of url.searchParams.keys()) if (TRACKING_PARAMS.test(key)) return key;
    // Parameters hidden in the fragment (#utm_source=…) count as well.
    const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
    for (const key of hash.keys()) if (TRACKING_PARAMS.test(key)) return key;
  } catch {
    return null;
  }
  return null;
}

const letters = (v: string) => v.replace(/[^\p{L}]/gu, '');

/** A reply or forward prefix, which a first message must not imitate. */
export const REPLY_STYLE_SUBJECT = /^\s*(re|fw|fwd|aw|wg)\s*:/i;

/**
 * Run every rule on one message's subject and full body (with signature). `first`: the message starts a new
 * conversation.
 */
export function checkMessage(subject: string, body: string, options: { first?: boolean } = {}): QualityFinding[] {
  const out: QualityFinding[] = [];
  const add = (code: QualityFinding['code'], field: QualityFinding['field'], sample: string | null = null) => {
    if (out.some((f) => f.code === code && f.field === field)) return;
    out.push({
      code,
      blocking: (BLOCKING_RULES as readonly string[]).includes(code),
      field,
      sample: sample ? sample.slice(0, 80) : null,
    });
  };
  for (const [field, value] of [
    ['subject', subject],
    ['body', body],
  ] as const) {
    for (const link of linksIn(value)) {
      const param = trackingParam(link);
      if (param) add('tracking_parameter', field, param);
      const host = hostOf(link);
      if (host && SHORTENERS.has(host)) add('shortened_link', field, host);
    }
    if (/<\s*img\b|\bsrc\s*=\s*["']?https?:|\[img\]/i.test(value)) add('image_or_pixel', field);
    if (HIDDEN.test(value)) add('hidden_characters', field);
    if (/<\/?[a-z][a-z0-9]*(\s[^<>]*)?>/i.test(value) && !/<\s*img\b/i.test(value)) add('html_markup', field);
    if (/!!|\?\?|\$\$|!\?|\?!/.test(value)) add('repeated_punctuation', field);
    const lower = value.toLowerCase();
    const phrase = SPAM_PHRASES.find((p) => lower.includes(p));
    if (phrase) add('spam_phrases', field, phrase);
  }
  const subjectLetters = letters(subject);
  if (subjectLetters.length >= 4 && subjectLetters === subjectLetters.toUpperCase() && /\p{Lu}/u.test(subjectLetters))
    add('subject_all_caps', 'subject', subject);
  if (subject.includes('!')) add('exclamations', 'subject');
  if (options.first && REPLY_STYLE_SUBJECT.test(subject)) add('reply_style_subject', 'subject', subject);
  if ((body.match(/!/g) ?? []).length > 2) add('exclamations', 'body');
  const capsWords = (body.match(/\b\p{Lu}{4,}\b/gu) ?? []).filter(
    (w) => !/^(HTTP|HTTPS|HTML|JSON|ASAP|CEO|CTO)$/.test(w),
  );
  if (capsWords.length > 3) add('shouting', 'body', capsWords.slice(0, 3).join(' '));
  if (linksIn(body).length > 3) add('too_many_links', 'body', `${String(linksIn(body).length)} links`);
  if (subject.length > 80) add('long_subject', 'subject');
  if (body.split(/\s+/).filter(Boolean).length > 250) add('long_body', 'body');
  if (/\n\s*\n\s*\n\s*\n/.test(body) || / {6,}/.test(body)) add('blank_lines', 'body');
  if (body.trim() && !OPT_OUT.test(body)) add('no_opt_out', 'body');
  return out;
}

/** Warnings only (the ones a person may acknowledge). */
export const warningsOf = (findings: QualityFinding[]) => findings.filter((f) => !f.blocking);
export const blockersOf = (findings: QualityFinding[]) => findings.filter((f) => f.blocking);

/**
 * The blocking rules alone, for each person's rendered draft: a lead's own
 * field (a website with tracking parameters, an invisible character) can add
 * what the template did not have. Cheap enough for every draft of a large
 * audience.
 */
export function blockingFindings(subject: string, body: string): QualityFinding[] {
  const out: QualityFinding[] = [];
  const text = `${subject}\n${body}`;
  for (const link of linksIn(text)) {
    const param = trackingParam(link);
    if (param && !out.some((f) => f.code === 'tracking_parameter'))
      out.push({ code: 'tracking_parameter', blocking: true, field: 'body', sample: param });
    const host = hostOf(link);
    if (host && SHORTENERS.has(host) && !out.some((f) => f.code === 'shortened_link'))
      out.push({ code: 'shortened_link', blocking: true, field: 'body', sample: host });
  }
  if (/<\s*img\b|\[img\]/i.test(text))
    out.push({ code: 'image_or_pixel', blocking: true, field: 'body', sample: null });
  if (HIDDEN.test(text)) out.push({ code: 'hidden_characters', blocking: true, field: 'body', sample: null });
  return out;
}

/** Placeholders removed, so rules judge the person's own wording, not field names. */
export const withoutPlaceholders = (value: string): string => value.replace(/\{\{[^{}]*\}\}/g, '');
