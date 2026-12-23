import { addDays, daysBetween } from '../campaigns/calendar.ts';

/**
 * Google Postmaster Tools (S10, 2.06): aggregate Gmail statistics for a
 * sending domain that the connected Google account verified in Postmaster
 * Tools, read with the v2 API (domains.domainStats.query) and the read-only
 * `postmaster.traffic.readonly` permission.
 *
 * What the numbers are (support.google.com/mail/answer/14668346):
 * - User-reported spam rate: the share of DKIM-authenticated messages
 *   delivered to Gmail inboxes that recipients marked as spam. Mail Gmail
 *   already put in spam cannot be reported, so a low rate is not proof of
 *   inbox placement.
 * - Delivery error rate: the share of authenticated (SPF or DKIM) messages
 *   that Gmail rejected or temporarily refused, overall, per error type and
 *   per reason Google names.
 * - Delivery error count: the number of such refusals, not a message volume.
 *
 * Rules kept here and everywhere they are shown:
 * - Google returns statistics only for days it has data for. A day or metric
 *   without a value is a gap (`null`), never zero. An explicit 0 from Google
 *   stays 0.
 * - Dates are UTC calendar days, as in Postmaster Tools.
 * - The data is aggregate, per domain. It names no recipient, campaign,
 *   mailbox or inbox placement, and ColdOutbox derives no score from it.
 * - Daily rates are never summed or averaged across days: Google does not
 *   publish the daily message counts that would weight them.
 */

export const POSTMASTER_REJECT_REASONS = [
  'bad_attachment',
  'bad_or_missing_ptr_record',
  'ip_in_rbls',
  'low_domain_reputation',
  'low_ip_reputation',
  'spammy_content',
  'stamp_policy_error',
  'other',
] as const;
export const POSTMASTER_TEMP_FAIL_REASONS = ['anomalous_traffic_pattern', 'other'] as const;

export type PostmasterMetricKind = 'rate' | 'count';
export type PostmasterMetricGroup = 'headline' | 'breakdown';

export interface PostmasterMetricDefinition {
  /** ColdOutbox's name for the metric, also sent to Google as MetricDefinition.name. */
  key: string;
  kind: PostmasterMetricKind;
  group: PostmasterMetricGroup;
  /** Google's StandardMetric. */
  standardMetric: 'SPAM_RATE' | 'DELIVERY_ERROR_RATE' | 'DELIVERY_ERROR_COUNT';
  /** Google's filter syntax for the metric, or null for none. */
  filter: string | null;
  label: string;
  errorType: 'reject' | 'temp_fail' | null;
  reason: string | null;
}

const REASON_LABELS: Record<string, string> = {
  bad_attachment: 'Bad or unsupported attachment',
  bad_or_missing_ptr_record: 'Bad or missing PTR record',
  ip_in_rbls: 'Sending IP on public blocklists',
  low_domain_reputation: 'Low sending domain reputation',
  low_ip_reputation: 'Low sending IP reputation',
  spammy_content: 'Content possibly spammy',
  stamp_policy_error: 'Sender policy error',
  anomalous_traffic_pattern: 'Unusual traffic pattern (rate limited)',
  other: 'Other',
};

const reasonMetric = (errorType: 'reject' | 'temp_fail', reason: string): PostmasterMetricDefinition => ({
  key: `${errorType}_rate__${reason}`,
  kind: 'rate',
  group: 'breakdown',
  standardMetric: 'DELIVERY_ERROR_RATE',
  filter: `error_type = "${errorType}" AND error_reason = "${reason}"`,
  label: REASON_LABELS[reason] ?? reason,
  errorType,
  reason,
});

/**
 * Every metric ColdOutbox asks for. Headline metrics and the breakdown are
 * separate requests, so a refused breakdown never hides the headline numbers.
 */
export const POSTMASTER_METRICS: readonly PostmasterMetricDefinition[] = [
  {
    key: 'spam_rate',
    kind: 'rate',
    group: 'headline',
    standardMetric: 'SPAM_RATE',
    filter: null,
    label: 'User-reported spam rate',
    errorType: null,
    reason: null,
  },
  {
    key: 'delivery_error_rate',
    kind: 'rate',
    group: 'headline',
    standardMetric: 'DELIVERY_ERROR_RATE',
    filter: null,
    label: 'Delivery error rate',
    errorType: null,
    reason: null,
  },
  {
    key: 'delivery_error_count',
    kind: 'count',
    group: 'headline',
    standardMetric: 'DELIVERY_ERROR_COUNT',
    filter: null,
    label: 'Delivery errors',
    errorType: null,
    reason: null,
  },
  {
    key: 'reject_rate',
    kind: 'rate',
    group: 'headline',
    standardMetric: 'DELIVERY_ERROR_RATE',
    filter: 'error_type = "reject"',
    label: 'Rejected',
    errorType: 'reject',
    reason: null,
  },
  {
    key: 'temp_fail_rate',
    kind: 'rate',
    group: 'headline',
    standardMetric: 'DELIVERY_ERROR_RATE',
    filter: 'error_type = "temp_fail"',
    label: 'Temporarily refused',
    errorType: 'temp_fail',
    reason: null,
  },
  ...POSTMASTER_REJECT_REASONS.map((r) => reasonMetric('reject', r)),
  ...POSTMASTER_TEMP_FAIL_REASONS.map((r) => reasonMetric('temp_fail', r)),
];

