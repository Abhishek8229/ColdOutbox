import { z } from 'zod';

/**
 * Warm-up contracts: per-mailbox ramps, consenting test recipients, the scheduled delivery tests and the
 * recorded results. Replies to tests are read through the inbox routes with `warmup=1`.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const count = z.number().int().min(0);
const sendDays = z.array(z.number().int().min(1).max(7)).min(1).max(7);
const windowMinutes = z.number().int().min(0).max(1440);
const mailboxIds = z.array(z.uuid()).min(1).max(1000);

const sendingWindow = {
  sendDays,
  windowStart: windowMinutes,
  windowEnd: windowMinutes,
  timeZone: z.string().min(1).max(64),
};

const rampFields = {
  startDaily: z.number().int().min(1),
  targetDaily: z.number().int().min(1),
  durationDays: z.number().int().min(1),
  startDate: z.iso.date(),
  ...sendingWindow,
};

const scheduleFields = {
  mailboxIds,
  testsPerMailbox: z.number().int().min(1),
  recipientGapDays: z.number().int().min(1),
  subject: z.string().max(200),
  body: z.string().max(5_000),
  ...sendingWindow,
};

export const warmupOverview = z.object({
  outbound: z.enum(['off', 'simulated', 'live']),
  stopped: z.boolean(),
  workspaceDaily: count,
  mailboxes: z.array(
    z.object({
      id: z.uuid(),
      email: z.string(),
      domain: z.string(),
      connected: z.boolean(),
      canSend: z.boolean(),
      held: z.boolean(),
      /** The mailbox's normal daily limit (without the ramp). */
      dailyLimit: count,
      domainLimit: count,
      sent24h: count,
      ramp: z
        .object({
          ...rampFields,
          status: z.enum(['scheduled', 'ramping', 'at_target', 'paused', 'held']),
          day: count,
          allowance: count,
          targetDate: z.iso.date().nullable(),
        })
        .nullable(),
      results: z.object({
        inbox: count,
        promotions: count,
        otherTab: count,
        spam: count,
        notReceived: count,
        pending: count,
      }),
    }),
  ),
  recipients: z.array(
    z.object({
      id: z.uuid(),
      address: z.string(),
      label: z.string().nullable(),
      consentAt: isoDateTime.nullable(),
      disabledAt: isoDateTime.nullable(),
      lastTestedAt: isoDateTime.nullable(),
      /** On the do-not-contact list: never written to. */
      blocked: z.boolean(),
      isLead: z.boolean(),
    }),
  ),
  schedule: z
    .object({
      ...scheduleFields,
      mailboxIds: z.array(z.uuid()),
      state: z.enum(['off', 'active', 'paused']),
      revision: count,
      activatedAt: isoDateTime.nullable(),
    })
    .nullable(),
  unreadReplies: count,
  can: z.object({ manage: z.boolean(), pause: z.boolean() }),
});
export type WarmupOverview = z.infer<typeof warmupOverview>;

export const rampRequest = z.object({ mailboxIds, ...rampFields });
export type RampRequest = z.infer<typeof rampRequest>;
export const rampActionRequest = z.object({ mailboxIds, action: z.enum(['pause', 'resume', 'stop']) });
export type RampActionRequest = z.infer<typeof rampActionRequest>;
export const testRecipientRequest = z.object({
  address: z.string().min(3).max(254),
  label: z.string().max(100).optional(),
  /** The person confirms the recipient agreed to receive test messages. */
  consent: z.literal(true),
});
export type TestRecipientRequest = z.infer<typeof testRecipientRequest>;
export const testRecipientUpdate = z.object({
  label: z.string().max(100).nullable().optional(),
  enabled: z.boolean().optional(),
});
export type TestRecipientUpdate = z.infer<typeof testRecipientUpdate>;
export const testScheduleRequest = z.object(scheduleFields);
export type TestScheduleRequest = z.infer<typeof testScheduleRequest>;
/** Activating confirms exactly this saved revision, its recipients' rules and its message. */
export const testScheduleActivation = z.object({ revision: z.number().int(), confirm: z.literal(true) });
