import { sql } from 'drizzle-orm';
import {
  EMPTY_BALANCE,
  applyEntry,
  type Balance,
  type CreditEntryKind,
  type CreditPool,
  type DisputeState,
  type OrderStatus,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';

/**
 * S08 storage: the credit ledger and balances, trial grants, the operator's
 * hosted budget (through owner-owned functions only) and one-time purchase
 * orders with their payment notices, refunds and disputes. Callers run inside
 * withDbContext() with the workspace set; every query also names it.
 */

const iso = (v: string | Date | null): string | null => (v === null ? null : new Date(v).toISOString());

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export type Balances = Record<CreditPool, Balance>;

export async function getBalances(tx: Transaction, workspaceId: string): Promise<Balances> {
  const rows = await tx.execute<{
    pool: CreditPool;
    available: number;
    reserved: number;
    frozen: number;
    consumed: number;
  }>(
    sql`select pool, available, reserved, frozen, consumed from coldoutbox.credit_balances where workspace_id = ${workspaceId}`,
  );
  const out: Balances = { trial: { ...EMPTY_BALANCE }, purchased: { ...EMPTY_BALANCE } };
  for (const r of rows.rows)
    out[r.pool] = { available: r.available, reserved: r.reserved, frozen: r.frozen, consumed: r.consumed };
  return out;
}

export interface CreditChange {
  workspaceId: string;
  pool: CreditPool;
  kind: CreditEntryKind;
  units: number;
  /** Unique per workspace: the same key never applies twice. */
  key: string;
  aiTaskId?: string | null;
  orderId?: string | null;
  reversesEntryId?: string | null;
  actorUserId?: string | null;
}

export type CreditResult =
  | { applied: true; entryId: string; balance: Balance }
  | { applied: false; reason: 'duplicate' | 'insufficient'; balance: Balance; entryId: string | null };

/**
 * Append one entry and change the balance with it, under the balance row's
 * lock. A key already used returns 'duplicate' without changing anything; a
 * change that would make any figure negative returns 'insufficient'.
 */
export async function applyCredit(tx: Transaction, c: CreditChange): Promise<CreditResult> {
  await tx.execute(sql`
    insert into coldoutbox.credit_balances (workspace_id, pool) values (${c.workspaceId}, ${c.pool})
    on conflict (workspace_id, pool) do nothing`);
  const locked = await tx.execute<{ available: number; reserved: number; frozen: number; consumed: number }>(sql`
    select available, reserved, frozen, consumed from coldoutbox.credit_balances
     where workspace_id = ${c.workspaceId} and pool = ${c.pool} for update`);
  const row = locked.rows[0];
  if (!row) throw new Error('balance row missing');
  const before: Balance = { ...row };
  const existing = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.credit_entries where workspace_id = ${c.workspaceId} and entry_key = ${c.key}`);
  if (existing.rows[0]) return { applied: false, reason: 'duplicate', balance: before, entryId: existing.rows[0].id };
  const after = applyEntry(before, c.kind, c.units);
  if (!after) return { applied: false, reason: 'insufficient', balance: before, entryId: null };
  await tx.execute(sql`
    update coldoutbox.credit_balances
       set available = ${after.available}, reserved = ${after.reserved}, frozen = ${after.frozen},
           consumed = ${after.consumed}, updated_at = now()
     where workspace_id = ${c.workspaceId} and pool = ${c.pool}`);
  const inserted = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.credit_entries
      (workspace_id, pool, kind, units, entry_key, ai_task_id, order_id, reverses_entry_id,
       available_after, reserved_after, frozen_after, actor_user_id)
    values (${c.workspaceId}, ${c.pool}, ${c.kind}, ${c.units}, ${c.key}, ${c.aiTaskId ?? null}, ${c.orderId ?? null},
            ${c.reversesEntryId ?? null}, ${after.available}, ${after.reserved}, ${after.frozen}, ${c.actorUserId ?? null})
    returning id`);
  const entryId = inserted.rows[0]?.id;
  if (!entryId) throw new Error('credit entry was not written');
  return { applied: true, entryId, balance: after };
}