export const POSTMASTER_METRIC_KEYS = POSTMASTER_METRICS.map((m) => m.key);
const METRIC_BY_KEY = new Map(POSTMASTER_METRICS.map((m) => [m.key, m]));
export const postmasterMetric = (key: string): PostmasterMetricDefinition | undefined => METRIC_BY_KEY.get(key);

/** The days a day counts as reported: both headline rates present. One of them alone is partial. */
const DAY_METRICS = ['spam_rate', 'delivery_error_rate'] as const;

/** Postmaster Tools offers these periods; history beyond 120 days is not read. */
export const POSTMASTER_PERIODS = [7, 30, 60, 90, 120] as const;
export const POSTMASTER_HISTORY_DAYS = 120;
/** Later syncs read this many recent days again, because Google fills in and revises recent days. */
export const POSTMASTER_RECENT_DAYS = 14;
/** Google usually updates within a day; data older than this is shown as delayed. */
export const POSTMASTER_DELAYED_AFTER_DAYS = 3;
/** Google's sender guidelines: keep the spam rate below 0.1% and never reach 0.3%. */
export const POSTMASTER_SPAM_GUIDELINES = [
  { value: 0.001, label: '0.1%' },
  { value: 0.003, label: '0.3%' },
] as const;

export const POSTMASTER_DOMAIN_STATES = [
  'not_synced',
  'ok',
  'partial',
  'no_data',
  'access_denied',
  'rate_limited',
  'unavailable',
  'unexpected',
] as const;
export type PostmasterDomainState = (typeof POSTMASTER_DOMAIN_STATES)[number];

export const POSTMASTER_CONNECTION_REASONS = [
  'revoked',
  'permission_missing',
  'key_unreadable',
  'connector_removed',
  'api_disabled',
] as const;
export type PostmasterConnectionReason = (typeof POSTMASTER_CONNECTION_REASONS)[number];

export const POSTMASTER_DOMAIN_TEXT: Record<PostmasterDomainState, { label: string; explanation: string }> = {
  not_synced: {
    label: 'Not read yet',
    explanation: 'ColdOutbox has not read Postmaster Tools for this domain yet.',
  },
  ok: {
    label: 'Data available',
    explanation: 'Google published statistics for this domain. Days without data are shown as gaps.',
  },
  partial: {
    label: 'Partly read',
    explanation:
      'The main numbers were read, but Google refused or did not answer the breakdown by reason. Earlier breakdown values stay, with their dates.',
  },
  no_data: {
    label: 'No data from Google',
    explanation:
      'Google answered but published no statistics for this period. Postmaster Tools shows data only on days with enough mail to personal Gmail accounts, and leaves out low-volume days for privacy. This is not a zero spam rate.',
  },
  access_denied: {
    label: 'Not verified or no access',
    explanation:
      'Google refused statistics for this domain. Verify the domain in Postmaster Tools with the connected Google account, or have its owner add that account. ColdOutbox never registers or verifies domains.',
  },
  rate_limited: {
    label: 'Google asked to wait',
    explanation: 'Google limited requests for now. Earlier data stays, with its dates; ColdOutbox tries again later.',
  },
  unavailable: {
    label: 'Could not reach Google',
    explanation: 'Postmaster Tools did not answer. Earlier data stays, with its dates; refresh later.',
  },
  unexpected: {
    label: 'Unexpected answer',
    explanation:
      'Google’s answer could not be read safely, so nothing from it was saved. Earlier data stays, with its dates.',
  },
};

export const POSTMASTER_CONNECTION_TEXT: Record<PostmasterConnectionReason, string> = {
  revoked: 'Google no longer accepts this authorization (it was revoked or expired). Connect again.',
  permission_missing:
    'Google did not grant permission to read Postmaster Tools statistics. Connect again and allow it.',
  key_unreadable:
    'The stored authorization can no longer be opened (the server’s encryption keys changed). Connect again.',
  connector_removed:
    'The person who connected this Google account is no longer an owner here, so their authorization is not used. An owner connects again.',
  api_disabled:
    'The Postmaster Tools API is not enabled for this server’s Google Cloud project. The server operator enables it.',
};

