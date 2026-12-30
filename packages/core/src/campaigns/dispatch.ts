import type { SequenceStep } from '../leads/followups.ts';
import { addDays, localToUtc, wallTime } from './calendar.ts';
import { nextEligibleTime } from './forecast.ts';
import { safeLimit } from './global-limits.ts';
import { legacySpacingMinutes } from './pacing.ts';
import {
  CONTACT_DAILY_LIMIT,
  LIMIT_CEILINGS,
  WORKSPACE_DAILY_CEILING,
  minutesOf,
  type CampaignSettings,
} from './settings.ts';

/**
 * Dispatch rules (S06). Pure decisions the worker makes immediately before a
 * message is handed to a provider, and the API shows on screen. Inputs are
 * plain values and a clock; nothing here talks to a database or a provider.
 *
 * Three separate decisions govern each email (PRD.md, "What approval means"):
 * the person is eligible, the exact message is approved, and sending is still
 * safe at the moment of dispatch. This module covers the third.
 */

/** What kind of outbound message a send intent is. Every kind goes through the same worker checks. */
export const SEND_KINDS = ['campaign', 'reply', 'placement_test', 'manual'] as const;
export type SendKind = (typeof SEND_KINDS)[number];

/**
 * - waiting: a follow-up planned at launch, waiting for evidence that the previous step was sent.
 * - scheduled: due at a time; the worker picks it up then.
 * - held: needs a person (a hold, a changed approval, missing thread evidence).
 * - submitting: committed as in flight; the provider call is happening now.
 * - accepted: the provider accepted it; waiting for the Sent folder to show it.
 * - sent: seen in the mailbox's Sent folder with its conversation.
 * - unknown: the outcome is uncertain. Never retried; a person reconciles it.
 * - failed: the provider definitely refused it. Nothing was sent.
 * - cancelled: will never be sent (a reply, an opt-out, a stop, a cancellation).
 */
export const INTENT_STATUSES = [
  'waiting',
  'scheduled',
  'held',
  'submitting',
  'accepted',
  'sent',
  'unknown',
  'failed',
  'cancelled',
] as const;
export type IntentStatus = (typeof INTENT_STATUSES)[number];

export const OPEN_INTENT_STATUSES: readonly IntentStatus[] = ['waiting', 'scheduled', 'held'];
export const FINAL_INTENT_STATUSES: readonly IntentStatus[] = ['sent', 'failed', 'cancelled'];

export const INTENT_STATUS_TEXT: Record<IntentStatus, string> = {
  waiting: 'Waiting for the previous step',
  scheduled: 'Scheduled',
  held: 'On hold',
  submitting: 'Sending now',
  accepted: 'Accepted by the provider',
  sent: 'Sent',
  unknown: 'Outcome uncertain',
  failed: 'Refused by the provider',
  cancelled: 'Cancelled',
};

export const DISPATCH_HOLD_REASONS = [
  'not_eligible',
  'approval_changed',
  'sender_changed',
  'sender_unavailable',
  'sender_no_send_permission',
  'sender_hold',
  'sender_domain_hold',
  // A scheduled message waiting on its sending domain's DNS records (it stays scheduled and is looked at again).
  'domain_unauthenticated',
  'waiting_for_domain_check',
  'sync_unavailable',
  'sync_incomplete',
  'previous_step_unconfirmed',
  'no_thread',
  'recipient_hold',
  // A scheduled message waiting out a confirmed absence: it stays scheduled and is checked again after the date.
  'waiting_for_return',
  'safety_pause',
  'send_unavailable',
  'mailbox_mode_mismatch',
  'not_authorized',
  'test_address_not_allowed',
  'do_not_contact',
  'schedule_ended',
  'restored_from_backup',
  'confirmation_changed',
  'recipient_bounced',
  'prior_refusal',
  'lead_deleted',
  'website_link_changed',
  'company_hold',
  'no_permission',
  'limits_not_set',
  'permission_expired',
] as const;
export type DispatchHoldReason = (typeof DISPATCH_HOLD_REASONS)[number];

