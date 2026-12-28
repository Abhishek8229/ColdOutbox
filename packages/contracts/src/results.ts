import { z } from 'zod';
import { SEQUENCE_STEPS } from '@coldoutbox/core';

/**
 * S07 results contracts (1.55, 1.06, 2.12). Every number is counted from
 * recorded events. Rates are null ("No data") when nobody is in the
 * denominator. A provider's acceptance is never labelled delivery.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();

export const resultsQuery = z.object({
  campaignId: z.uuid().optional(),
  mailboxId: z.uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});

const stepCounts = z.object({
  step: z.enum(SEQUENCE_STEPS),
  planned: z.number().int(),
  upcoming: z.number().int(),
  held: z.number().int(),
  submitting: z.number().int(),
  accepted: z.number().int(),
  confirmedSent: z.number().int(),
  uncertain: z.number().int(),
  refused: z.number().int(),
  cancelled: z.number().int(),
});

export const variantComparison = z.object({
  experimentName: z.string(),
  observationDays: z.number().int(),
  variants: z.array(
    z.object({
      variant: z.enum(['a', 'b']),
      accepted: z.number().int(),
      closed: z.number().int(),
      repliedInWindow: z.number().int(),
      positiveInWindow: z.number().int(),
      replyRate: z.number().nullable(),
      positiveRate: z.number().nullable(),
    }),
  ),
  verdict: z.enum(['not_enough_data', 'no_clear_difference', 'a_higher', 'b_higher']),
  verdictText: z.string(),
  minimumPerVariant: z.number().int(),
});

export const resultsView = z.object({
  generatedAt: isoDateTime,
  scope: z.object({
    campaignId: z.uuid().nullable(),
    campaignName: z.string().nullable(),
    mailboxId: z.uuid().nullable(),
    from: isoDate.nullable(),
    to: isoDate.nullable(),
  }),
  campaigns: z.array(z.object({ id: z.uuid(), name: z.string(), runState: z.string() })),
  mailboxes: z.array(z.object({ id: z.uuid(), email: z.string() })),
  people: z.object({
    audience: z.number().int().nullable(),
    inScope: z.number().int(),
    contacted: z.number().int(),
    /** Distinct addresses among those contacted: one person in two campaigns counts once. */
    uniqueContacted: z.number().int(),
    acceptedInitial: z.number().int(),
    replied: z.number().int(),
    positive: z.number().int(),
    bounced: z.number().int(),
    automatic: z.number().int(),
    optedOut: z.number().int(),
  }),
  rates: z.object({ reply: z.number().nullable(), positive: z.number().nullable() }),
  steps: z.array(stepCounts),
  labels: z.array(z.object({ label: z.string(), text: z.string(), people: z.number().int() })),
  outcomes: z.array(z.object({ outcome: z.string(), text: z.string(), people: z.number().int() })),
  variants: variantComparison.nullable(),
  reconciliation: z.object({
    sendRecords: z.number().int(),
    attempts: z.number().int(),
    stepTotal: z.number().int(),
    consistent: z.boolean(),
    notes: z.array(z.string()),
  }),
  firstSubmittedAt: isoDateTime.nullable(),
  lastSubmittedAt: isoDateTime.nullable(),
  can: z.object({ contacts: z.boolean(), mailboxes: z.boolean() }),
});
export type ResultsView = z.infer<typeof resultsView>;

export const mailboxActivityView = z.object({
  from: isoDate,
  to: isoDate,
  mailboxes: z.array(
    z.object({
      mailboxId: z.uuid(),
      email: z.string(),
      connected: z.boolean(),
      accepted: z.number().int(),
      confirmedSent: z.number().int(),
      refused: z.number().int(),
      uncertain: z.number().int(),
      campaignMessages: z.number().int(),
      composeEmails: z.number().int(),
      manualReplies: z.number().int(),
      placementTests: z.number().int(),
      humanReplies: z.number().int(),
      automaticReplies: z.number().int(),
      deliveryReports: z.number().int(),
    }),
  ),
});
export type MailboxActivityView = z.infer<typeof mailboxActivityView>;

/** Daily totals in UTC across the mailboxes in scope, for the trend. Days with nothing are left out. */
export const activityTrendView = z.object({
  from: isoDate,
  to: isoDate,
  days: z.array(
    z.object({
      day: isoDate,
      accepted: z.number().int(),
      refused: z.number().int(),
      humanReplies: z.number().int(),
      automaticReplies: z.number().int(),
    }),
  ),
});
export type ActivityTrendView = z.infer<typeof activityTrendView>;

export const contactFilterValue = z.enum(['all', 'replied', 'positive', 'no_reply', 'failed', 'uncertain', 'bounced']);

export const resultContactsPage = z.object({
  rows: z.array(
    z.object({
      campaignId: z.uuid(),
      campaignName: z.string(),
      leadId: z.uuid(),
      email: z.string(),
      name: z.string().nullable(),
      company: z.string().nullable(),
      mailboxEmail: z.string(),
      variant: z.enum(['a', 'b']).nullable(),
      steps: z.array(
        z.object({ step: z.enum(SEQUENCE_STEPS), status: z.string(), submittedAt: isoDateTime.nullable() }),
      ),
      repliedAt: isoDateTime.nullable(),
      positive: z.boolean(),
      bounced: z.boolean(),
      optedOut: z.boolean(),
    }),
  ),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});
export type ResultContactsPage = z.infer<typeof resultContactsPage>;