export interface CreditEntryRow {
  id: string;
  pool: CreditPool;
  kind: CreditEntryKind;
  units: number;
  availableAfter: number;
  reservedAfter: number;
  frozenAfter: number;
  aiTaskId: string | null;
  taskStatus: string | null;
  taskStep: string | null;
  campaignName: string | null;
  orderId: string | null;
  receiptNumber: string | null;
  actorName: string | null;
  createdAt: string;
}

export async function listCreditEntries(
  tx: Transaction,
  workspaceId: string,
  options: { limit: number; pool?: CreditPool | null },
): Promise<CreditEntryRow[]> {
  const rows = await tx.execute<{
    id: string;
    pool: CreditPool;
    kind: CreditEntryKind;
    units: number;
    available_after: number;
    reserved_after: number;
    frozen_after: number;
    ai_task_id: string | null;
    task_status: string | null;
    task_step: string | null;
    campaign_name: string | null;
    order_id: string | null;
    receipt_number: string | null;
    actor_name: string | null;
    created_at: string;
  }>(sql`
    select e.id, e.pool, e.kind, e.units, e.available_after, e.reserved_after, e.frozen_after, e.ai_task_id,
           t.status as task_status, t.step as task_step, c.name as campaign_name, e.order_id, o.receipt_number,
           u.display_name as actor_name, e.created_at::text as created_at
      from coldoutbox.credit_entries e
      left join coldoutbox.ai_tasks t on t.workspace_id = e.workspace_id and t.id = e.ai_task_id
      left join coldoutbox.campaigns c on c.workspace_id = t.workspace_id and c.id = t.campaign_id
      left join coldoutbox.payment_orders o on o.workspace_id = e.workspace_id and o.id = e.order_id
      left join coldoutbox.users u on u.id = e.actor_user_id
     where e.workspace_id = ${workspaceId} ${options.pool ? sql`and e.pool = ${options.pool}` : sql``}
     order by e.created_at desc, e.id desc
     limit ${Math.min(Math.max(options.limit, 1), 200)}`);
  return rows.rows.map((r) => ({
    id: r.id,
    pool: r.pool,
    kind: r.kind,
    units: r.units,
    availableAfter: r.available_after,
    reservedAfter: r.reserved_after,
    frozenAfter: r.frozen_after,
    aiTaskId: r.ai_task_id,
    taskStatus: r.task_status,
    taskStep: r.task_step,
    campaignName: r.campaign_name,
    orderId: r.order_id,
    receiptNumber: r.receipt_number,
    actorName: r.actor_name,
    createdAt: iso(r.created_at) ?? '',
  }));
}

/** Hosted AI requests of this workspace whose unit is still reserved (queued, running, waiting or unknown). */
export async function pendingHostedTasks(tx: Transaction, workspaceId: string, limit = 20) {
  const rows = await tx.execute<{
    id: string;
    payer: string;
    status: string;
    step: string | null;
    campaign_id: string | null;
    campaign_name: string | null;
    provider_task_id: string | null;
    error_code: string | null;
    created_at: string;
  }>(sql`
    select t.id, t.payer, t.status, t.step, t.campaign_id, c.name as campaign_name, t.provider_task_id, t.error_code,
           t.created_at::text as created_at
      from coldoutbox.ai_tasks t
      left join coldoutbox.campaigns c on c.workspace_id = t.workspace_id and c.id = t.campaign_id
     where t.workspace_id = ${workspaceId} and t.units > 0 and t.status in ('queued', 'running', 'submitted', 'unknown')
     order by t.created_at desc limit ${limit}`);
  return rows.rows.map((r) => ({
    id: r.id,
    payer: r.payer,
    status: r.status,
    step: r.step,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    providerTaskId: r.provider_task_id,
    errorCode: r.error_code,
    createdAt: iso(r.created_at) ?? '',
  }));
}

// ---------------------------------------------------------------------------
// Trial grants
// ---------------------------------------------------------------------------

export interface TrialGrantRow {
  id: string;
  workspaceId: string;
  workspaceName: string | null;
  units: number;
  createdAt: string;
}

