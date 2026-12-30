import { z } from 'zod';

/**
 * Global sending limits and Sending Activity. Limits are rolling 24-hour reservation counts, the
 * same the worker checks before every submission. Activity is reported per calendar day in the
 * workspace's reporting time zone. No message content appears here.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();
const capacityState = z.enum(['normal', 'near', 'reached', 'paused']);
const messageType = z.enum(['initial', 'follow_up_1', 'follow_up_2', 'reply', 'placement_test', 'manual']);
const recordStatus = z.enum(['sent', 'scheduled', 'in_flight', 'failed', 'uncertain', 'held', 'cancelled']);

/** A rolling 24-hour allowance: its limit, what is used, what is left (never negative). */
const allowance = z.object({
  limit: z.number().int(),
  /** True when no value was chosen: the documented default (the platform ceiling) applies. */
  inherited: z.boolean(),
  used: z.number().int(),
  remaining: z.number().int(),
  state: capacityState,
  /** When one more message fits again, when the limit is reached. */
  nextFreeAt: isoDateTime.nullable(),
});
export type Allowance = z.infer<typeof allowance>;
export const allowanceSchema = allowance;

export const globalLimitsView = z.object({
  version: z.number().int(),
  reportingTimeZone: z.string(),
  reportingTimeZoneChosen: z.boolean(),
  ceilings: z.object({ workspace: z.number().int(), domain: z.number().int(), mailbox: z.number().int() }),
  workspace: allowance,
  domains: z.array(
    z.object({
      domain: z.string(),
      mailboxCount: z.number().int(),
      allowance,
      updatedAt: isoDateTime.nullable(),
      updatedBy: z.string().nullable(),
    }),
  ),
  mailboxes: z.array(
    z.object({
      email: z.string(),
      domain: z.string(),
      mailboxId: z.uuid().nullable(),
      displayName: z.string().nullable(),
      /** Mailbox status; null when the address only remains in sending history. */
      status: z.string().nullable(),
      simulated: z.boolean(),
      allowance,
      updatedAt: isoDateTime.nullable(),
      updatedBy: z.string().nullable(),
    }),
  ),
  can: z.object({ edit: z.boolean() }),
});
export type GlobalLimitsView = z.infer<typeof globalLimitsView>;

const limitValue = z.number().int().min(0);
export const globalLimitsUpdate = z.object({
  expectedVersion: z.number().int().min(0),
  workspace: limitValue.max(2000).optional(),
  /** null returns the domain or mailbox to the default. */
  domains: z
    .array(z.object({ domain: z.string().min(1).max(254), limit: limitValue.max(600).nullable() }))
    .max(500)
    .default([]),
  mailboxes: z
    .array(z.object({ email: z.string().min(3).max(254), limit: limitValue.max(200).nullable() }))
    .max(2000)
    .default([]),
  /** Required when a limit rises a lot (see isLargeIncrease). */
  confirmIncrease: z.boolean().optional(),
});
export type GlobalLimitsUpdate = z.input<typeof globalLimitsUpdate>;

export const reportingZoneUpdate = z.object({ timeZone: z.string().min(1).max(64) });

const typeCounts = z.object({
  initial: z.number().int(),
  follow_up_1: z.number().int(),
  follow_up_2: z.number().int(),
  reply: z.number().int(),
  placement_test: z.number().int(),
  manual: z.number().int(),
});

const breakdownMailbox = z.object({
  email: z.string(),
  domain: z.string(),
  status: z.string().nullable(),
  simulated: z.boolean(),
  sent: z.number().int(),
  scheduled: z.number().int(),
  failed: z.number().int(),
  uncertain: z.number().int(),
  nextPlannedAt: isoDateTime.nullable(),
  /** `nextPlannedAt` is the earliest a follow-up may go, not a time on record. */
  nextPlannedEstimated: z.boolean(),
  allowance,
});
const breakdownDomain = z.object({
  domain: z.string(),
  mailboxCount: z.number().int(),
  sent: z.number().int(),
  scheduled: z.number().int(),
  failed: z.number().int(),
  uncertain: z.number().int(),
  allowance,
  mailboxes: z.array(breakdownMailbox),
});

