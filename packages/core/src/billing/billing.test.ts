import { describe, expect, it } from 'vitest';
import {
  EMPTY_BALANCE,
  applyEntry,
  decideCheckout,
  normalizeNetworkAddress,
  parseCreditPacks,
  receiptNumber,
  trialCapacity,
  unitsForAmount,
  usdToMicros,
  type ProviderCheckoutState,
} from './index.ts';

describe('credit balances', () => {
  it('reserves, uses and returns units and never goes below zero', () => {
    const granted = applyEntry(EMPTY_BALANCE, 'grant', 10);
    expect(granted).toEqual({ available: 10, reserved: 0, frozen: 0, consumed: 0 });
    const reserved = applyEntry(granted ?? EMPTY_BALANCE, 'reserve', 1);
    expect(reserved).toEqual({ available: 9, reserved: 1, frozen: 0, consumed: 0 });
    expect(applyEntry(reserved ?? EMPTY_BALANCE, 'consume', 1)).toEqual({
      available: 9,
      reserved: 0,
      frozen: 0,
      consumed: 1,
    });
    expect(applyEntry(reserved ?? EMPTY_BALANCE, 'release', 1)).toEqual({
      available: 10,
      reserved: 0,
      frozen: 0,
      consumed: 0,
    });
    expect(applyEntry(EMPTY_BALANCE, 'reserve', 1)).toBeNull();
    expect(applyEntry(EMPTY_BALANCE, 'refund', 1)).toBeNull();
    expect(applyEntry(granted ?? EMPTY_BALANCE, 'grant', 0)).toBeNull();
    const frozen = applyEntry(granted ?? EMPTY_BALANCE, 'freeze', 4);
    expect(frozen).toMatchObject({ available: 6, frozen: 4 });
    expect(applyEntry(frozen ?? EMPTY_BALANCE, 'dispute_loss', 4)).toMatchObject({ available: 6, frozen: 0 });
  });
});

describe('trial networks and funding', () => {
  it('normalizes client addresses to one network form', () => {
    expect(normalizeNetworkAddress('198.051.100.007')).toBe('198.51.100.7');
    expect(normalizeNetworkAddress('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(normalizeNetworkAddress('2001:db8:aa:bb::1')).toBe('2001:db8:aa:bb::/64');
    expect(normalizeNetworkAddress('2001:0db8:00aa:00bb:ffff:1:2:3')).toBe('2001:db8:aa:bb::/64');
    expect(normalizeNetworkAddress('not an address')).toBeNull();
    expect(normalizeNetworkAddress('300.1.1.1')).toBeNull();
    expect(normalizeNetworkAddress(undefined)).toBeNull();
  });

  it('backs only the trials the uncommitted allowance can pay for', () => {
    expect(usdToMicros('0.02')).toBe(20_000);
    expect(usdToMicros('25')).toBe(25_000_000);
    expect(usdToMicros('-1')).toBeNull();
    expect(trialCapacity(400_000, 0, 20_000)).toBe(2);
    expect(trialCapacity(400_000, 200_001, 20_000)).toBe(0);
    expect(trialCapacity(400_000, 0, 0)).toBe(0);
  });
});

describe('packs and checkout decisions (PAY)', () => {
  it('accepts only well-formed packs and builds no price in', () => {
    expect(parseCreditPacks(undefined)).toEqual({ packs: [], problems: [] });
    expect(parseCreditPacks('[{"id":"a","units":5,"amountMinor":10000,"currency":"INR"}]').packs[0]).toMatchObject({
      id: 'a',
      units: 5,
      label: '5 drafts',
    });
    expect(parseCreditPacks('[{"id":"a","units":5,"amountMinor":1.5,"currency":"INR"}]').problems.length).toBe(1);
    expect(parseCreditPacks('{}').problems.length).toBe(1);
  });

  const order = {
    orderId: 'o-1',
    amountMinor: 10_000,
    currency: 'INR',
    environment: 'test' as const,
    merchantId: 'acc_1',
  };
  const state = (over: Partial<ProviderCheckoutState> = {}): ProviderCheckoutState => ({
    reference: 'o-1',
    merchantId: 'acc_1',
    environment: 'test',
    amountMinor: 10_000,
    currency: 'INR',
    status: 'paid',
    payments: [{ id: 'pay_1', status: 'captured', amountMinor: 10_000, currency: 'INR' }],
    refunds: [],
    disputes: [],
    ...over,
  });

  it('fulfils only a captured payment that matches the order exactly', () => {
    expect(decideCheckout(order, state())).toMatchObject({ kind: 'state', status: 'paid', payment: { id: 'pay_1' } });
    expect(decideCheckout(order, state({ amountMinor: 1 }))).toEqual({ kind: 'mismatch', reason: 'amount' });
    expect(decideCheckout(order, state({ currency: 'USD' }))).toEqual({ kind: 'mismatch', reason: 'amount' });
    expect(decideCheckout(order, state({ environment: 'live' }))).toEqual({ kind: 'mismatch', reason: 'environment' });
    expect(decideCheckout(order, state({ merchantId: 'acc_2' }))).toEqual({ kind: 'mismatch', reason: 'merchant' });
    expect(decideCheckout(order, state({ reference: 'o-2' }))).toEqual({ kind: 'mismatch', reason: 'reference' });
    expect(
      decideCheckout(order, state({ payments: [{ id: 'p', status: 'captured', amountMinor: 5, currency: 'INR' }] })),
    ).toEqual({ kind: 'mismatch', reason: 'payment_amount' });
  });

  it('treats failed, open and expired checkouts as unpaid', () => {
    const failed = state({
      status: 'open',
      payments: [{ id: 'p', status: 'failed', amountMinor: 10_000, currency: 'INR' }],
    });
    expect(decideCheckout(order, failed)).toMatchObject({ status: 'pending', lastAttemptFailed: true, payment: null });
    expect(decideCheckout(order, { ...failed, status: 'expired' })).toMatchObject({ status: 'failed' });
    expect(decideCheckout(order, state({ status: 'expired', payments: [] }))).toMatchObject({ status: 'expired' });
    expect(decideCheckout(order, state({ status: 'cancelled', payments: [] }))).toMatchObject({ status: 'cancelled' });
  });

  it('rounds refunded units down and numbers receipts from the order', () => {
    expect(unitsForAmount(5, 10_000, 5_000)).toBe(2);
    expect(unitsForAmount(5, 10_000, 10_000)).toBe(5);
    expect(unitsForAmount(5, 10_000, 20_000)).toBe(5);
    expect(receiptNumber('1a2b3c4d-0000-4000-8000-000000000000', new Date('2026-12-19T10:00:00Z'))).toBe(
      'CO-20261219-1A2B3C4D',
    );
  });
});