/** The signed-in person's own grant, if any (row security shows no one else's). */
export async function ownTrialGrant(tx: Transaction, userId: string): Promise<TrialGrantRow | null> {
  const rows = await tx.execute<{
    id: string;
    workspace_id: string;
    workspace_name: string | null;
    units: number;
    created_at: string;
  }>(sql`
    select g.id, g.workspace_id, w.name as workspace_name, g.units, g.created_at::text as created_at
      from coldoutbox.trial_grants g left join coldoutbox.workspaces w on w.id = g.workspace_id
     where g.user_id = ${userId}`);
  const r = rows.rows[0];
  return r
    ? {
        id: r.id,
        workspaceId: r.workspace_id,
        workspaceName: r.workspace_name,
        units: r.units,
        createdAt: iso(r.created_at) ?? '',
      }
    : null;
}

/** 'identity' or 'network' when a trial already exists for either key, else null. Reveals no other row. */
export async function trialConflict(
  tx: Transaction,
  identityKey: string,
  networkKey: string | null,
): Promise<'identity' | 'network' | null> {
  const rows = await tx.execute<{ conflict: 'identity' | 'network' | null }>(
    sql`select coldoutbox.trial_grant_conflict(${identityKey}, ${networkKey}) as conflict`,
  );
  return rows.rows[0]?.conflict ?? null;
}

export async function pruneTrialNetworks(tx: Transaction): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`select coldoutbox.trial_prune_networks() as n`);
  return rows.rows[0]?.n ?? 0;
}

