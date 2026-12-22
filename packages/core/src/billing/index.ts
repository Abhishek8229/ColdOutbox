import type { AiPayer } from '../ai/index.ts';

/**
 * S08 business rules for the hosted trial (TRY), drafting units and their
 * ledger, the operator's hosted budget (BUD) and one-time purchases (PAY).
 * Pure functions only: the database enforces uniqueness and balances, these
 * decide what an event means.
 */

/** Successful hosted drafts in the free trial (PRD TRY). Not configurable. */
export const TRIAL_DRAFTS = 10;

export const CREDIT_POOLS = ['trial', 'purchased'] as const;
export type CreditPool = (typeof CREDIT_POOLS)[number];

export const poolForPayer = (payer: AiPayer): CreditPool | null =>
  payer === 'hosted_trial' ? 'trial' : payer === 'purchased' ? 'purchased' : null;

/**
 * Ledger entry kinds. Every change to a balance is one appended entry with a
 * unique key, so a repeated request, notice or job never applies twice.
 * - grant, purchase: units added to the spendable balance.
 * - reserve: a spendable unit set aside for one AI request.
 * - release: a reserved unit returned (confirmed failure or empty result).
 * - consume: a reserved unit used by a saved, usable draft.
 * - refund: purchased units taken back after a refund (never below zero).
 * - freeze, unfreeze, dispute_loss: units held during a dispute, returned when
 *   it is won, removed when it is lost.
 */
export const CREDIT_ENTRY_KINDS = [
  'grant',
  'purchase',
  'reserve',
  'release',
  'consume',
  'refund',
  'freeze',
  'unfreeze',
  'dispute_loss',
] as const;
export type CreditEntryKind = (typeof CREDIT_ENTRY_KINDS)[number];

export const CREDIT_ENTRY_TEXT: Record<CreditEntryKind, string> = {
  grant: 'Free trial drafts added',
  purchase: 'Purchased units added',
  reserve: 'Reserved for an AI draft',
  release: 'Returned (draft not written)',
  consume: 'Used by an AI draft',
  refund: 'Taken back after a refund',
  freeze: 'Held during a payment dispute',
  unfreeze: 'Released after a dispute was won',
  dispute_loss: 'Removed after a dispute was lost',
};

export interface Balance {
  available: number;
  reserved: number;
  frozen: number;
  consumed: number;
}

export const EMPTY_BALANCE: Balance = { available: 0, reserved: 0, frozen: 0, consumed: 0 };

/** The balance after one entry, or null when it would go below zero (never applied). */
export function applyEntry(b: Balance, kind: CreditEntryKind, units: number): Balance | null {
  if (!Number.isInteger(units) || units <= 0) return null;
  const n = { ...b };
  switch (kind) {
    case 'grant':
    case 'purchase':
      n.available += units;
      break;
    case 'reserve':
      n.available -= units;
      n.reserved += units;
      break;
    case 'release':
      n.reserved -= units;
      n.available += units;
      break;
    case 'consume':
      n.reserved -= units;
      n.consumed += units;
      break;
    case 'refund':
      n.available -= units;
      break;
    case 'freeze':
      n.available -= units;
      n.frozen += units;
      break;
    case 'unfreeze':
      n.frozen -= units;
      n.available += units;
      break;
    case 'dispute_loss':
      n.frozen -= units;
      break;
  }
  return n.available < 0 || n.reserved < 0 || n.frozen < 0 ? null : n;
}

// ---------------------------------------------------------------------------
// Network addresses for the one-trial-per-network rule
// ---------------------------------------------------------------------------

function expandIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4?.[1]) {
    const parts = v4[1].split('.').map(Number);
    if (parts.some((p) => p > 255)) return null;
    tail = [((parts[0] ?? 0) << 8) | (parts[1] ?? 0), ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)];
    s = s.slice(0, -v4[1].length);
    if (s.endsWith(':') && !s.endsWith('::')) s = s.slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const read = (h: string | undefined) => (h ? h.split(':').filter((x) => x !== '') : []);
  const head = read(halves[0]).map((x) => parseInt(x, 16));
  const rest = read(halves[1]).map((x) => parseInt(x, 16));
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 && known !== 8) return null;
  const zeros = halves.length === 2 ? 8 - known : 0;
  if (zeros < 0) return null;
  const all = [...head, ...Array<number>(zeros).fill(0), ...rest, ...tail];
  return all.length === 8 && all.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? all : null;
}

/**
 * The network a client address belongs to, in one canonical form: an IPv4
 * address as itself (an IPv4-mapped IPv6 address becomes IPv4), an IPv6
 * address as its /64 prefix, since one subscriber usually holds a whole /64.
 * Returns null for anything that is not an IP address. Only the keyed digest
 * of this value is stored.
 */