const timelineBucket = z.object({
  bucket: z.string(),
  sent: z.number().int(),
  planned: z.number().int(),
  failed: z.number().int(),
  uncertain: z.number().int(),
  byType: typeCounts,
});

export const activityToday = z.object({
  generatedAt: isoDateTime,
  date: isoDate,
  timeZone: z.string(),
  dayStart: isoDateTime,
  dayEnd: isoDateTime,
  summary: z.object({
    sent: z.number().int(),
    remainingScheduled: z.number().int(),
    /** Sent today plus what is still scheduled for the rest of today. */
    totalPlanned: z.number().int(),
    failed: z.number().int(),
    held: z.number().int(),
    uncertain: z.number().int(),
    inFlight: z.number().int(),
    paused: z.number().int(),
    byType: typeCounts,
  }),
  workspace: allowance,
  /** Hours 0–23 of the reporting day. */
  timeline: z.array(timelineBucket),
  domains: z.array(breakdownDomain),
});
export type ActivityToday = z.infer<typeof activityToday>;

export const activityHistory = z.object({
  from: isoDate,
  to: isoDate,
  timeZone: z.string(),
  totals: z.object({
    sent: z.number().int(),
    failed: z.number().int(),
    uncertain: z.number().int(),
    byType: typeCounts,
  }),
  days: z.array(timelineBucket),
  domains: z.array(
    breakdownDomain.omit({ allowance: true, mailboxes: true }).extend({
      mailboxes: z.array(
        breakdownMailbox.omit({ allowance: true, nextPlannedAt: true, nextPlannedEstimated: true, scheduled: true }),
      ),
    }),
  ),
  campaigns: z.array(z.object({ id: z.uuid(), name: z.string(), deleted: z.boolean() })),
});
export type ActivityHistory = z.infer<typeof activityHistory>;

export const activityUpcoming = z.object({
  from: isoDate,
  to: isoDate,
  timeZone: z.string(),
  days: z.array(
    z.object({
      date: isoDate,
      byType: typeCounts,
      total: z.number().int(),
      deferred: z.number().int(),
      pendingReplan: z.number().int(),
      /** Planned above a global limit on that day (calendar estimate): the worker defers the excess. */
      overLimit: z.array(
        z.object({
          scope: z.enum(['workspace', 'domain', 'mailbox']),
          key: z.string(),
          planned: z.number().int(),
          limit: z.number().int(),
        }),
      ),
    }),
  ),
  domains: z.array(
    z.object({ domain: z.string(), total: z.number().int(), limit: z.number().int(), inherited: z.boolean() }),
  ),
  mailboxes: z.array(
    z.object({
      email: z.string(),
      domain: z.string(),
      total: z.number().int(),
      limit: z.number().int(),
      inherited: z.boolean(),
    }),
  ),
  campaigns: z.array(
    z.object({
      id: z.uuid().nullable(),
      name: z.string(),
      deleted: z.boolean(),
      scheduled: z.number().int(),
      conditional: z.number().int(),
    }),
  ),
  conditionalFollowUps: z.number().int(),
  held: z.number().int(),
  paused: z.number().int(),
  laterThanRange: z.number().int(),
  undated: z.number().int(),
});
export type ActivityUpcoming = z.infer<typeof activityUpcoming>;

export const activityRecords = z.object({
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  rows: z.array(
    z.object({
      id: z.uuid(),
      at: isoDateTime.nullable(),
      /** `at` is the earliest a follow-up may go, not a time on record. */
      atEstimated: z.boolean(),
      mailbox: z.string(),
      domain: z.string(),
      campaignId: z.uuid().nullable(),
      campaignName: z.string().nullable(),
      campaignDeleted: z.boolean(),
      type: messageType,
      status: z.string(),
      statusLabel: z.string(),
      reasonText: z.string().nullable(),
      recipient: z.string(),
      simulated: z.boolean(),
    }),
  ),
});
export type ActivityRecords = z.infer<typeof activityRecords>;

export const activityQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  campaign: z.uuid().optional(),
  domain: z.string().max(254).optional(),
  mailbox: z.string().max(254).optional(),
  type: messageType.optional(),
  status: recordStatus.optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
});
export type ActivityQuery = z.infer<typeof activityQuery>;
export const MESSAGE_TYPE_VALUES = messageType.options;
export const RECORD_STATUS_VALUES = recordStatus.options;