/** Insert a grant; null when the identity, person or network already has one (no error, nothing written). */
export async function insertTrialGrant(
  tx: Transaction,
  g: {
    identityKey: string;
    networkKey: string | null;
    retentionDays: number;
    userId: string;
    workspaceId: string;
    units: number;
    committedMicros: number;
  },
): Promise<string | null> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.trial_grants
      (identity_key, network_key, network_expires_at, user_id, workspace_id, units, committed_micros)
    values (${g.identityKey}, ${g.networkKey},
            ${g.networkKey === null ? null : sql`now() + make_interval(days => ${g.retentionDays})`},
            ${g.userId}, ${g.workspaceId}, ${g.units}, ${g.committedMicros})
    on conflict do nothing returning id`);
  return rows.rows[0]?.id ?? null;
}

/** The stable Google identity (issuer and subject) of a person, for the identity key. */
export async function userIdentity(
  tx: Transaction,
  userId: string,
): Promise<{ issuer: string; subject: string } | null> {
  const rows = await tx.execute<{ issuer: string; subject: string }>(
    sql`select issuer, subject from coldoutbox.users where id = ${userId}`,
  );
  return rows.rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Operator budget (owner-owned functions; the runtime role cannot read the tables)
// ---------------------------------------------------------------------------

export type BudgetCode =
  'ok' | 'cost_unknown' | 'paused' | 'busy' | 'user_daily_limit' | 'daily_limit' | 'trial_unfunded' | 'total_limit';

export async function budgetGrantTrial(
  tx: Transaction,
  p: { units: number; maxMicros: number | null; allowanceMicros: number; totalLimitMicros: number },
): Promise<BudgetCode> {
  const rows = await tx.execute<{ code: BudgetCode }>(sql`
    select coldoutbox.ai_budget_grant_trial(${p.units}::integer, ${p.maxMicros}::bigint, ${p.allowanceMicros}::bigint,
      ${p.totalLimitMicros}::bigint) as code`);
  return rows.rows[0]?.code ?? 'paused';
}

export async function budgetReserve(
  tx: Transaction,
  p: {
    taskId: string;
    workspaceId: string;
    userId: string;
    pool: CreditPool;
    maxMicros: number | null;
    totalLimitMicros: number;
    dailyLimitMicros: number;
    userDailyDrafts: number;
  },
): Promise<BudgetCode> {
  const rows = await tx.execute<{ code: BudgetCode }>(sql`
    select coldoutbox.ai_budget_reserve(${p.taskId}::uuid, ${p.workspaceId}::uuid, ${p.userId}::uuid, ${p.pool},
      ${p.maxMicros}::bigint, ${p.totalLimitMicros}::bigint, ${p.dailyLimitMicros}::bigint, ${p.userDailyDrafts}::integer) as code`);
  return rows.rows[0]?.code ?? 'paused';
}

/** Take a concurrent hosted slot just before calling the provider: ok, busy (try later), paused, done or missing. */
export async function budgetStart(
  tx: Transaction,
  p: { taskId: string; workspaceId: string; concurrency: number },
): Promise<'ok' | 'busy' | 'paused' | 'done' | 'missing'> {
  const rows = await tx.execute<{ code: 'ok' | 'busy' | 'paused' | 'done' | 'missing' }>(sql`
    select coldoutbox.ai_budget_start(${p.taskId}::uuid, ${p.workspaceId}::uuid, ${p.concurrency}::integer) as code`);
  return rows.rows[0]?.code ?? 'missing';
}

export type BudgetOutcome = 'consumed' | 'released' | 'lost' | 'held';

export async function budgetFinish(
  tx: Transaction,
  p: { taskId: string; workspaceId: string; outcome: BudgetOutcome; actualMicros: number | null },
): Promise<string> {
  const rows = await tx.execute<{ code: string }>(sql`
    select coldoutbox.ai_budget_finish(${p.taskId}::uuid, ${p.workspaceId}::uuid, ${p.outcome}, ${p.actualMicros}::bigint) as code`);
  return rows.rows[0]?.code ?? 'missing';
}

export interface BudgetStatus {
  trialCommittedMicros: number;
  trialReservedMicros: number;
  trialSpentMicros: number;
  paidReservedMicros: number;
  paidSpentMicros: number;
  inFlight: number;
  trialGrants: number;
  overMaxEvents: number;
  paused: boolean;
  todayReservedMicros: number;
  todaySpentMicros: number;
}

export async function budgetStatus(tx: Transaction): Promise<BudgetStatus> {
  const rows = await tx.execute<Record<string, string | number | boolean>>(
    sql`select * from coldoutbox.ai_budget_status()`,
  );
  const r = rows.rows[0] ?? {};
  const num = (k: string) => Number(r[k] ?? 0);
  return {
    trialCommittedMicros: num('trial_committed_micros'),
    trialReservedMicros: num('trial_reserved_micros'),
    trialSpentMicros: num('trial_spent_micros'),
    paidReservedMicros: num('paid_reserved_micros'),
    paidSpentMicros: num('paid_spent_micros'),
    inFlight: num('in_flight'),
    trialGrants: num('trial_grants'),
    overMaxEvents: num('over_max_events'),
    paused: r.paused === true,
    todayReservedMicros: num('today_reserved_micros'),
    todaySpentMicros: num('today_spent_micros'),
  };
}

// ---------------------------------------------------------------------------
// Orders, payment notices, refunds and disputes
// ---------------------------------------------------------------------------

export interface OrderRow {
  id: string;
  workspaceId: string;
  operationKey: string;
  packId: string;
  units: number;
  amountMinor: number;
  currency: string;
  provider: 'simulated' | 'razorpay';
  environment: 'test' | 'live';
  merchantId: string | null;
  providerCheckoutId: string | null;
  checkoutUrl: string | null;
  status: OrderStatus;
  reviewReason: string | null;
  providerPaymentId: string | null;
  receiptNumber: string | null;
  lastAttemptFailed: boolean;
  refundedMinor: number;
  refundedUnits: number;
  unrecoveredUnits: number;
  disputeState: DisputeState;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  paidAt: string | null;
  checkedAt: string | null;
}

type OrderDbRow = {
  id: string;
  workspace_id: string;
  operation_key: string;
  pack_id: string;
  units: number;
  amount_minor: string | number;
  currency: string;
  provider: OrderRow['provider'];
  environment: OrderRow['environment'];
  merchant_id: string | null;
  provider_checkout_id: string | null;
  checkout_url: string | null;
  status: OrderStatus;
  review_reason: string | null;
  provider_payment_id: string | null;
  receipt_number: string | null;
  last_attempt_failed: boolean;
  refunded_minor: string | number;
  refunded_units: number;
  unrecovered_units: number;
  dispute_state: DisputeState;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
  paid_at: string | null;
  checked_at: string | null;
};

const ORDER_COLUMNS = sql`o.id, o.workspace_id, o.operation_key, o.pack_id, o.units, o.amount_minor, o.currency, o.provider,
  o.environment, o.merchant_id, o.provider_checkout_id, o.checkout_url, o.status, o.review_reason, o.provider_payment_id,
  o.receipt_number, o.last_attempt_failed, o.refunded_minor, o.refunded_units, o.unrecovered_units, o.dispute_state,
  o.created_by, u.display_name as created_by_name, o.created_at::text as created_at, o.updated_at::text as updated_at,
  o.paid_at::text as paid_at, o.checked_at::text as checked_at`;

const toOrder = (r: OrderDbRow): OrderRow => ({
  id: r.id,
  workspaceId: r.workspace_id,
  operationKey: r.operation_key,
  packId: r.pack_id,
  units: r.units,
  amountMinor: Number(r.amount_minor),
  currency: r.currency,
  provider: r.provider,
  environment: r.environment,
  merchantId: r.merchant_id,
  providerCheckoutId: r.provider_checkout_id,
  checkoutUrl: r.checkout_url,
  status: r.status,
  reviewReason: r.review_reason,
  providerPaymentId: r.provider_payment_id,
  receiptNumber: r.receipt_number,
  lastAttemptFailed: r.last_attempt_failed,
  refundedMinor: Number(r.refunded_minor),
  refundedUnits: r.refunded_units,
  unrecoveredUnits: r.unrecovered_units,
  disputeState: r.dispute_state,
  createdBy: r.created_by,
  createdByName: r.created_by_name,
  createdAt: iso(r.created_at) ?? '',
  updatedAt: iso(r.updated_at) ?? '',
  paidAt: iso(r.paid_at),
  checkedAt: iso(r.checked_at),
});

export async function insertOrder(
  tx: Transaction,
  o: {
    workspaceId: string;
    operationKey: string;
    packId: string;
    units: number;
    amountMinor: number;
    currency: string;
    provider: OrderRow['provider'];
    environment: OrderRow['environment'];
    merchantId: string | null;
    userId: string;
  },
): Promise<{ id: string; created: boolean }> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.payment_orders
      (workspace_id, operation_key, pack_id, units, amount_minor, currency, provider, environment, merchant_id, created_by)
    values (${o.workspaceId}, ${o.operationKey}, ${o.packId}, ${o.units}, ${o.amountMinor}, ${o.currency}, ${o.provider},
            ${o.environment}, ${o.merchantId}, ${o.userId})
    on conflict (workspace_id, operation_key) do nothing returning id`);
  const id = rows.rows[0]?.id;
  if (id) return { id, created: true };
  const existing = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.payment_orders where workspace_id = ${o.workspaceId} and operation_key = ${o.operationKey}`);
  const found = existing.rows[0]?.id;
  if (!found) throw new Error('order was not written');
  return { id: found, created: false };
}

export async function getOrder(
  tx: Transaction,
  workspaceId: string,
  id: string,
  options: { lock?: boolean } = {},
): Promise<OrderRow | null> {
  if (options.lock)
    await tx.execute(
      sql`select 1 from coldoutbox.payment_orders where workspace_id = ${workspaceId} and id = ${id} for update`,
    );
  const rows = await tx.execute<OrderDbRow>(sql`
    select ${ORDER_COLUMNS} from coldoutbox.payment_orders o left join coldoutbox.users u on u.id = o.created_by
     where o.workspace_id = ${workspaceId} and o.id = ${id}`);
  const r = rows.rows[0];
  return r ? toOrder(r) : null;
}

/** For a verified payment notice: the one order it names (context paymentOrderId), to learn its workspace. */
export async function orderWorkspaceForNotice(tx: Transaction, orderId: string): Promise<string | null> {
  const rows = await tx.execute<{ workspace_id: string }>(
    sql`select workspace_id from coldoutbox.payment_orders where id = ${orderId}`,
  );
  return rows.rows[0]?.workspace_id ?? null;
}

export async function listOrders(tx: Transaction, workspaceId: string, limit = 50): Promise<OrderRow[]> {
  const rows = await tx.execute<OrderDbRow>(sql`
    select ${ORDER_COLUMNS} from coldoutbox.payment_orders o left join coldoutbox.users u on u.id = o.created_by
     where o.workspace_id = ${workspaceId} order by o.created_at desc limit ${limit}`);
  return rows.rows.map(toOrder);
}

export interface OrderPatch {
  status?: OrderStatus;
  reviewReason?: string | null;
  providerCheckoutId?: string;
  checkoutUrl?: string;
  providerPaymentId?: string;
  receiptNumber?: string;
  lastAttemptFailed?: boolean;
  refundedMinor?: number;
  refundedUnits?: number;
  unrecoveredUnits?: number;
  disputeState?: DisputeState;
  paid?: boolean;
  checked?: boolean;
}

export async function updateOrder(tx: Transaction, workspaceId: string, id: string, p: OrderPatch): Promise<void> {
  const sets = [sql`updated_at = now()`];
  if (p.status !== undefined) sets.push(sql`status = ${p.status}`);
  if (p.reviewReason !== undefined) sets.push(sql`review_reason = ${p.reviewReason}`);
  if (p.providerCheckoutId !== undefined) sets.push(sql`provider_checkout_id = ${p.providerCheckoutId}`);
  if (p.checkoutUrl !== undefined) sets.push(sql`checkout_url = ${p.checkoutUrl}`);
  if (p.providerPaymentId !== undefined) sets.push(sql`provider_payment_id = ${p.providerPaymentId}`);
  if (p.receiptNumber !== undefined) sets.push(sql`receipt_number = ${p.receiptNumber}`);
  if (p.lastAttemptFailed !== undefined) sets.push(sql`last_attempt_failed = ${p.lastAttemptFailed}`);
  if (p.refundedMinor !== undefined) sets.push(sql`refunded_minor = ${p.refundedMinor}`);
  if (p.refundedUnits !== undefined) sets.push(sql`refunded_units = ${p.refundedUnits}`);
  if (p.unrecoveredUnits !== undefined) sets.push(sql`unrecovered_units = ${p.unrecoveredUnits}`);
  if (p.disputeState !== undefined) sets.push(sql`dispute_state = ${p.disputeState}`);
  if (p.paid) sets.push(sql`paid_at = coalesce(paid_at, now())`);
  if (p.checked) sets.push(sql`checked_at = now()`);
  await tx.execute(sql`
    update coldoutbox.payment_orders set ${sql.join(sets, sql`, `)} where workspace_id = ${workspaceId} and id = ${id}`);
}

/** Record a notice by its provider event ID; false when it was already recorded (a repeat). */
export async function insertPaymentEvent(
  tx: Transaction,
  e: {
    workspaceId: string;
    orderId: string;
    provider: OrderRow['provider'];
    eventId: string;
    eventType: string;
    outcome: string;
  },
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.payment_events (workspace_id, order_id, provider, event_id, event_type, outcome)
    values (${e.workspaceId}, ${e.orderId}, ${e.provider}, ${e.eventId}, ${e.eventType.slice(0, 60)}, ${e.outcome.slice(0, 40)})
    on conflict (provider, event_id) do nothing returning id`);
  return rows.rows.length > 0;
}

