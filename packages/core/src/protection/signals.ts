import { addressKey } from '../mail/addresses.ts';

/**
 * Deterministic message signals (S04: 1.08, 1.09, 1.54 and the opt-out hold of
 * 1.14). Every message a mailbox receives is untrusted text; these rules only
 * read it, never follow it. They run before any optional classification and
 * never send anything.
 *
 * - A delivery report (bounce, delay, provider refusal) is recognised by its
 *   sender, subject and report headers, then sorted into a permanent address
 *   failure, a temporary delay, a sender restriction or an unclear result.
 * - An automatic reply is recognised by its headers or an unmistakable
 *   subject, never by body wording alone, so a person who mentions a holiday
 *   in a real reply is still a human reply.
 * - A possible stop request in a human reply is held for a person to confirm.
 */

/** Headers that mark automated mail (RFC 3834, RFC 3464 and common provider headers). */
export interface AutoHeaders {
  autoSubmitted: string | null;
  precedence: string | null;
  xAutoreply: string | null;
  xAutorespond: string | null;
  contentType: string | null;
  failedRecipients: string | null;
}

export const AUTO_HEADER_NAMES = [
  'Auto-Submitted',
  'Precedence',
  'X-Autoreply',
  'X-Autorespond',
  'Content-Type',
  'X-Failed-Recipients',
] as const;

const clip = (value: string | null | undefined, max = 500): string | null =>
  value ? value.replace(/[\r\n]+/g, ' ').slice(0, max) : null;

/** Read the automation headers through a case-insensitive header getter. */
export function autoHeadersFrom(get: (name: string) => string | null | undefined): AutoHeaders {
  return {
    autoSubmitted: clip(get('Auto-Submitted')),
    precedence: clip(get('Precedence')),
    xAutoreply: clip(get('X-Autoreply')),
    xAutorespond: clip(get('X-Autorespond')),
    contentType: clip(get('Content-Type')),
    failedRecipients: clip(get('X-Failed-Recipients'), 2000),
  };
}

export const FAILURE_CATEGORIES = ['permanent', 'temporary', 'sender_restriction', 'unclear'] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export const FAILURE_SCOPES = ['recipient', 'recipient_domain', 'sender', 'sender_domain', 'unknown'] as const;
export type FailureScope = (typeof FAILURE_SCOPES)[number];