export const DISPATCH_CANCEL_REASONS = [
  'replied',
  'manual_reply',
  'interested',
  'do_not_contact',
  'blocked',
  'bounced',
  'campaign_cancelled',
  'previous_step_cancelled',
  'previous_step_failed',
  'previous_step_uncertain',
  'resolved_not_sent',
  'removed_from_campaign',
  'cancelled_by_user',
  'replaced_by_edit',
  'lead_deleted',
] as const;
export type DispatchCancelReason = (typeof DISPATCH_CANCEL_REASONS)[number];

export const DISPATCH_REASON_TEXT: Record<DispatchHoldReason | DispatchCancelReason, string> = {
  not_eligible: 'The person is no longer eligible. See the pre-launch checks for the reason.',
  approval_changed:
    'The message or plan changed after it was approved. Approve the current version, then choose Apply approvals.',
  sender_changed:
    'The person is now assigned to another mailbox. ColdOutbox never switches mailboxes for a message; review it.',
  sender_unavailable: 'The sending mailbox is disconnected or needs reconnecting.',
  sender_no_send_permission: 'The sending mailbox was connected without send permission. Allow sending first.',
  sender_hold: 'The sending mailbox is on hold (for example a provider restriction).',
  sender_domain_hold: 'The sending domain is on hold.',
  domain_unauthenticated:
    'The sending domain has neither SPF nor DKIM. Fix the records; the message goes once a check confirms one of them.',
  waiting_for_domain_check: 'Waiting for a fresh check of the sending domain’s SPF and DKIM.',
  sync_unavailable: 'The mailbox could not be refreshed before this follow-up, so replies may be missing.',
  sync_incomplete:
    'The mailbox has not finished its first sync, or a message could not be read. Follow-ups need complete reply history.',
  previous_step_unconfirmed: 'The previous step is not confirmed in the Sent folder yet.',
  no_thread: 'The original conversation could not be found, so the follow-up cannot stay in the same thread.',
  recipient_hold:
    'The person is on hold (an absence reply, a delayed delivery or a possible stop request). A held campaign message goes back with Apply approvals once the hold is resolved.',
  waiting_for_return:
    'The person is away and their reply stated a return date. It goes out after that date if every check still passes; nothing needs approving again unless the message changed.',
  company_hold: 'Their company is on hold. No one there is contacted while the hold lasts.',
  no_permission: 'No permission to contact this person is recorded. Open it in Compose, say why, and confirm it again.',
  limits_not_set:
    'No daily limit is chosen for this mailbox or its domain. Set one in Global Limits, then approve or send it again.',
  permission_expired:
    'The recorded permission is past its review date. Open it in Compose, review it and confirm it again.',
  safety_pause: 'The campaign was paused by a safety rule and needs review.',
  send_unavailable: 'The provider could not be reached several times before submission. Nothing was sent.',
  mailbox_mode_mismatch: 'The mailbox does not match this server’s sending mode (simulated or live).',
  not_authorized: 'The person who asked for this message no longer has permission to send it.',
  test_address_not_allowed: 'The address is not on the workspace’s list of authorized test addresses.',
  do_not_contact: 'The address is on the do-not-contact list.',
  schedule_ended: 'The campaign’s end date passed before this message could go out.',
  restored_from_backup:
    'The server was restored from a backup, and this message may have gone out after it was taken. Check the Sent folder. It is never sent automatically: an uncertain message can be recorded as sent or not sent, and a follow-up that was never handed over before the backup can be reviewed and released on the campaign’s Sending page.',
  website_link_changed:
    'The website link in this message does not match its sending mailbox (missing, repeated, another mailbox’s or changed). Nothing was sent. Fix the link, then approve the message again.',
  confirmation_changed:
    'The sender, the message or its website links changed after it was confirmed. Open it in Compose and confirm it again.',
  recipient_bounced: 'An earlier message to this address failed permanently. ColdOutbox does not write to it again.',
  prior_refusal: 'Imported history says this person was not interested. ColdOutbox does not write to them again.',
  lead_deleted:
    'The lead was moved to the Recycle Bin, so this message was stopped before sending. Restoring the lead does not restart it; a manual email stays on hold until you confirm it again in Compose.',
  replied: 'The person replied. Remaining automatic steps were cancelled.',
  manual_reply: 'A team member replied by hand. Remaining automatic steps were cancelled.',
  interested: 'Marked as interested and handed off. Remaining automatic steps were cancelled.',
  bounced: 'A delivery failure was reported. Remaining steps were cancelled.',
  blocked: 'The person is blocked (do-not-contact, archived, refused, bounced or an unusable domain).',
  campaign_cancelled: 'The campaign was cancelled.',
  previous_step_cancelled: 'The previous step was cancelled, so this one never goes out.',
  previous_step_failed: 'The previous step was refused by the provider, so this one never goes out.',
  previous_step_uncertain: 'The previous step’s outcome was resolved as not sent.',
  resolved_not_sent: 'A person checked the mailbox and recorded that it was not sent. It is never resent.',
  removed_from_campaign: 'The person was removed from the campaign.',
  cancelled_by_user: 'Cancelled by a team member before it was handed to the provider.',
  replaced_by_edit: 'Replaced by an edited version with a different sender or recipient.',
};