/** A UTC calendar day as YYYY-MM-DD. */
export type IsoDay = string;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function utcDay(date: Date): IsoDay {
  return date.toISOString().slice(0, 10);
}

/** Every day from `from` to `to`, both included. */
export function dayRange(from: IsoDay, to: IsoDay): IsoDay[] {
  const out: IsoDay[] = [];
  for (let d = from; d <= to && out.length <= 400; d = addDays(d, 1)) out.push(d);
  return out;
}

/** The period shown for "last N days": it ends yesterday (UTC), the newest day Google can have finished. */
export function postmasterPeriod(days: number, now: Date): { from: IsoDay; to: IsoDay } {
  const to = addDays(utcDay(now), -1);
  return { from: addDays(to, -(days - 1)), to };
}

/** The window a sync reads: all history the first time, then the recent days again. */
export function postmasterSyncWindow(
  latestStored: IsoDay | null,
  lastSuccessAt: Date | null,
  now: Date,
): { from: IsoDay; to: IsoDay; full: boolean } {
  const to = utcDay(now);
  const fullFrom = addDays(to, -(POSTMASTER_HISTORY_DAYS - 1));
  const full = !lastSuccessAt || now.getTime() - lastSuccessAt.getTime() > 7 * 86_400_000 || latestStored === null;
  return { from: full ? fullFrom : addDays(to, -(POSTMASTER_RECENT_DAYS - 1)), to, full };
}

export interface PostmasterPoint {
  day: IsoDay;
  metric: string;
  value: number;
}

export type PostmasterDayStatus = 'reported' | 'partial' | 'missing';

export interface PostmasterSeries {
  days: IsoDay[];
  /** One value per day for every metric; null is a gap (no value from Google), never zero. */
  values: Record<string, (number | null)[]>;
  status: PostmasterDayStatus[];
}

/** Stored points laid out day by day, with gaps where Google gave no value. */
export function postmasterSeries(points: readonly PostmasterPoint[], from: IsoDay, to: IsoDay): PostmasterSeries {
  const days = dayRange(from, to);
  const index = new Map(days.map((d, i) => [d, i]));
  const values: Record<string, (number | null)[]> = {};
  for (const key of POSTMASTER_METRIC_KEYS) values[key] = days.map(() => null);
  for (const p of points) {
    const i = index.get(p.day);
    const row = values[p.metric];
    if (i === undefined || !row || !Number.isFinite(p.value)) continue;
    row[i] = p.value;
  }
  const status = days.map((_, i): PostmasterDayStatus => {
    const present = DAY_METRICS.filter((k) => values[k]?.[i] !== null).length;
    return present === DAY_METRICS.length ? 'reported' : present === 0 ? 'missing' : 'partial';
  });
  return { days, values, status };
}

/** The newest day with a value for `metric`, and that value, or null when the period has none. */
export function latestValue(series: PostmasterSeries, metric: string): { day: IsoDay; value: number } | null {
  const row = series.values[metric] ?? [];
  for (let i = row.length - 1; i >= 0; i -= 1) {
    const v = row[i];
    const day = series.days[i];
    if (v !== null && v !== undefined && day !== undefined) return { day, value: v };
  }
  return null;
}

/** The highest single-day value of `metric` in the period, or null when no day has one. */
export function highestValue(series: PostmasterSeries, metric: string): { day: IsoDay; value: number } | null {
  const row = series.values[metric] ?? [];
  let best: { day: IsoDay; value: number } | null = null;
  for (let i = 0; i < row.length; i += 1) {
    const v = row[i];
    const day = series.days[i];
    if (v === null || v === undefined || day === undefined) continue;
    if (best === null || v > best.value) best = { day, value: v };
  }
  return best;
}

/** True when Google's newest data is older than usual. Null (never had data) is not "delayed". */
export function postmasterDelayed(latestReportDay: IsoDay | null, now: Date): boolean {
  if (!latestReportDay) return false;
  return daysBetween(latestReportDay, utcDay(now)) > POSTMASTER_DELAYED_AFTER_DAYS;
}

/** A rate (a fraction from Google) as a percentage for people. */
export function formatPostmasterRate(value: number): string {
  const pct = value * 100;
  if (pct === 0) return '0%';
  if (pct < 0.01) return '<0.01%';
  return `${pct < 1 ? pct.toFixed(2) : pct < 10 ? pct.toFixed(1) : pct.toFixed(0)}%`;
}
