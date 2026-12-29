import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ProviderCheckoutState } from '@coldoutbox/core';

/**
 * One-time payment adapter (S08: PAY). ColdOutbox depends only on this
 * interface; Razorpay (hosted Payment Links) is the first implementation,
 * and the local payment simulator speaks the same API so the same code runs
 * in development and tests. Built from Razorpay's public API documentation
 * and tested against the simulator only: no live merchant account was used.
 *
 * Nothing here stores or sees card details: the person pays on the
 * provider's hosted page. Units are never added from what this adapter is
 * told by a browser; a verified notice only prompts ColdOutbox to read the
 * checkout's state from the provider, server to server.
 */

export interface CheckoutRequest {
  orderId: string;
  receipt: string;
  amountMinor: number;
  currency: string;
  description: string;
  callbackUrl: string;
  expiresAt: Date;
}

export type CheckoutCreateResult =
  | { kind: 'created'; checkoutId: string; url: string }
  | { kind: 'refused'; code: 'auth_failed' | 'invalid_request' | 'provider_error' }
  | { kind: 'unknown' };

export interface PaymentNotice {
  eventId: string;
  type: string;
  /** Our order ID as recorded with the provider, when the notice carries it. */
  orderRef: string | null;
  checkoutId: string | null;
  paymentId: string | null;
  disputeId: string | null;
}

export interface PaymentProvider {
  readonly name: 'simulated' | 'razorpay';
  readonly environment: 'test' | 'live';
  readonly merchantId: string;
  createCheckout(request: CheckoutRequest, signal?: AbortSignal): Promise<CheckoutCreateResult>;
  /** The provider's own account of a checkout, or unknown when it could not be read. */
  fetchCheckout(
    checkoutId: string,
    knownDisputeIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ kind: 'ok'; state: ProviderCheckoutState } | { kind: 'unknown' }>;
  cancelCheckout(checkoutId: string, signal?: AbortSignal): Promise<boolean>;
  /** Our order ID recorded on a payment, for a notice that does not carry it. */
  paymentReference(paymentId: string, signal?: AbortSignal): Promise<string | null>;
  /** Check the signature over the original body and the merchant. Null when it does not verify. */
  verifyNotice(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): PaymentNotice | null;
}

export interface RazorpayOptions {
  name: 'simulated' | 'razorpay';
  apiBase: string;
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  accountId: string;
  environment: 'test' | 'live';
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const ID = /^[A-Za-z0-9_-]{1,120}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const header = (h: Record<string, string | string[] | undefined>, name: string): string | null => {
  const v = h[name] ?? h[name.toLowerCase()];
  return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? null) : null;
};
const ref = (notes: unknown): string | null => {
  const v = str(obj(notes).coldoutbox_order);
  return v && UUID.test(v) ? v.toLowerCase() : null;
};

/** HMAC-SHA-256 of the exact body, hex, as Razorpay signs webhooks. */
export const signNotice = (rawBody: Buffer | string, secret: string): string =>
  createHmac('sha256', secret).update(rawBody).digest('hex');