export async function paymentEventsForOrder(tx: Transaction, workspaceId: string, orderId: string) {
  const rows = await tx.execute<{ event_type: string; outcome: string; received_at: string }>(sql`
    select event_type, outcome, received_at::text as received_at from coldoutbox.payment_events
     where workspace_id = ${workspaceId} and order_id = ${orderId} order by received_at limit 100`);
  return rows.rows.map((r) => ({ eventType: r.event_type, outcome: r.outcome, receivedAt: iso(r.received_at) ?? '' }));
}

export interface RefundRow {
  providerRefundId: string;
  amountMinor: number;
  unitsReversed: number;
  unitsUnrecovered: number;
  processedAt: string;
}

export async function refundsForOrder(tx: Transaction, workspaceId: string, orderId: string): Promise<RefundRow[]> {
  const rows = await tx.execute<{
    provider_refund_id: string;
    amount_minor: string | number;
    units_reversed: number;
    units_unrecovered: number;
    processed_at: string;
  }>(sql`
    select provider_refund_id, amount_minor, units_reversed, units_unrecovered, processed_at::text as processed_at
      from coldoutbox.payment_refunds where workspace_id = ${workspaceId} and order_id = ${orderId}
     order by processed_at`);
  return rows.rows.map((r) => ({
    providerRefundId: r.provider_refund_id,
    amountMinor: Number(r.amount_minor),
    unitsReversed: r.units_reversed,
    unitsUnrecovered: r.units_unrecovered,
    processedAt: iso(r.processed_at) ?? '',
  }));
}

