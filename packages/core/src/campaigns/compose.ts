import { parseEmail } from '../leads/email.ts';
import { localToUtc } from './calendar.ts';
import { OPT_OUT_FOOTER } from './dispatch.ts';
import { QUALITY_TEXT, blockingFindings } from './quality.ts';

/**
 * Compose: one manually written email to one person, outside any campaign. It is a send intent of
 * kind 'manual' and goes through the same worker checks as every other message: global limits,
 * spacing, do-not-contact, holds and the stop. Pure rules shared by the API, the worker and the page.
 */

export const COMPOSE_LIMITS = {
  subject: 300,
  body: 10_000,
  signature: 2_000,
  recipient: 320,
  message: 12_000,
} as const;

/** A scheduled email must be at least this far ahead when confirmed, and at most this far. */
export const COMPOSE_MIN_LEAD_MS = 60_000;
export const COMPOSE_MAX_AHEAD_MS = 366 * 86_400_000;

const clean = (text: string) => text.replace(/\r\n?/g, '\n');

/**
 * The message text a person confirms: the body, then the signature exactly once. A body that already
 * ends with the signature (pasted, or reopened from an earlier version) does not get it a second time.
 */
export function composeBody(body: string, signature: string): string {
  const main = clean(body).replace(/\s+$/, '');
  const sig = clean(signature).trim();
  if (!sig) return main;
  if (main === sig || main.endsWith(`\n${sig}`)) return main;
  return main ? `${main}\n\n${sig}` : sig;
}

/** The fixed tail every manual email gets, as campaign emails do: a plain way to stop contact. */
export const MANUAL_TAIL = `\n\n${OPT_OUT_FOOTER}`;

export type ComposeField = 'mailbox' | 'recipient' | 'subject' | 'body' | 'signature';

export interface ComposeProblem {
  field: ComposeField;
  text: string;
}

export interface ComposeInput {
  mailboxId: string | null;
  recipient: string;
  subject: string;
  body: string;
  signature: string;
}

/** The address as it will be used, or the reason it cannot be. One address only. */
export function composeRecipient(raw: string): { ok: true; email: string; key: string } | { ok: false; text: string } {
  const value = raw.trim();
  if (!value) return { ok: false, text: 'Enter the recipient’s email address.' };
  if (value.length > COMPOSE_LIMITS.recipient) return { ok: false, text: 'The address is too long.' };
  const parsed = parseEmail(value);
  if (!parsed.ok)
    return {
      ok: false,
      text:
        parsed.problem === 'several_addresses' || parsed.problem === 'several_at'
          ? 'Enter one email address. Compose sends to one person at a time.'
          : 'Enter a valid email address, like name@example.com.',
    };
  return { ok: true, email: parsed.email, key: parsed.key };
}

/** Everything that keeps a composed email from being sent or scheduled (a draft may have any of these). */
export function composeProblems(input: ComposeInput): ComposeProblem[] {
  const out: ComposeProblem[] = [];
  if (!input.mailboxId) out.push({ field: 'mailbox', text: 'Choose the mailbox to send from.' });
  const to = composeRecipient(input.recipient);
  if (!to.ok) out.push({ field: 'recipient', text: to.text });
  if (!input.subject.trim()) out.push({ field: 'subject', text: 'Add a subject.' });
  else if (input.subject.length > COMPOSE_LIMITS.subject)
    out.push({ field: 'subject', text: `Keep the subject under ${String(COMPOSE_LIMITS.subject)} characters.` });
  if (/[\r\n]/.test(input.subject)) out.push({ field: 'subject', text: 'The subject must be one line.' });
  if (!input.body.trim()) out.push({ field: 'body', text: 'Write the message.' });
  else if (input.body.length > COMPOSE_LIMITS.body)
    out.push({ field: 'body', text: `Keep the message under ${COMPOSE_LIMITS.body.toLocaleString('en')} characters.` });
  else if (composeBody(input.body, input.signature).length > COMPOSE_LIMITS.message)
    out.push({ field: 'body', text: 'The message and signature together are too long. Shorten one of them.' });
  if (input.signature.length > COMPOSE_LIMITS.signature)
    out.push({ field: 'signature', text: `Keep the signature under ${String(COMPOSE_LIMITS.signature)} characters.` });
  // The same plain-text rules as every campaign message: direct links only, no tracking, no images.
  for (const f of blockingFindings(input.subject, composeBody(input.body, input.signature)))
    out.push({ field: f.field === 'subject' ? 'subject' : 'body', text: QUALITY_TEXT[f.code].explanation });
  return out;
}

export interface ComposeSchedule {
  /** Local date, YYYY-MM-DD. */
  date: string;
  /** Local wall time, HH:MM (24 hours). */
  time: string;
  timeZone: string;
}

/** The UTC instant of a schedule, or the reason it cannot be used. Past, too soon and too far are refused. */
export function scheduleInstant(
  s: ComposeSchedule,
  now: number,
): { ok: true; at: number; adjusted: boolean } | { ok: false; text: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) return { ok: false, text: 'Choose a date.' };
  const m = /^(\d{2}):(\d{2})$/.exec(s.time);
  if (!m) return { ok: false, text: 'Choose a time.' };
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  if (Number(m[1]) > 23 || Number(m[2]) > 59) return { ok: false, text: 'Choose a valid time.' };
  let at: number;
  let adjusted: boolean;
  try {
    const local = localToUtc(s.date, minutes, s.timeZone);
    at = local.at;
    adjusted = local.adjusted === 'gap';
  } catch {
    return { ok: false, text: 'Choose a valid time zone.' };
  }
  if (!Number.isFinite(at)) return { ok: false, text: 'Choose a valid date.' };
  if (at <= now) return { ok: false, text: 'That time has already passed. Choose a time in the future.' };
  if (at < now + COMPOSE_MIN_LEAD_MS) return { ok: false, text: 'Choose a time at least one minute from now.' };
  if (at > now + COMPOSE_MAX_AHEAD_MS) return { ok: false, text: 'Choose a time within the next year.' };
  return { ok: true, at, adjusted };
}

/** How a manual email is described by its state (never "sent" before the provider accepted it). */
export const MANUAL_STATUS_TEXT = {
  scheduled: 'Scheduled',
  queued: 'Queued for the worker',
  held: 'On hold',
  submitting: 'Sending now',
  accepted: 'Accepted by the provider',
  sent: 'Sent',
  unknown: 'Outcome uncertain',
  failed: 'Not sent: refused by the provider',
  cancelled: 'Cancelled',
} as const;