export function razorpayPayments(options: RazorpayOptions): PaymentProvider {
  const doFetch = options.fetch ?? fetch;
  const base = options.apiBase.replace(/\/+$/, '');
  const auth = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString('base64')}`;
  const timeout = options.timeoutMs ?? 10_000;

  const call = async (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; json: Record<string, unknown> } | null> => {
    try {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: auth,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      const text = await response.text();
      let json: unknown = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = {};
      }
      return { status: response.status, json: obj(json) };
    } catch {
      return null;
    }
  };

  const paymentStatus = (v: unknown): ProviderCheckoutState['payments'][number]['status'] =>
    v === 'captured' ? 'captured' : v === 'failed' ? 'failed' : v === 'refunded' ? 'refunded' : 'authorized';

  return {
    name: options.name,
    environment: options.environment,
    merchantId: options.accountId,

    async createCheckout(r, signal) {
      const res = await call(
        'POST',
        '/v1/payment_links',
        {
          amount: r.amountMinor,
          currency: r.currency,
          accept_partial: false,
          reference_id: r.orderId,
          description: r.description.slice(0, 200),
          notes: { coldoutbox_order: r.orderId, receipt: r.receipt },
          callback_url: r.callbackUrl,
          callback_method: 'get',
          expire_by: Math.floor(r.expiresAt.getTime() / 1000),
          reminder_enable: false,
          notify: { sms: false, email: false },
        },
        signal,
      );
      if (!res || res.status >= 500) return { kind: 'unknown' };
      if (res.status === 401 || res.status === 403) return { kind: 'refused', code: 'auth_failed' };
      if (res.status >= 400) return { kind: 'refused', code: 'invalid_request' };
      const id = str(res.json.id);
      const url = str(res.json.short_url);
      if (!id || !ID.test(id) || !url || !/^https?:\/\//.test(url)) return { kind: 'unknown' };
      return { kind: 'created', checkoutId: id, url };
    },

    async fetchCheckout(checkoutId, knownDisputeIds, signal) {
      if (!ID.test(checkoutId)) return { kind: 'unknown' };
      const link = await call('GET', `/v1/payment_links/${checkoutId}`, undefined, signal);
      if (!link || link.status !== 200) return { kind: 'unknown' };
      const l = link.json;
      const amount = int(l.amount);
      const currency = str(l.currency);
      if (amount === null || !currency) return { kind: 'unknown' };
      const linkStatus = l.status;
      const state: ProviderCheckoutState = {
        reference: str(l.reference_id),
        merchantId: options.accountId,
        environment: options.environment,
        amountMinor: amount,
        currency,
        status:
          linkStatus === 'paid'
            ? 'paid'
            : linkStatus === 'cancelled'
              ? 'cancelled'
              : linkStatus === 'expired'
                ? 'expired'
                : 'open',
        payments: [],
        refunds: [],
        disputes: [],
      };
      const listed = Array.isArray(l.payments) ? (l.payments as unknown[]) : [];
      for (const entry of listed.slice(0, 20)) {
        const pid = str(obj(entry).payment_id) ?? str(obj(entry).id);
        if (!pid || !ID.test(pid)) continue;
        const p = await call('GET', `/v1/payments/${pid}`, undefined, signal);
        if (!p || p.status !== 200) return { kind: 'unknown' };
        const pAmount = int(p.json.amount);
        const pCurrency = str(p.json.currency);
        if (pAmount === null || !pCurrency) return { kind: 'unknown' };
        const status = paymentStatus(p.json.status);
        state.payments.push({ id: pid, status, amountMinor: pAmount, currency: pCurrency });
        if (status === 'captured' || status === 'refunded') {
          const refunds = await call('GET', `/v1/payments/${pid}/refunds`, undefined, signal);
          if (!refunds || refunds.status !== 200) return { kind: 'unknown' };
          const items = Array.isArray(refunds.json.items) ? (refunds.json.items as unknown[]) : [];
          for (const item of items.slice(0, 50)) {
            const o = obj(item);
            const rid = str(o.id);
            const rAmount = int(o.amount);
            if (!rid || !ID.test(rid) || rAmount === null) continue;
            state.refunds.push({
              id: rid,
              paymentId: pid,
              amountMinor: rAmount,
              status: o.status === 'processed' ? 'processed' : o.status === 'failed' ? 'failed' : 'pending',
            });
          }
        }
      }
      for (const did of knownDisputeIds.slice(0, 10)) {
        if (!ID.test(did)) continue;
        const d = await call('GET', `/v1/disputes/${did}`, undefined, signal);
        if (!d || d.status !== 200) return { kind: 'unknown' };
        const pid = str(d.json.payment_id);
        const dAmount = int(d.json.amount);
        if (!pid || dAmount === null) continue;
        const s = d.json.status;
        state.disputes.push({
          id: did,
          paymentId: pid,
          amountMinor: dAmount,
          status: s === 'won' ? 'won' : s === 'lost' ? 'lost' : s === 'closed' ? 'closed' : 'open',
        });
      }
      return { kind: 'ok', state };
    },

    async cancelCheckout(checkoutId, signal) {
      if (!ID.test(checkoutId)) return false;
      const res = await call('POST', `/v1/payment_links/${checkoutId}/cancel`, {}, signal);
      return res !== null && res.status === 200;
    },

    async paymentReference(paymentId, signal) {
      if (!ID.test(paymentId)) return null;
      const res = await call('GET', `/v1/payments/${paymentId}`, undefined, signal);
      return res && res.status === 200 ? ref(res.json.notes) : null;
    },

    verifyNotice(rawBody, headers) {
      const signature = header(headers, 'x-razorpay-signature');
      const eventId = header(headers, 'x-razorpay-event-id');
      if (!signature || !/^[0-9a-f]{64}$/i.test(signature) || !eventId || !ID.test(eventId)) return null;
      const expected = Buffer.from(signNotice(rawBody, options.webhookSecret), 'hex');
      const given = Buffer.from(signature, 'hex');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      let body: Record<string, unknown>;
      try {
        body = obj(JSON.parse(rawBody.toString('utf8')));
      } catch {
        return null;
      }
      if (str(body.account_id) !== options.accountId) return null;
      const type = str(body.event);
      if (!type) return null;
      const payload = obj(body.payload);
      const entity = (name: string) => obj(obj(payload[name]).entity);
      const link = entity('payment_link');
      const payment = entity('payment');
      const refund = entity('refund');
      const dispute = entity('dispute');
      const checkoutId = str(link.id);
      const paymentId = str(payment.id) ?? str(refund.payment_id) ?? str(dispute.payment_id);
      const disputeId = str(dispute.id);
      return {
        eventId,
        type,
        orderRef: ref(link.notes) ?? ref(payment.notes) ?? ref(refund.notes) ?? null,
        checkoutId: checkoutId && ID.test(checkoutId) ? checkoutId : null,
        paymentId: paymentId && ID.test(paymentId) ? paymentId : null,
        disputeId: disputeId && ID.test(disputeId) ? disputeId : null,
      };
    },
  };
}
