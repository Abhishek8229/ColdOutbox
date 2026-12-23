import { z } from 'zod';
import { POSTMASTER_CONNECTION_REASONS, POSTMASTER_DOMAIN_STATES, POSTMASTER_PERIODS } from '@coldoutbox/core';

/**
 * S10 contracts: Google Postmaster Tools on the Deliverability page. Values
 * are Google's daily aggregates per sending domain; a null in a series is a
 * day or metric Google gave no value for, never zero. Rates are fractions
 * from 0 to 1. Dates are UTC days (YYYY-MM-DD).
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const postmasterDomainView = z.object({
  domain: z.string(),
  state: z.enum(POSTMASTER_DOMAIN_STATES),
  lastAttemptAt: isoDateTime.nullable(),
  lastSuccessAt: isoDateTime.nullable(),
  latestReportDay: isoDay.nullable(),
  /** Google's newest data is older than it usually is. */
  delayed: z.boolean(),
  /** Entries in Google's last answer that could not be used; they were left out, not read as zero. */
  rejectedValues: z.number().int(),
  simulated: z.boolean(),
});
export type PostmasterDomainView = z.infer<typeof postmasterDomainView>;

export const postmasterBreakdownRow = z.object({
  metric: z.string(),
  label: z.string(),
  errorType: z.enum(['reject', 'temp_fail']),
  latest: z.object({ day: isoDay, value: z.number() }).nullable(),
  highest: z.object({ day: isoDay, value: z.number() }).nullable(),
  daysReported: z.number().int(),
});

export const postmasterDetail = z.object({
  domain: z.string(),
  days: z.number().int(),
  from: isoDay,
  to: isoDay,
  dates: z.array(isoDay),
  /** Per metric key, one value per date; null is a gap. */
  values: z.record(z.string(), z.array(z.number().nullable())),
  dayStatus: z.array(z.enum(['reported', 'partial', 'missing'])),
  daysReported: z.number().int(),
  daysPartial: z.number().int(),
  breakdown: z.array(postmasterBreakdownRow),
});
export type PostmasterDetail = z.infer<typeof postmasterDetail>;

export const postmasterOverview = z.object({
  mode: z.enum(['off', 'simulated', 'live']),
  /** False when the operator turned it on without its Google client or encryption keys. */
  configured: z.boolean(),
  canManage: z.boolean(),
  canRefresh: z.boolean(),
  periods: z.array(z.number().int()),
  connection: z
    .object({
      account: z.string(),
      status: z.enum(['connected', 'needs_reconnect']),
      reason: z.enum(POSTMASTER_CONNECTION_REASONS).nullable(),
      reasonText: z.string().nullable(),
      connectedBy: z.string().nullable(),
      connectedAt: isoDateTime,
      lastAttemptAt: isoDateTime.nullable(),
      lastSuccessAt: isoDateTime.nullable(),
      lastError: z.string().nullable(),
      /** A refresh can be asked for again from then on (cooldown or Google's wait). */
      nextRefreshAt: isoDateTime.nullable(),
      syncing: z.boolean(),
      simulated: z.boolean(),
    })
    .nullable(),
  domains: z.array(postmasterDomainView),
  detail: postmasterDetail.nullable(),
});
export type PostmasterOverview = z.infer<typeof postmasterOverview>;

export const postmasterQuery = z.object({
  domain: z.string().max(253).optional(),
  days: z.coerce
    .number()
    .int()
    .refine((d) => (POSTMASTER_PERIODS as readonly number[]).includes(d))
    .optional(),
});

export const postmasterConnectResponse = z.object({ authorizationUrl: z.string() });
export const postmasterDisconnectResponse = z.object({ revocation: z.enum(['revoked', 'failed', 'not_attempted']) });
export const postmasterRefreshResponse = z.object({ queued: z.boolean() });

export const POSTMASTER_CONNECT_RESULTS = [
  'connected',
  'reconnected',
  'denied',
  'missing_permission',
  'expired',
  'replayed',
  'invalid',
  'not_allowed',
  'failed',
] as const;
export type PostmasterConnectResult = (typeof POSTMASTER_CONNECT_RESULTS)[number];