export const FAILURE_REASONS = [
  'address_not_found',
  'mailbox_disabled',
  'domain_not_found',
  'mailbox_full',
  'delivery_delayed',
  'provider_limit',
  'sender_blocked',
  'authentication_failed',
  'policy_rejected',
  'message_rejected',
  'unclear',
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface FailureVerdict {
  category: FailureCategory;
  scope: FailureScope;
  reason: FailureReason;
  /** Enhanced status code (RFC 3463) such as 5.1.1, when the report had one. */
  statusCode: string | null;
}

/** What each failure means and what to do next (1.09). Fixed text; nothing from the report is shown. */
export const FAILURE_TEXT: Record<FailureReason, { label: string; explanation: string; action: string }> = {
  address_not_found: {
    label: 'Address does not exist',
    explanation: 'The receiving server said this mailbox does not exist. Sending again will fail the same way.',
    action: 'The address is now on the do-not-contact list. Find a current address from the person, not a guess.',
  },
  mailbox_disabled: {
    label: 'Mailbox disabled',
    explanation: 'The receiving server said this mailbox is disabled or no longer accepts mail.',
    action: 'The address is now on the do-not-contact list. Remove it from future lists.',
  },
  domain_not_found: {
    label: 'Domain cannot receive mail',
    explanation: 'The recipient’s domain does not exist or has no working mail route.',
    action:
      'The address is now on the do-not-contact list. Check the company’s current domain before adding anyone else there.',
  },
  mailbox_full: {
    label: 'Mailbox full',
    explanation: 'The recipient’s mailbox is over its storage limit. The provider may still deliver later.',
    action: 'Reminders to this person are held. Release the hold later, or wait for the provider’s final report.',
  },
  delivery_delayed: {
    label: 'Delivery delayed',
    explanation: 'The provider has not delivered the message yet and is still trying. It is not a failure yet.',
    action:
      'Reminders to this person are held until the provider reports a final result or someone releases the hold. Do not send the message again.',
  },
  provider_limit: {
    label: 'Sending limit reached',
    explanation: 'The mailbox provider refused to send more mail from this mailbox for now (a sending limit or quota).',
    action:
      'This mailbox is on hold. Follow the provider’s instructions and wait for its limit to reset. Never move the work to another mailbox to get around it.',
  },
  sender_blocked: {
    label: 'Sender blocked by its provider',
    explanation: 'The mailbox provider blocked this account or organization from sending, often after suspected spam.',
    action:
      'This mailbox is on hold. Resolve it with the provider’s administrator tools first. Never move the work to another mailbox.',
  },
  authentication_failed: {
    label: 'Sender authentication failed',
    explanation: 'The receiving server refused the message because SPF, DKIM or DMARC did not pass for your domain.',
    action:
      'This sending domain is on hold. Fix the records shown under Domain health, then send a manual test before releasing the hold.',
  },
  policy_rejected: {
    label: 'Refused for spam or reputation',
    explanation:
      'The receiving server refused the message as spam, or because your domain or provider appears on a blocklist.',
    action: 'This sending domain is on hold. Review recent messages and blocklist results before an owner releases it.',
  },
  message_rejected: {
    label: 'Refused for another reason',
    explanation: 'The receiving server refused the message without saying the address is wrong.',
    action: 'Reminders to this person are held for review. Read the report in the mailbox before deciding.',
  },
  unclear: {
    label: 'Unclear result',
    explanation: 'ColdOutbox recognised a delivery report but could not tell what happened.',
    action: 'Reminders to this person are held. Read the report in the mailbox and decide by hand.',
  },
};

export const FAILURE_CATEGORY_LABELS: Record<FailureCategory, string> = {
  permanent: 'Permanent failure',
  temporary: 'Temporary delay',
  sender_restriction: 'Sender restriction',
  unclear: 'Unclear result',
};

const REPORT_SENDERS =
  /^(mailer-daemon|mailerdaemon|postmaster|mail-daemon|mail-delivery-subsystem|maildelivery|microsoftexchange[0-9a-f]*|bounces?|nobody-bounce)$/i;
const REPORT_SUBJECT =
  /^\s*(undeliverable|undelivered mail|undeliverable mail|delivery status notification|mail delivery failed|mail delivery failure|returned mail|delivery failure|failure notice|message not delivered|delivery has failed|non[- ]?delivery|could not be delivered|delivery delayed|delayed mail|warning: could not send|mail system error|message delivery failure)/i;

export interface SignalMessage {
  direction: 'inbound' | 'outbound';
  /** Sender comparison key. */
  from: string | null;
  subject: string;
  headers: AutoHeaders | null;
}

/** True when a message looks like a delivery report and its text should be read to find the recipient. */
export function isDeliveryReportCandidate(m: SignalMessage): boolean {
  if (m.direction !== 'inbound') return false;
  const local = m.from ? m.from.slice(0, m.from.lastIndexOf('@')) : '';
  if (REPORT_SENDERS.test(local)) return true;
  if (REPORT_SUBJECT.test(m.subject)) return true;
  const type = m.headers?.contentType ?? '';
  if (/multipart\/report/i.test(type) && /report-type\s*=\s*"?delivery-status/i.test(type)) return true;
  return Boolean(m.headers?.failedRecipients);
}

const ORIGINAL_MARKERS = [
  /^-{2,}\s*(original message|forwarded message)/im,
  /^-{2,}\s*this is a copy of the message/im,
  /^original message headers:?/im,
  /^-{3,}\s*below this line is a copy of the message/im,
  /^\s*received: from /im,
];

/** The report's own text: the part before the copy of the original message, bounded. */
export function reportText(body: string | null): string {
  if (!body) return '';
  let text = body.slice(0, 20_000);
  for (const marker of ORIGINAL_MARKERS) {
    const found = marker.exec(text);
    if (found && found.index > 0) text = text.slice(0, found.index);
  }
  return text.slice(0, 6_000);
}

const STATUS = /(?<![\d.])([245])\.(\d{1,3})\.(\d{1,3})(?![\d]|\.\d)/g;

function statusCodes(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(STATUS)) {
    const code = `${m[1] ?? ''}.${m[2] ?? ''}.${m[3] ?? ''}`;
    if (!out.includes(code)) out.push(code);
    if (out.length >= 6) break;
  }
  return out;
}

const has = (text: string, pattern: RegExp) => pattern.test(text);

const PROVIDER_LIMIT =
  /(limit for sending|sending limit|daily (user )?sending (quota|limit)|sending quota|exceeded (the|your) (daily|hourly)? ?(sending|message) (limit|quota)|too many (messages|recipients|emails) (sent|from)|rate limit(ed)? (exceeded|reached)|sent too many|message rate|outbound (spam|sending) (limit|restriction))/i;
const SENDER_BLOCKED =
  /(account (has been|is) (suspended|disabled|blocked) (from|for) sending|restricted from sending|blocked from sending|bad outbound sender|banned sender|sending has been (suspended|disabled))/i;
const AUTH_FAILED =
  /(\bdmarc\b.*\b(fail|reject|policy)|\bspf\b.*\b(fail|softfail|not (pass|designated))|\bdkim\b.*\b(fail|invalid|missing)|unauthenticated (email|mail|sender)|not authenticated|authentication (failed|required) for)/i;
const POLICY =
  /(\bspam\b|blocklist|blacklist|block list|black list|\brbl\b|\breputation\b|listed (at|on|in|by)|poor reputation|suspicious|content (rejected|filter)|policy (violation|rejection|reasons)|blocked (using|by|because))/i;
const ADDRESS =
  /(address (not found|couldn'?t be found|was not found|wasn'?t found|unknown|does not exist|doesn'?t exist)|(account|mailbox|user|recipient) (that you tried to reach )?(does not exist|doesn'?t exist|not found|unknown|unavailable|invalid)|no such (user|mailbox|recipient|address)|unknown (user|recipient|mailbox)|user unknown|invalid (recipient|mailbox|address)|recipient address rejected|recipient not found|undeliverable address|mailbox unavailable|couldn'?t be found)/i;
const DISABLED =
  /(mailbox (is )?(disabled|inactive|suspended|deactivated)|account (is )?(disabled|inactive|deactivated))/i;
const DOMAIN =
  /(domain (name )?(not found|does not exist|doesn'?t exist)|host (or domain name )?not found|no mx (record|host)|dns (error|lookup failed|failure)|unrout(e)?able (address|domain)|name or service not known|no route to host)/i;
const FULL =
  /(mailbox (is )?full|over (the )?quota|quota exceeded|exceeded (the )?storage|insufficient (system )?storage|mailbox (is )?over)/i;
const DELAY =
  /(delay(ed)?\b|will (retry|keep trying|try again)|temporar(y|ily)|try again later|not (yet )?been delivered|still trying|deferred|has not been delivered yet)/i;

const AUTH_CODES = new Set([
  '5.7.23',
  '5.7.25',
  '5.7.26',
  '5.7.27',
  '5.7.509',
  '5.7.515',
  '4.7.26',
  '4.7.27',
  '4.7.23',
]);
const POLICY_CODES = new Set(['5.7.28', '5.7.350', '5.7.511', '5.7.512', '5.7.520', '4.7.28', '5.7.606', '5.7.513']);
const SENDER_CODES = new Set(['5.1.8', '5.7.703', '5.7.705', '5.7.708', '5.7.750', '5.7.704']);
const LIMIT_CODES = new Set(['5.4.5', '4.4.5', '5.5.4', '4.7.0']);
const ADDRESS_CODES = new Set(['5.1.1', '5.1.0', '5.1.6', '5.1.10', '5.0.350']);
const DOMAIN_CODES = new Set(['5.1.2', '5.4.4', '5.4.310', '5.4.312']);

const verdict = (
  category: FailureCategory,
  scope: FailureScope,
  reason: FailureReason,
  statusCode: string | null,
): FailureVerdict => ({ category, scope, reason, statusCode });

/**
 * Sort a delivery report (1.09). The order matters: a refusal that names the
 * sender's provider limit, authentication or reputation is about the sender
 * and never blocks the recipient's address; only an explicit "no such
 * address" or a dead domain does.
 */
export function classifyFailure(text: string, subject = ''): FailureVerdict {
  const all = `${subject}\n${text}`;
  const codes = statusCodes(all);
  const pick = (set: Set<string>) => codes.find((c) => set.has(c)) ?? null;
  const first = codes[0] ?? null;

  const sender = pick(SENDER_CODES);
  if (sender || has(all, SENDER_BLOCKED))
    return verdict('sender_restriction', 'sender', 'sender_blocked', sender ?? first);
  const limit = pick(LIMIT_CODES);
  if (
    (limit && limit !== '4.7.0') ||
    has(all, PROVIDER_LIMIT) ||
    (limit === '4.7.0' && /rate|too many|limit/i.test(all))
  )
    return verdict('sender_restriction', 'sender', 'provider_limit', limit ?? first);
  const auth = pick(AUTH_CODES);
  if (auth || has(all, AUTH_FAILED))
    return verdict('sender_restriction', 'sender_domain', 'authentication_failed', auth ?? first);
  const policy = pick(POLICY_CODES);
  const policyCode = codes.find((c) => c.startsWith('5.7.') || c.startsWith('4.7.')) ?? null;
  if (policy || (has(all, POLICY) && (policyCode || !has(all, ADDRESS))))
    return verdict('sender_restriction', 'sender_domain', 'policy_rejected', policy ?? policyCode ?? first);

  const domain = pick(DOMAIN_CODES);
  if (domain || has(all, DOMAIN)) return verdict('permanent', 'recipient_domain', 'domain_not_found', domain ?? first);
  if (codes.includes('5.2.1') || has(all, DISABLED))
    return verdict('permanent', 'recipient', 'mailbox_disabled', codes.includes('5.2.1') ? '5.2.1' : first);
  const address = pick(ADDRESS_CODES);
  if (address || (has(all, ADDRESS) && !(first?.startsWith('4.') ?? false)))
    return verdict('permanent', 'recipient', 'address_not_found', address ?? first);
  const full = codes.find((c) => c === '5.2.2' || c === '4.2.2') ?? null;
  if (full || has(all, FULL)) return verdict('temporary', 'recipient', 'mailbox_full', full ?? first);
  const temporary = codes.find((c) => c.startsWith('4.')) ?? null;
  if (temporary || has(all, DELAY)) return verdict('temporary', 'recipient', 'delivery_delayed', temporary ?? first);
  const permanent = codes.find((c) => c.startsWith('5.')) ?? null;
  if (permanent) return verdict('unclear', 'unknown', 'message_rejected', permanent);
  return verdict('unclear', 'unknown', 'unclear', null);
}

const ADDRESS_IN_TEXT =
  /[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+/gi;

function addressesIn(text: string, limit = 20): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(ADDRESS_IN_TEXT)) {
    const key = addressKey(m[0]);
    if (key && !out.includes(key)) out.push(key);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The recipients a report is about, most reliable first: the X-Failed-Recipients
 * header, then Final-Recipient and Original-Recipient lines (RFC 3464), then
 * the provider's sentence ("wasn't delivered to ..."). Never guessed from other
 * addresses in the text; the caller may fall back to the single lead of the
 * conversation the report arrived in.
 */
export function failedRecipients(headers: AutoHeaders | null, text: string): string[] {
  const out: string[] = [];
  const add = (values: string[]) => {
    for (const v of values) if (!out.includes(v) && out.length < 20) out.push(v);
  };
  if (headers?.failedRecipients) add(addressesIn(headers.failedRecipients));
  for (const m of text.matchAll(/^\s*(?:final|original)-recipient:\s*(?:rfc822\s*;)?\s*(.+)$/gim))
    add(addressesIn(m[1] ?? '', 1));
  if (out.length > 0) return out;
  const sentence =
    /(?:wasn'?t delivered to|was not delivered to|couldn'?t be delivered to|could not be delivered to|not delivered to|delivery to|failed (?:to deliver )?(?:to|for)|undeliverable to|following (?:recipient|address)(?:es|s)?[^:\n]{0,60}:|recipient(?:s)?:)\s*<?([^\s<>]+@[^\s<>,;]+)/gi;
  for (const m of text.matchAll(sentence)) add(addressesIn(m[1] ?? '', 1));
  return out;
}

const AUTO_SUBJECT =
  /^\s*(automatic reply|auto(?:matic)?[- ]?reply|autoreply|auto[- ]?response|auto:|out of (the )?office|ooo\b|away from (the )?office|on vacation|on leave|abwesenheitsnotiz|automatische antwort|réponse automatique|reponse automatique|respuesta automática|respuesta automatica|risposta automatica|resposta automática|resposta automatica|automatisch antwoord|afwezig|frånvaro|autosvar|fravær)/i;
const ABSENCE =
  /(out of (the )?office|\booo\b|on (annual |parental |maternity |paternity |sick |medical |study )?leave|on (vacation|holiday|holidays|annual leave)|away from (the )?(office|my desk|my email)|currently (away|out|travel+ing)|limited access to (my )?e-?mail|(be|i'?m|i am|will be) back (on|in|from)|return(ing)? (to the office )?on|back in the office|i am (away|out)|i'?m (away|out)|will be (out|away)|abwesend|absent|ausser haus|außer haus|vacances|vacaciones|ferie|ferien|urlaub)/i;

export type AutoReplyKind = 'out_of_office' | 'auto_reply';

/**
 * An automatic reply (1.54), from its headers or an unmistakable subject.
 * Wording alone never makes a reply automatic.
 */
export function detectAutoReply(m: SignalMessage, body: string | null): AutoReplyKind | null {
  if (m.direction !== 'inbound') return null;
  const h = m.headers;
  const submitted = (h?.autoSubmitted ?? '').trim().toLowerCase();
  const precedence = (h?.precedence ?? '').trim().toLowerCase();
  const byHeader =
    (submitted !== '' && submitted !== 'no') ||
    Boolean(h?.xAutoreply) ||
    Boolean(h?.xAutorespond) ||
    precedence === 'auto_reply';
  const bySubject = AUTO_SUBJECT.test(m.subject);
  const bulk = precedence === 'bulk' || precedence === 'junk' || precedence === 'list';
  if (!byHeader && !bySubject && !bulk) return null;
  const text = `${m.subject}\n${(body ?? '').slice(0, 4000)}`;
  if ((byHeader || bySubject) && ABSENCE.test(text)) return 'out_of_office';
  return 'auto_reply';
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const MONTH =
  '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';
const TRIGGER =
  /(back|return|returning|in the office|available again|available from|until|till|through|thru|resume|reachable)/i;

const pad = (v: number) => String(v).padStart(2, '0');

function validDate(year: number, month: number, day: number): Date | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 ? d : null;
}

/**
 * The return date an automatic reply states, when it is unambiguous: a date
 * in a sentence about returning or being away until, between the day the
 * reply arrived and 180 days later. Numeric dates count only when day and
 * month cannot be swapped. Otherwise null, and the hold waits for a person.
 */
export function parseReturnDate(body: string | null, subject: string, receivedAt: Date): string | null {
  const text = `${subject}\n${(body ?? '').slice(0, 4000)}`;
  const start = Date.UTC(receivedAt.getUTCFullYear(), receivedAt.getUTCMonth(), receivedAt.getUTCDate());
  const end = start + 180 * 86_400_000;
  const found: number[] = [];
  const consider = (year: number | null, month: number, day: number) => {
    const years = year ? [year] : [receivedAt.getUTCFullYear(), receivedAt.getUTCFullYear() + 1];
    for (const y of years) {
      const d = validDate(y, month, day);
      if (d && d.getTime() >= start && d.getTime() <= end) {
        found.push(d.getTime());
        return;
      }
    }
  };
  for (const sentence of text.split(/(?<=[.!?\n])\s+/).slice(0, 80)) {
    if (!TRIGGER.test(sentence)) continue;
    const s = sentence.toLowerCase();
    for (const m of s.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) consider(Number(m[1]), Number(m[2]), Number(m[3]));
    for (const m of s.matchAll(new RegExp(`\\b${DAY}\\.?\\s+(?:of\\s+)?${MONTH}\\.?,?(?:\\s+(\\d{4}))?`, 'g'))) {
      const month = MONTHS[(m[2] ?? '').slice(0, (m[2] ?? '').startsWith('sept') ? 4 : 3)] ?? 0;
      consider(m[3] ? Number(m[3]) : null, month, Number(m[1]));
    }
    for (const m of s.matchAll(new RegExp(`\\b${MONTH}\\.?\\s+${DAY}(?:,?\\s+(\\d{4}))?\\b`, 'g'))) {
      const month = MONTHS[(m[1] ?? '').slice(0, (m[1] ?? '').startsWith('sept') ? 4 : 3)] ?? 0;
      consider(m[3] ? Number(m[3]) : null, month, Number(m[2]));
    }
    for (const m of s.matchAll(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/g)) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const year = Number(m[3]);
      if (a === b) consider(year, a, b);
      else if (a > 12 && b <= 12) consider(year, b, a);
      else if (b > 12 && a <= 12) consider(year, a, b);
    }
  }
  if (found.length === 0) return null;
  const latest = new Date(Math.max(...found));
  return `${String(latest.getUTCFullYear())}-${pad(latest.getUTCMonth() + 1)}-${pad(latest.getUTCDate())}`;
}

/** The person's own words in a reply: quoted lines and everything after the quoted original removed. */
export function ownWords(body: string | null): string {
  if (!body) return '';
  const all = body.slice(0, 20_000).split(/\r?\n/);
  const lines: string[] = [];
  for (const [i, line] of all.entries()) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*(on .{3,200} wrote:|-{2,}\s*original message|_{10,}|from:\s.+@|sent from my )/i.test(line)) break;
    // A long "On <date>, <name> <address>" attribution that the mail program wrapped onto a second line.
    if (/^\s*on .{3,200}(\d{4}|@).{0,200}$/i.test(line) && /wrote:\s*$/i.test(all[i + 1] ?? '')) break;
    // ColdOutbox's own opt-out line, quoted back without a quote marker, is never the person's wording.
    if (/if you would rather not hear from me again/i.test(line)) continue;
    lines.push(line);
    if (lines.length > 200) break;
  }
  return lines.join('\n').slice(0, 6000);
}

const STOP =
  /\b(unsubscribe|remove me|take me off|stop (e-?mailing|contacting|sending|writing)|do not (contact|e-?mail|email|write to) me|don'?t (contact|e-?mail|email|write to) me|no (more|further) (e-?mails|emails|messages|contact)|no longer (wish|want) to (receive|be contacted|hear)|opt[- ]?out|please stop|not interested,? (please )?(stop|remove))\b/i;

/** A message that is nothing but the instruction, such as the "stop" every campaign footer asks for. */
const BARE_STOP =
  /^(stop|just stop|stop it|stop this|stop now|stop stop|stop( all| these| the)? (e ?mails?|messages?|mails?|contact|contacting|mailing|e ?mailing|emailing|messaging|writing)( to)?( me| us)?|stop sending( me| us)?( these| any( more)?)?( e ?mails?| messages?)?|unsubscribe( me| us)?|remove( me| us)?|remove my (e ?mail|email|address|name|e ?mail address|email address)|(remove|take) (me|us) (off|from)( (your|this|the))?( (mailing|e ?mail|email|contact|distribution))?( (list|database))?|opt ?out|opt me out|no more( e ?mails?| emails?| messages?| mails?)?|(do not|dont|never) (e ?mail|email|contact|message|mail|write to) (me|us)( again| anymore| any more)?)$/;

const FILLER =
  /^(?:(?:please|pls|plz|kindly|thanks|thank you|thank u|thx|cheers|regards|no|nope|ok|okay|sorry|sir|madam|hi|hello|hey)\b ?)+|(?: ?\b(?:please|pls|plz|kindly|thanks|thank you|thank u|thx|cheers|regards|sir|madam))+$/g;

/** Explicit requests inside a longer message. Each names the sender or their address, so ordinary prose is not matched. */
const DIRECTED: RegExp[] = [
  /\b(please|pls|kindly) (stop|quit|cease) (e-?mailing|emailing|mailing|contacting|messaging|writing|sending)\b/,
  /\b(stop|quit|cease) (e-?mailing|emailing|mailing|contacting|messaging|writing to|sending)( (me|us))\b/,
  /\b(do not|don't|dont|never) (e-?mail|email|contact|message|mail|write to) (me|us)\b(?! (until|before|after|on|at|with|about)\b)/,
  /\b(remove|take|delete) (me|us|my (e-?mail|email|address|name|details|contact)( address| details)?) (off|from) (your|this|the|these|all|any)\b/,
  /\bunsubscribe (me|us)\b/,
  /\b(please|pls|kindly) remove me\b/,
  /\bno (more|further) (e-?mails|emails|messages|contact),? please\b/,
  /\bplease,? no (more|further) (e-?mails|emails|messages|contact)\b/,
  /\bi (do not|don't|dont) (want|wish) to (receive|get|hear)\b.{0,40}\b(e-?mails|emails|messages|from you)\b/,
  /\bi no longer (wish|want) to (receive|be contacted|hear from you)\b/,
];
/** "Don't stop", "please don't remove me": the opposite of a request to stop. */
const NEGATED = /\b(don'?t|do not|never|no need to|not) (\w+ ){0,2}(stop|quit|cease|remove|unsubscribe|take me)\b/;
/** A short decline, held for a person rather than recorded as a refusal of all future contact. */
const SHORT_REFUSAL = /\b(not interested|no thank(s| you)|no thanks)\b/;

const plain = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/'/g, '')
    .replace(/[^a-z0-9@ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The first line that says something, after a greeting. */
function firstStatement(words: string): string {
  for (const raw of words.split('\n')) {
    const line = raw
      .trim()
      .replace(/^(hi|hello|hey|dear|good (morning|afternoon|evening))\b[^,:!.\n]{0,40}([,:!.\-–—]\s*|$)/i, '');
    if (plain(line)) return line;
  }
  return '';
}

const isBare = (value: string): boolean => {
  const text = plain(value);
  if (BARE_STOP.test(text)) return true;
  const trimmed = text.replace(FILLER, '').trim();
  return trimmed !== '' && BARE_STOP.test(trimmed);
};

/**
 * `explicit`: the person clearly asked not to be written to again; the refusal is recorded at once.
 * `possible`: wording that may be such a request; contact is held until a person decides.
 */
export type StopRequest = 'explicit' | 'possible';

export function stopRequestIn(subject: string, body: string | null): StopRequest | null {
  const words = ownWords(body);
  const bareSubject = subject.replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, '');
  if (isBare(firstStatement(words)) || (plain(words) === '' && isBare(bareSubject))) return 'explicit';
  for (const sentence of words
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .split(/[.!?;\n]+/)) {
    // "If you no longer want these, ..." describes a choice; it is not this person making it.
    if (/\bif you\b/.test(sentence)) continue;
    if (
      NEGATED.test(sentence) &&
      !/\b(do not|don't|dont|never) (e-?mail|email|contact|message|mail|write)/.test(sentence)
    )
      continue;
    if (DIRECTED.some((p) => p.test(sentence))) return 'explicit';
  }
  if (STOP.test(subject) || STOP.test(words)) return 'possible';
  const short = plain(words);
  if (short.split(' ').length <= 12 && SHORT_REFUSAL.test(short)) return 'possible';
  return null;
}
export type MessageSignal =
  | { kind: 'none' }
  | { kind: 'delivery_report'; verdict: FailureVerdict; recipients: string[] }
  | { kind: 'out_of_office'; returnOn: string | null }
  | { kind: 'auto_reply' }
  | { kind: 'stop_request'; explicit: boolean };

/**
 * One message's signal, from its headers, subject and (when it was read) its
 * text. A person's own request to stop counts whether or not they are a lead:
 * someone written to from Compose can refuse just the same.
 */
export function analyseMessage(m: SignalMessage & { receivedAt: Date }, body: string | null): MessageSignal {
  if (m.direction !== 'inbound') return { kind: 'none' };
  if (isDeliveryReportCandidate(m)) {
    const text = reportText(body);
    return {
      kind: 'delivery_report',
      verdict: classifyFailure(text, m.subject),
      recipients: failedRecipients(m.headers, text),
    };
  }
  const auto = detectAutoReply(m, body);
  if (auto === 'out_of_office')
    return { kind: 'out_of_office', returnOn: parseReturnDate(body, m.subject, m.receivedAt) };
  if (auto === 'auto_reply') return { kind: 'auto_reply' };
  const stop = stopRequestIn(m.subject, body);
  if (stop) return { kind: 'stop_request', explicit: stop === 'explicit' };
  return { kind: 'none' };
}
/** How a kept message is labelled in the inbox: not a human reply. */
export const AUTO_KINDS = ['delivery_report', 'out_of_office', 'auto_reply'] as const;
export type AutoKind = (typeof AUTO_KINDS)[number];

export const AUTO_KIND_LABELS: Record<AutoKind, string> = {
  delivery_report: 'Delivery report',
  out_of_office: 'Out of office',
  auto_reply: 'Automatic reply',
};