export function normalizeNetworkAddress(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const ip = raw.trim();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    return parts.every((p) => p <= 255) ? parts.join('.') : null;
  }
  if (!ip.includes(':') || !/^[0-9a-fA-F:.]+(%[\w.-]+)?$/.test(ip)) return null;
  const g = expandIpv6(ip);
  if (!g) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const a = g[6] ?? 0;
    const b = g[7] ?? 0;
    return `${String(a >> 8)}.${String(a & 0xff)}.${String(b >> 8)}.${String(b & 0xff)}`;
  }
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(':')}::/64`;
}

// ---------------------------------------------------------------------------
// Money: US dollars for provider spend (micro-dollars), minor units for sales
// ---------------------------------------------------------------------------

/** A non-negative decimal dollar amount as integer micro-dollars, or null when it is not one. */
export function usdToMicros(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const m = /^\s*(\d{1,7})(?:\.(\d{1,6})\d*)?\s*$/.exec(value);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = Number(((m[2] ?? '') + '000000').slice(0, 6));
  return whole * 1_000_000 + frac;
}

export const microsToUsd = (micros: number): string => {
  const sign = micros < 0 ? '-' : '';
  const abs = Math.abs(Math.round(micros));
  const cents = Math.round(abs / 10_000);
  return `${sign}$${String(Math.floor(cents / 100))}.${String(cents % 100).padStart(2, '0')}`;
};

/** How many new ten-draft trials the uncommitted allowance can still back, never negative. */
export function trialCapacity(allowanceMicros: number, outstandingMicros: number, maxDraftMicros: number): number {
  if (maxDraftMicros <= 0) return 0;
  return Math.max(0, Math.floor((allowanceMicros - outstandingMicros) / (maxDraftMicros * TRIAL_DRAFTS)));
}

// ---------------------------------------------------------------------------
// Credit packs, configured by the operator. No price is built in.
// ---------------------------------------------------------------------------

export interface CreditPack {
  id: string;
  units: number;
  amountMinor: number;
  currency: string;
  label: string;
}

/** Parse CREDIT_PACKS (a JSON array). Returns the packs or the problems, never both. */
export function parseCreditPacks(raw: string | undefined): { packs: CreditPack[]; problems: string[] } {
  if (raw === undefined || raw.trim() === '') return { packs: [], problems: [] };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { packs: [], problems: ['CREDIT_PACKS: must be a JSON array'] };
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > 6)
    return { packs: [], problems: ['CREDIT_PACKS: must be a JSON array of one to six packs'] };
  const packs: CreditPack[] = [];
  const problems: string[] = [];
  for (const [i, item] of value.entries()) {
    const p = item as Record<string, unknown>;
    const id = typeof p.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,30}$/.test(p.id) ? p.id : null;
    const units = typeof p.units === 'number' && Number.isInteger(p.units) && p.units >= 1 && p.units <= 10_000;
    const amount =
      typeof p.amountMinor === 'number' &&
      Number.isInteger(p.amountMinor) &&
      p.amountMinor >= 100 &&
      p.amountMinor <= 100_000_000;
    const currency = typeof p.currency === 'string' && /^[A-Z]{3}$/.test(p.currency);
    if (!id || !units || !amount || !currency || packs.some((x) => x.id === id)) {
      problems.push(
        `CREDIT_PACKS[${String(i)}]: needs a unique id, whole units 1-10000, amountMinor 100-100000000 and a 3-letter currency`,
      );
      continue;
    }
    packs.push({
      id,
      units: p.units as number,
      amountMinor: p.amountMinor as number,
      currency: p.currency as string,
      label: typeof p.label === 'string' && p.label.trim() ? p.label.trim().slice(0, 40) : `${String(p.units)} drafts`,
    });
  }
  return problems.length > 0 ? { packs: [], problems } : { packs, problems };
}

/** An amount in minor units as text, e.g. 49900 INR -> "INR 499.00". Two decimals for every currency shown. */
export const formatMinor = (amountMinor: number, currency: string): string =>
  `${currency} ${String(Math.floor(amountMinor / 100))}.${String(amountMinor % 100).padStart(2, '0')}`;

// ---------------------------------------------------------------------------
// Orders and the provider's account of them
// ---------------------------------------------------------------------------

export const ORDER_STATUSES = [
  'creating',
  'pending',
  'paid',
  'failed',
  'cancelled',
  'expired',
  'refunded',
  'review',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_STATUS_TEXT: Record<OrderStatus, string> = {
  creating: 'Starting checkout',
  pending: 'Waiting for payment confirmation',
  paid: 'Paid, units added',
  failed: 'Payment failed, nothing was charged by ColdOutbox',
  cancelled: 'Cancelled, no units added',
  expired: 'Checkout expired, no units added',
  refunded: 'Refunded',
  review: 'Held for review: the provider’s details did not match the order',
};

export const DISPUTE_STATES = ['none', 'open', 'won', 'lost'] as const;
export type DisputeState = (typeof DISPUTE_STATES)[number];

/** What the payment provider reports for one checkout, read from the provider server-side. */
export interface ProviderCheckoutState {
  /** Our order ID as the provider recorded it (reference). */
  reference: string | null;
  merchantId: string | null;
  environment: 'test' | 'live';
  amountMinor: number;
  currency: string;
  status: 'open' | 'paid' | 'cancelled' | 'expired';
  payments: {
    id: string;
    status: 'captured' | 'authorized' | 'failed' | 'refunded';
    amountMinor: number;
    currency: string;
  }[];
  refunds: { id: string; paymentId: string; amountMinor: number; status: 'processed' | 'pending' | 'failed' }[];
  disputes: { id: string; paymentId: string; amountMinor: number; status: 'open' | 'won' | 'lost' | 'closed' }[];
}

export interface OrderExpectation {
  orderId: string;
  amountMinor: number;
  currency: string;
  environment: 'test' | 'live';
  merchantId: string | null;
}

export type CheckoutDecision =
  | { kind: 'mismatch'; reason: string }
  | {
      kind: 'state';
      status: 'pending' | 'paid' | 'failed' | 'cancelled' | 'expired';
      payment: { id: string; amountMinor: number } | null;
      lastAttemptFailed: boolean;
      refunds: { id: string; amountMinor: number }[];
      disputes: { id: string; amountMinor: number; status: 'open' | 'won' | 'lost' | 'closed' }[];
    };

/**
 * Decide what the provider's account of a checkout means. Units are added
 * only for a captured payment whose amount, currency, merchant, environment
 * and reference all match the order fixed on the server. Anything that does
 * not match is held for review, never fulfilled.
 */
export function decideCheckout(order: OrderExpectation, state: ProviderCheckoutState): CheckoutDecision {
  if (state.reference !== order.orderId) return { kind: 'mismatch', reason: 'reference' };
  if (state.environment !== order.environment) return { kind: 'mismatch', reason: 'environment' };
  if (order.merchantId !== null && state.merchantId !== order.merchantId)
    return { kind: 'mismatch', reason: 'merchant' };
  if (state.amountMinor !== order.amountMinor || state.currency !== order.currency)
    return { kind: 'mismatch', reason: 'amount' };
  const captured = state.payments.filter((p) => p.status === 'captured' || p.status === 'refunded');
  if (captured.length > 1) return { kind: 'mismatch', reason: 'several_payments' };
  const paid = captured[0] ?? null;
  if (paid && (paid.amountMinor !== order.amountMinor || paid.currency !== order.currency))
    return { kind: 'mismatch', reason: 'payment_amount' };
  const lastAttemptFailed = state.payments.length > 0 && state.payments.at(-1)?.status === 'failed';
  const refunds = paid
    ? state.refunds
        .filter((r) => r.paymentId === paid.id && r.status === 'processed' && r.amountMinor > 0)
        .map((r) => ({ id: r.id, amountMinor: r.amountMinor }))
    : [];
  if (refunds.reduce((s, r) => s + r.amountMinor, 0) > order.amountMinor)
    return { kind: 'mismatch', reason: 'refund_amount' };
  const disputes = paid
    ? state.disputes
        .filter((d) => d.paymentId === paid.id)
        .map((d) => ({ id: d.id, amountMinor: Math.min(d.amountMinor, order.amountMinor), status: d.status }))
    : [];
  const status = paid
    ? 'paid'
    : state.status === 'cancelled'
      ? 'cancelled'
      : state.status === 'expired'
        ? lastAttemptFailed
          ? 'failed'
          : 'expired'
        : 'pending';
  return {
    kind: 'state',
    status,
    payment: paid ? { id: paid.id, amountMinor: paid.amountMinor } : null,
    lastAttemptFailed,
    refunds,
    disputes,
  };
}

/** Units matching an amount of an order, rounded down so a partial refund never takes more than it paid for. */
export const unitsForAmount = (orderUnits: number, orderAmountMinor: number, amountMinor: number): number =>
  orderAmountMinor <= 0 ? 0 : Math.min(orderUnits, Math.floor((orderUnits * amountMinor) / orderAmountMinor));

/** A receipt number from an order ID and its date: CO-20261219-1a2b3c4d. */
export const receiptNumber = (orderId: string, at: Date): string =>
  `CO-${at.toISOString().slice(0, 10).replace(/-/g, '')}-${orderId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
