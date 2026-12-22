import { describe, expect, it } from 'vitest';
import { razorpayPayments, signNotice } from './payments.ts';

const adapter = razorpayPayments({
  name: 'simulated',
  apiBase: 'http://127.0.0.1:1',
  keyId: 'rzp_test_x',
  keySecret: 'secret',
  webhookSecret: 'webhook-secret',
  accountId: 'acc_ours',
  environment: 'test',
  fetch: () => Promise.reject(new Error('no network in unit tests')),
});
const ORDER = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';
const body = JSON.stringify({
  account_id: 'acc_ours',
  event: 'payment.captured',
  payload: { payment: { entity: { id: 'pay_1', notes: { coldoutbox_order: ORDER } } } },
});
const headers = (raw: string, secret = 'webhook-secret') => ({
  'x-razorpay-signature': signNotice(raw, secret),
  'x-razorpay-event-id': 'evt_1',
});

describe('payment notices (PAY)', () => {
  it('accepts a notice signed over the original body for this merchant', () => {
    expect(adapter.verifyNotice(Buffer.from(body), headers(body))).toEqual({
      eventId: 'evt_1',
      type: 'payment.captured',
      orderRef: ORDER,
      checkoutId: null,
      paymentId: 'pay_1',
      disputeId: null,
    });
  });

  it('refuses a changed body, another secret, another merchant or a missing event ID', () => {
    const changed = body.replace('payment.captured', 'payment.captured ');
    expect(adapter.verifyNotice(Buffer.from(changed), headers(body))).toBeNull();
    expect(adapter.verifyNotice(Buffer.from(body), headers(body, 'other-secret'))).toBeNull();
    const other = body.replace('acc_ours', 'acc_other');
    expect(adapter.verifyNotice(Buffer.from(other), headers(other))).toBeNull();
    expect(
      adapter.verifyNotice(Buffer.from(body), { 'x-razorpay-signature': signNotice(body, 'webhook-secret') }),
    ).toBeNull();
  });

  it('treats an unreachable provider as unknown, never as paid', async () => {
    expect(await adapter.fetchCheckout('plink_1', [])).toEqual({ kind: 'unknown' });
    expect(
      await adapter.createCheckout({
        orderId: ORDER,
        receipt: 'CO-1',
        amountMinor: 100,
        currency: 'INR',
        description: 'x',
        callbackUrl: 'http://127.0.0.1/',
        expiresAt: new Date(),
      }),
    ).toEqual({ kind: 'unknown' });
  });
});