export async function insertRefund(
  tx: Transaction,
  r: {
    workspaceId: string;
    orderId: string;
    provider: OrderRow['provider'];
    providerRefundId: string;
    amountMinor: number;
    unitsReversed: number;
    unitsUnrecovered: number;
    entryId: string | null;
  },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.payment_refunds
      (workspace_id, order_id, provider, provider_refund_id, amount_minor, units_reversed, units_unrecovered, entry_id)
    values (${r.workspaceId}, ${r.orderId}, ${r.provider}, ${r.providerRefundId}, ${r.amountMinor}, ${r.unitsReversed},
            ${r.unitsUnrecovered}, ${r.entryId})`);
}

export interface DisputeRow {
  providerDisputeId: string;
  amountMinor: number;
  status: 'reported' | 'open' | 'won' | 'lost' | 'closed';
  unitsFrozen: number;
  updatedAt: string;
}

export async function disputesForOrder(tx: Transaction, workspaceId: string, orderId: string): Promise<DisputeRow[]> {
  const rows = await tx.execute<{
    provider_dispute_id: string;
    amount_minor: string | number;
    status: DisputeRow['status'];
    units_frozen: number;
    updated_at: string;
  }>(sql`
    select provider_dispute_id, amount_minor, status, units_frozen, updated_at::text as updated_at
      from coldoutbox.payment_disputes where workspace_id = ${workspaceId} and order_id = ${orderId}
     order by created_at`);
  return rows.rows.map((r) => ({
    providerDisputeId: r.provider_dispute_id,
    amountMinor: Number(r.amount_minor),
    status: r.status,
    unitsFrozen: r.units_frozen,
    updatedAt: iso(r.updated_at) ?? '',
  }));
}

/** Note a dispute a verified notice named, before its state is read from the provider. */
export async function reportDispute(
  tx: Transaction,
  d: { workspaceId: string; orderId: string; provider: OrderRow['provider']; providerDisputeId: string },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.payment_disputes (workspace_id, order_id, provider, provider_dispute_id, amount_minor, status)
    values (${d.workspaceId}, ${d.orderId}, ${d.provider}, ${d.providerDisputeId}, 0, 'reported')
    on conflict (provider, provider_dispute_id) do nothing`);
}