/**
 * A plain way to stop contact, added under every campaign message (ARCHITECTURE.md,
 * "Limits, stops and opt-outs"). Fixed text, shown with the draft in review; never
 * a tracked link. A reply asking to stop is recognised by the S04 rules.
 */
export const OPT_OUT_FOOTER = 'If you would rather not hear from me again, reply "stop" and I will not write again.';

export function withOptOutFooter(body: string): string {
  return `${body.replace(/\s+$/, '')}\n\n${OPT_OUT_FOOTER}`;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Reservations counted in the last 24 hours for the scopes that apply to one message. */
export interface LimitCounts {
  workspace: number;
  mailbox: number;
  domain: number;
  campaignMailbox: number;
  campaignDomain: number;
  campaign: number;
  company: number;
  contact: number;
}

export interface LimitPolicy {
  /** The workspace's global limit (its daily limit setting). */
  workspaceDaily: number;
  /** The mailbox address's global limit across every campaign, reply and test (default: the platform ceiling). */
  mailboxDaily: number;
  /** The sending domain's global limit across every campaign, reply and test (default: the platform ceiling). */
  domainDaily: number;
  /** Manual emails: at most one message to the same person per rolling day, as campaigns keep. */
  contactLimit?: boolean;
  /** Campaign settings; null for manual replies and placement tests, which only meet the platform limits. */
  campaign: {
    mailboxDaily: number;
    domainDaily: number;
    campaignDaily: number;
    companyDaily: number | null;
  } | null;
}

export const LIMIT_SCOPES = [
  'workspace',
  'mailbox',
  'domain',
  'campaign_mailbox',
  'campaign_domain',
  'campaign',
  'company',
  'contact',
] as const;
export type LimitScope = (typeof LIMIT_SCOPES)[number];

export const LIMIT_SCOPE_TEXT: Record<LimitScope, string> = {
  workspace: 'The workspace reached its global limit for the last 24 hours.',
  mailbox: 'The mailbox reached its global limit for the last 24 hours, shared by every campaign, reply and test.',
  domain: 'The sending domain reached its global limit for the last 24 hours, shared by every mailbox on it.',
  campaign_mailbox: 'The mailbox reached this campaign’s daily limit.',
  campaign_domain: 'The sending domain reached this campaign’s daily limit.',
  campaign: 'The campaign reached its daily limit.',
  company: 'The company reached its daily limit across all campaigns and mailboxes.',
  contact: 'The person already received a message in the last day.',
};

/**
 * The first limit a message would exceed, or null. Every count is a rolling
 * 24-hour window of reservations, so no limit can be exceeded on any local
 * day either, and a backlog after downtime is never released in a burst.
 * Platform ceilings apply above every setting; global limits (workspace, domain, mailbox) are shared by
 * every campaign, reply and test, and a campaign's own limits only ever lower them.
 */
export function limitReached(counts: LimitCounts, policy: LimitPolicy): LimitScope | null {
  if (counts.workspace >= scopeLimit('workspace', policy)) return 'workspace';
  if (counts.mailbox >= scopeLimit('mailbox', policy)) return 'mailbox';
  if (counts.domain >= scopeLimit('domain', policy)) return 'domain';
  const c = policy.campaign;
  if (!c) return policy.contactLimit && counts.contact >= CONTACT_DAILY_LIMIT ? 'contact' : null;
  if (counts.campaignMailbox >= Math.min(c.mailboxDaily, LIMIT_CEILINGS.mailboxDaily)) return 'campaign_mailbox';
  if (counts.campaignDomain >= Math.min(c.domainDaily, LIMIT_CEILINGS.domainDaily)) return 'campaign_domain';
  if (counts.campaign >= Math.min(c.campaignDaily, LIMIT_CEILINGS.campaignDaily)) return 'campaign';
  if (c.companyDaily !== null && counts.company >= Math.min(c.companyDaily, LIMIT_CEILINGS.companyDaily))
    return 'company';
  if (counts.contact >= CONTACT_DAILY_LIMIT) return 'contact';
  return null;
}

/** The limit that applies to one scope, as limitReached compares it. */
export function scopeLimit(scope: LimitScope, policy: LimitPolicy): number {
  const c = policy.campaign;
  switch (scope) {
    // Global limits: a missing or unreadable value counts as 0 (paused), never as the ceiling.
    case 'workspace':
      return safeLimit(policy.workspaceDaily, WORKSPACE_DAILY_CEILING);
    case 'mailbox':
      return safeLimit(policy.mailboxDaily, LIMIT_CEILINGS.mailboxDaily);
    case 'domain':
      return safeLimit(policy.domainDaily, LIMIT_CEILINGS.domainDaily);
    case 'campaign_mailbox':
      return Math.min(c?.mailboxDaily ?? LIMIT_CEILINGS.mailboxDaily, LIMIT_CEILINGS.mailboxDaily);
    case 'campaign_domain':
      return Math.min(c?.domainDaily ?? LIMIT_CEILINGS.domainDaily, LIMIT_CEILINGS.domainDaily);
    case 'campaign':
      return Math.min(c?.campaignDaily ?? LIMIT_CEILINGS.campaignDaily, LIMIT_CEILINGS.campaignDaily);
    case 'company':
      return Math.min(c?.companyDaily ?? LIMIT_CEILINGS.companyDaily, LIMIT_CEILINGS.companyDaily);
    case 'contact':
      return CONTACT_DAILY_LIMIT;
  }
}

/**
 * Optional gradual sending (2.08): the campaign's daily allowance on the
 * given day after launch. Off unless the campaign switched it on. It only
 * ever lowers the campaign limit, never raises it, and it stops growing at
 * `frozenAt` (the first warning) until a person resumes after review.
 */
export function gradualDailyLimit(
  settings: CampaignSettings,
  launchedAt: number | null,
  frozenAt: number | null,
  now: number,
): number {
  const base = settings.limits.campaignDaily;
  const g = settings.gradual;
  if (!g || launchedAt === null) return base;
  const until = frozenAt !== null ? Math.min(frozenAt, now) : now;
  const days = Math.max(0, Math.floor((until - launchedAt) / 86_400_000));
  return Math.min(base, g.startDaily + g.stepDaily * days);
}

/**
 * Minimum minutes between two campaign messages from one mailbox under the original fixed pacing:
 * the sending window spread over the mailbox's daily limit, at least two minutes. Campaigns with a
 * sending pattern use minGapMs instead (two minutes, or their custom minimum).
 */
export function spacingMinutes(settings: CampaignSettings): number {
  return legacySpacingMinutes(settings);
}

/** The earliest instant at or after `at` inside the campaign's sending calendar, or null after the end date. */
export function nextSendTime(settings: CampaignSettings, at: number): number | null {
  return nextEligibleTime(settings, at);
}

/**
 * Planned first-send times for `count` people of one mailbox at launch:
 * `perDay` a sending day, spaced through each window, day after day. The
 * worker still checks every limit at dispatch; this only keeps the schedule
 * from releasing everyone at once. Returns fewer times than asked when the end
 * date comes first.
 */
export function spreadDueTimes(settings: CampaignSettings, now: number, count: number, perDay: number): number[] {
  const out: number[] = [];
  const spacing = spacingMinutes(settings) * 60_000;
  const tz = settings.schedule.timeZone;
  const end = minutesOf(settings.schedule.windowEnd);
  let open = nextEligibleTime(settings, now);
  for (let day = 0; open !== null && out.length < count && day < 800; day += 1) {
    const close = localToUtc(wallTime(tz, open).date, end, tz).at;
    for (let t = open, n = 0; n < Math.max(1, perDay) && t < close && out.length < count; t += spacing, n += 1)
      out.push(t);
    open = nextEligibleTime(settings, close + 60_000);
  }
  return out;
}

/** Is `now` inside a sending window of the campaign's calendar? */
export function insideWindow(settings: CampaignSettings, now: number): boolean {
  const next = nextEligibleTime(settings, now);
  return next !== null && next <= now;
}

/**
 * When a follow-up becomes due: its delay in calendar days after the previous
 * step was sent, counted in the campaign's time zone, at the same local time
 * of day, and never before 24 elapsed hours per day of delay (a day the clocks
 * go forward is shorter); or the next sending window after that.
 */
export function followUpDueAt(settings: CampaignSettings, step: SequenceStep, previousSentAt: number): number | null {
  const delay =
    step === 'follow_up_1'
      ? settings.sequence.followUp1.delayDays
      : step === 'follow_up_2'
        ? settings.sequence.followUp2.delayDays
        : 0;
  const tz = settings.schedule.timeZone;
  const w = wallTime(tz, previousSentAt);
  // Wall time is read in whole minutes (zone offsets are whole minutes too). Put the seconds and milliseconds
  // back, or the follow-up would be due up to a minute before its delay has passed.
  const target = localToUtc(addDays(w.date, delay), w.minutes, tz).at + (previousSentAt % 60_000);
  return nextEligibleTime(settings, Math.max(target, previousSentAt + delay * 86_400_000));
}

// ---------------------------------------------------------------------------
// Provider outcomes
// ---------------------------------------------------------------------------

/**
 * How a provider result is treated. Only a failure before submission may be
 * retried; anything that could have reached the provider is never sent again.
 */
export type SendOutcomeClass = 'accepted' | 'refused' | 'not_submitted' | 'unknown' | 'authorization_lost';

export function classifySendFailure(kind: string, phase: 'before_submit' | 'submit'): SendOutcomeClass {
  if (kind === 'auth_revoked' || kind === 'permission_missing' || kind === 'admin_policy')
    return phase === 'before_submit' ? 'authorization_lost' : 'refused';
  if (phase === 'before_submit') return 'not_submitted';
  // An explicit 4xx answer is a refusal: the provider says it did not take the message.
  if (kind === 'rate_limited' || kind === 'invalid_recipient' || kind === 'refused' || kind === 'not_found')
    return 'refused';
  // Network errors, timeouts, 5xx and unreadable answers: the message may have gone out.
  return 'unknown';
}

/** Retries allowed for a failure before submission, with their delays. */
export const PRE_SUBMIT_RETRY_SECONDS = [60, 300, 900] as const;

/**
 * Waits after the provider's explicit temporary send limit (nothing was taken), before trying the same message
 * again. A longer Retry-After wins. When these run out the message is held and the mailbox put on hold.
 */
export const RATE_LIMIT_RETRY_SECONDS = [900, 3600, 10_800] as const;

/** A submission without an outcome after this long (a crash or lost response) becomes uncertain. */
export const SUBMITTING_STALE_SECONDS = 300;

// ---------------------------------------------------------------------------
// Automatic safety pause (1.10)
// ---------------------------------------------------------------------------

/**
 * Initial test rule from ARCHITECTURE.md ("Limits, stops and opt-outs"):
 * pause the campaign after two distinct permanent address failures among the
 * most recent 20 people whose initial email was accepted (including a smaller
 * first sample), warn on the first. A product safeguard, not a provider allowance.
 */
export const SAFETY_RULE = { window: 20, pauseAt: 2, warnAt: 1, version: 'bounce-2-of-20-v1' } as const;

export type SafetyVerdict = 'ok' | 'warn' | 'pause';

export function safetyVerdict(
  recentAcceptedHashes: readonly string[],
  permanentFailureHashes: ReadonlySet<string>,
  /** Failures a person reviewed when resuming a safety pause. */
  reviewedHashes: ReadonlySet<string> = new Set(),
) {
  const sample = [...new Set(recentAcceptedHashes)].slice(0, SAFETY_RULE.window);
  const failed = sample.filter((h) => permanentFailureHashes.has(h));
  const failures = failed.length;
  // Reviewed failures alone never act again; a new one is judged together with every failure in the window.
  const fresh = failed.some((h) => !reviewedHashes.has(h));
  const verdict: SafetyVerdict = !fresh ? 'ok' : failures >= SAFETY_RULE.pauseAt ? 'pause' : 'warn';
  return { verdict, failures, failed, sample: sample.length, rule: SAFETY_RULE.version };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** A reply subject: the original with one "Re: ". */
export function replySubject(subject: string): string {
  const clean = subject.replace(/^\s*((re|aw|sv|antw)\s*:\s*)+/i, '').trim();
  return `Re: ${clean || '(no subject)'}`.slice(0, 200);
}

/** Header values are single lines: any CR or LF would let text start a new header. */
export function headerSafe(value: string, max = 998): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replaceAll(String.fromCharCode(0), '')
    .slice(0, max);
}

export const MAX_REPLY_BODY = 10_000;
export const MAX_TEST_BODY = 5_000;

export const PLACEMENT_FOLDERS = ['inbox', 'primary', 'other_tab', 'spam', 'not_found'] as const;
export type PlacementFolder = (typeof PLACEMENT_FOLDERS)[number];
export const PLACEMENT_FOLDER_TEXT: Record<PlacementFolder, string> = {
  inbox: 'Inbox',
  primary: 'Primary tab',
  other_tab: 'Another tab (Promotions, Updates, Other)',
  spam: 'Spam or junk',
  not_found: 'Not found',
};
export const AUTH_RESULTS = ['pass', 'fail', 'none', 'not_checked'] as const;
export type AuthResult = (typeof AUTH_RESULTS)[number];
export const TEST_PROVIDERS = ['google_workspace', 'outlook', 'microsoft_365', 'other'] as const;
export type TestProvider = (typeof TEST_PROVIDERS)[number];
export const TEST_PROVIDER_TEXT: Record<TestProvider, string> = {
  google_workspace: 'Google Workspace',
  outlook: 'Outlook.com',
  microsoft_365: 'Microsoft 365',
  other: 'Other provider',
};
