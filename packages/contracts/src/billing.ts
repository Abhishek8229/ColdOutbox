import { z } from 'zod';
import {
  AI_PAYERS,
  AI_TASK_STATES,
  CREDIT_ENTRY_KINDS,
  CREDIT_POOLS,
  DISPUTE_STATES,
  ORDER_STATUSES,
  SEQUENCE_STEPS,
} from '@coldoutbox/core';
import { payerOption } from './ai.ts';

/**
 * S08 contracts: the free trial, drafting-unit balances and history, held
 * AI requests, one-time purchases with receipts, and batch AI drafting.
 * Nothing here carries a key, a card detail, a network address or another
 * workspace's data. The operator's own provider spending is never shown.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const operationKey = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const TRIAL_STATES = [
  'off',
  'available',
  'claimed',
  'claimed_elsewhere',
  'identity_used',
  'network_used',
  'unfunded',
  'paused',
  'not_owner',
] as const;

export const balanceView = z.object({
  available: z.number().int(),
  reserved: z.number().int(),
  frozen: z.number().int(),
  consumed: z.number().int(),
});

export const pendingTaskView = z.object({
  id: z.uuid(),
  payer: z.enum(AI_PAYERS),
  status: z.enum(AI_TASK_STATES),
  statusText: z.string(),
  step: z.enum(SEQUENCE_STEPS).nullable(),
  campaignId: z.uuid().nullable(),
  campaignName: z.string().nullable(),
  createdAt: isoDateTime,
  checkable: z.boolean(),
  resolvable: z.boolean(),
});

export const packView = z.object({
  id: z.string(),
  label: z.string(),
  units: z.number().int(),
  amountMinor: z.number().int(),
  currency: z.string(),
  priceText: z.string(),
});
export type PackView = z.infer<typeof packView>;

export const creditsOverview = z.object({
  hosted: z.object({
    mode: z.enum(['off', 'simulated', 'live']),
    available: z.boolean(),
    reason: z.string().nullable(),
  }),
  trial: z.object({
    state: z.enum(TRIAL_STATES),
    explanation: z.string(),
    drafts: z.number().int(),
    canClaim: z.boolean(),
    workspaceName: z.string().nullable(),
    claimedAt: isoDateTime.nullable(),
    balance: balanceView,
  }),
  purchased: balanceView,
  pending: z.array(pendingTaskView),
  payments: z.object({
    mode: z.enum(['off', 'simulated', 'razorpay']),
    available: z.boolean(),
    reason: z.string().nullable(),
    packs: z.array(packView),
    disclosure: z.string(),
    termsUrl: z.string().nullable(),
    supportContact: z.string().nullable(),
  }),
  afterTrial: z.array(z.string()),
  can: z.object({ spend: z.boolean(), manage: z.boolean() }),
  manualAlwaysFree: z.literal(true),
});
export type CreditsOverview = z.infer<typeof creditsOverview>;

export const creditEntryView = z.object({
  id: z.uuid(),
  pool: z.enum(CREDIT_POOLS),
  kind: z.enum(CREDIT_ENTRY_KINDS),
  kindText: z.string(),
  units: z.number().int(),
  /** Positive when spendable units grew, negative when they shrank, zero for a reserved unit being used. */
  change: z.number().int(),
  availableAfter: z.number().int(),
  reservedAfter: z.number().int(),
  frozenAfter: z.number().int(),
  step: z.enum(SEQUENCE_STEPS).nullable(),
  campaignName: z.string().nullable(),
  taskId: z.uuid().nullable(),
  taskStatusText: z.string().nullable(),
  orderId: z.uuid().nullable(),
  receiptNumber: z.string().nullable(),
  actor: z.string().nullable(),
  createdAt: isoDateTime,
});
export const creditHistory = z.object({ entries: z.array(creditEntryView) });
export type CreditHistory = z.infer<typeof creditHistory>;

export const claimTrialRequest = z.object({ confirm: z.literal(true) });

export const orderView = z.object({
  id: z.uuid(),
  packId: z.string(),
  units: z.number().int(),
  amountMinor: z.number().int(),
  currency: z.string(),
  priceText: z.string(),
  provider: z.enum(['simulated', 'razorpay']),
  environment: z.enum(['test', 'live']),
  status: z.enum(ORDER_STATUSES),
  statusText: z.string(),
  receiptNumber: z.string().nullable(),
  providerReference: z.string().nullable(),
  providerPaymentId: z.string().nullable(),
  /** The provider's hosted page while payment is pending; never anything else. */
  checkoutUrl: z.string().nullable(),
  lastAttemptFailed: z.boolean(),
  refundedMinor: z.number().int(),
  refundedUnits: z.number().int(),
  unrecoveredUnits: z.number().int(),
  disputeState: z.enum(DISPUTE_STATES),
  createdBy: z.string().nullable(),
  createdAt: isoDateTime,
  paidAt: isoDateTime.nullable(),
  checkedAt: isoDateTime.nullable(),
  refunds: z.array(
    z.object({
      reference: z.string(),
      amountMinor: z.number().int(),
      unitsReversed: z.number().int(),
      unitsUnrecovered: z.number().int(),
      processedAt: isoDateTime,
    }),
  ),
  disputes: z.array(
    z.object({ reference: z.string(), status: z.string(), unitsFrozen: z.number().int(), updatedAt: isoDateTime }),
  ),
  events: z.array(z.object({ eventType: z.string(), outcome: z.string(), receivedAt: isoDateTime })),
});
export type OrderView = z.infer<typeof orderView>;
export const orderList = z.object({ orders: z.array(orderView) });
export type OrderList = z.infer<typeof orderList>;

export const checkoutRequest = z.object({
  packId: z.string().min(1).max(40),
  operationKey,
  confirm: z.literal(true),
});

export const batchPreview = z.object({
  step: z.enum(SEQUENCE_STEPS),
  available: z.boolean(),
  reason: z.string().nullable(),
  /** People who would get a new AI draft (no AI version or open request for this step yet). */
  eligible: z.number().int(),
  /** How many a single batch takes; the rest stay for a later batch. */
  limit: z.number().int(),
  payers: z.array(payerOption),
  /** The people and provider input counted here; a batch request sends it back unchanged. */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  /** Final revamp: people who still need a draft of this step in total, beyond this batch. */
  remaining: z.number().int().optional(),
  /** Final revamp: people skipped because their draft is approved (never replaced in bulk). */
  approvedKept: z.number().int().optional(),
  /** Final revamp: people with an existing draft that a replace would rewrite. */
  existing: z.number().int().optional(),
});
export type BatchPreview = z.infer<typeof batchPreview>;

export const batchRequest = z.object({
  step: z.enum(SEQUENCE_STEPS),
  payer: z.enum(AI_PAYERS),
  /** The count the person was shown and confirmed. A different count is refused, nothing is requested. */
  expectedCount: z.number().int().min(1).max(100),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  operationKey,
  confirm: z.literal(true),
  /** Final revamp: only these people (selected in the writing workspace). */
  leadIds: z.array(z.uuid()).max(1000).optional(),
  /** Final revamp: also rewrite existing drafts that are not approved. Asked for explicitly. */
  replace: z.boolean().optional(),
});
export const batchResult = z.object({
  created: z.number().int(),
  unitsReserved: z.number().int(),
  taskIds: z.array(z.uuid()),
});
export type BatchResult = z.infer<typeof batchResult>;