export async function updateDispute(
  tx: Transaction,
  d: {
    workspaceId: string;
    provider: OrderRow['provider'];
    providerDisputeId: string;
    amountMinor: number;
    status: DisputeRow['status'];
    unitsFrozen: number;
  },
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.payment_disputes
       set amount_minor = ${d.amountMinor}, status = ${d.status}, units_frozen = ${d.unitsFrozen}, updated_at = now()
     where workspace_id = ${d.workspaceId} and provider = ${d.provider} and provider_dispute_id = ${d.providerDisputeId}`);
}

// ---------------------------------------------------------------------------
// Batch drafting
// ---------------------------------------------------------------------------

/** People in a campaign who already have an AI version or an open AI request for a step (not offered again in a batch). */
export async function aiDraftedLeadIds(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  step: string,
): Promise<Set<string>> {
  const rows = await tx.execute<{ lead_id: string }>(sql`
    select lead_id from coldoutbox.campaign_draft_edits
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and step = ${step} and origin = 'ai'
    union
    select lead_id from coldoutbox.ai_tasks
     where workspace_id = ${workspaceId} and campaign_id = ${campaignId} and step = ${step} and kind = 'draft'
       and status in ('queued', 'running', 'submitted', 'unknown')`);
  return new Set(rows.rows.map((r) => r.lead_id));
}

export async function paymentEventSeen(
  tx: Transaction,
  provider: OrderRow['provider'],
  eventId: string,
): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(
    sql`select id from coldoutbox.payment_events where provider = ${provider} and event_id = ${eventId}`,
  );
  return rows.rows.length > 0;
}

export async function workspaceNameOf(tx: Transaction, workspaceId: string): Promise<string | null> {
  const rows = await tx.execute<{ name: string }>(
    sql`select name from coldoutbox.workspaces where id = ${workspaceId}`,
  );
  return rows.rows[0]?.name ?? null;
}
