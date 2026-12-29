import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SIMULATED_PAYMENT_CREDENTIALS } from '@coldoutbox/runtime';

/**
 * A local payment provider double that speaks the part of Razorpay's API the
 * adapter uses (hosted Payment Links, payments, refunds, disputes) and sends
 * signed webhook notices. No money moves and nothing leaves the machine.
 *
 * - The hosted checkout page (/pay/<link>) lets a person pay, fail or cancel.
 * - The admin page (/admin) refunds, opens, wins or loses disputes, repeats a
 *   notice and delivers held notices in reverse order, for manual testing.
 * - Tests drive the same actions through the class methods.
 */

type LinkStatus = 'created' | 'paid' | 'cancelled' | 'expired';
interface Link {
  id: string;
  amount: number;
  currency: string;
  referenceId: string;
  description: string;
  notes: Record<string, string>;
  callbackUrl: string;
  status: LinkStatus;
  payments: string[];
  expireBy: number;
}
interface Payment {
  id: string;
  linkId: string;
  amount: number;
  currency: string;
  status: 'captured' | 'failed' | 'refunded';
  notes: Record<string, string>;
  refunded: number;
}
interface Refund {
  id: string;
  paymentId: string;
  amount: number;
  status: 'processed';
  notes: Record<string, string>;
}
interface Dispute {
  id: string;
  paymentId: string;
  amount: number;
  currency: string;
  status: 'open' | 'won' | 'lost';
}
export interface SentNotice {
  eventId: string;
  body: string;
  status: number | null;
}

const id = (prefix: string) => `${prefix}_${randomBytes(7).toString('hex')}`;
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);

export interface PaymentSimulatorOptions {
  /** Where notices go, e.g. http://127.0.0.1:4310/api/v1/payments/webhooks/razorpay. */
  webhookUrl: string;
  /** Hold notices until released (to deliver them late or out of order). */
  holdNotices?: boolean;
  /** Tests: deliver a notice in-process instead of over HTTP. Returns the HTTP status. */
  deliver?: (body: string, headers: Record<string, string>) => Promise<number>;
}

export class PaymentSimulator {
  readonly links = new Map<string, Link>();
  readonly payments = new Map<string, Payment>();
  readonly refunds = new Map<string, Refund>();
  readonly disputes = new Map<string, Dispute>();
  readonly sent: SentNotice[] = [];
  readonly held: { eventId: string; body: string }[] = [];
  /** Answer every API call with 503, as an unreachable provider. */
  unavailable = false;
  private server: Server | null = null;
  origin = '';

  private readonly options: PaymentSimulatorOptions;

  constructor(options: PaymentSimulatorOptions) {
    this.options = options;
  }

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        res.writeHead(500).end();
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(port, '127.0.0.1', resolve));
    const address = this.server.address() as AddressInfo;
    this.origin = `http://127.0.0.1:${String(address.port)}`;
    return this.origin;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.server) resolve();
      else
        this.server.close(() => {
          resolve();
        });
    });
  }

  set holdNotices(on: boolean) {
    this.options.holdNotices = on;
  }

  // ---------------------------------------------------------------------------
  // Actions (the checkout page, the admin page and tests use these)
  // ---------------------------------------------------------------------------

  async pay(linkId: string, outcome: 'paid' | 'failed'): Promise<Payment | null> {
    const link = this.links.get(linkId);
    if (!link || link.status !== 'created') return null;
    const payment: Payment = {
      id: id('pay'),
      linkId,
      amount: link.amount,
      currency: link.currency,
      status: outcome === 'paid' ? 'captured' : 'failed',
      notes: { ...link.notes },
      refunded: 0,
    };
    this.payments.set(payment.id, payment);
    link.payments.push(payment.id);
    if (outcome === 'failed') {
      await this.notify('payment.failed', { payment: this.paymentEntity(payment) });
      return payment;
    }
    link.status = 'paid';
    await this.notify('payment.captured', { payment: this.paymentEntity(payment) });
    await this.notify('payment_link.paid', {
      payment_link: { entity: this.linkEntity(link) },
      payment: this.paymentEntity(payment),
    });
    return payment;
  }

  async expire(linkId: string): Promise<void> {
    const link = this.links.get(linkId);
    if (!link || link.status !== 'created') return;
    link.status = 'expired';
    await this.notify('payment_link.expired', { payment_link: { entity: this.linkEntity(link) } });
  }

  async refund(paymentId: string, amount?: number): Promise<Refund | null> {
    const p = this.payments.get(paymentId);
    if (!p || (p.status !== 'captured' && p.status !== 'refunded')) return null;
    const value = Math.min(amount ?? p.amount - p.refunded, p.amount - p.refunded);
    if (value <= 0) return null;
    const refund: Refund = { id: id('rfnd'), paymentId, amount: value, status: 'processed', notes: {} };
    this.refunds.set(refund.id, refund);
    p.refunded += value;
    if (p.refunded >= p.amount) p.status = 'refunded';
    await this.notify('refund.processed', {
      refund: { entity: { id: refund.id, payment_id: paymentId, amount: value, status: 'processed', notes: {} } },
      payment: this.paymentEntity(p),
    });
    return refund;
  }

  async dispute(paymentId: string, action: 'open' | 'won' | 'lost', disputeId?: string): Promise<Dispute | null> {
    const p = this.payments.get(paymentId);
    if (!p) return null;
    let d = disputeId
      ? this.disputes.get(disputeId)
      : [...this.disputes.values()].find((x) => x.paymentId === paymentId);
    if (action === 'open' || !d) {
      d = { id: id('disp'), paymentId, amount: p.amount, currency: p.currency, status: 'open' };
      this.disputes.set(d.id, d);
    } else d.status = action;
    const event =
      action === 'open' ? 'payment.dispute.created' : action === 'won' ? 'payment.dispute.won' : 'payment.dispute.lost';
    await this.notify(event, {
      dispute: {
        entity: { id: d.id, payment_id: paymentId, amount: d.amount, currency: d.currency, status: d.status },
      },
      payment: this.paymentEntity(p),
    });
    return d;
  }

  /** Send a notice that was already sent again, byte for byte (a provider retry). */
  async repeat(eventId: string): Promise<number | null> {
    const n = this.sent.find((s) => s.eventId === eventId);
    return n ? this.deliver(n.eventId, n.body) : null;
  }

  /** Deliver held notices, last first (out of order). */
  async releaseHeld(order: 'reverse' | 'forward' = 'reverse'): Promise<void> {
    const list = this.held.splice(0, this.held.length);
    if (order === 'reverse') list.reverse();
    for (const n of list) await this.deliver(n.eventId, n.body);
  }

  sign(body: string): string {
    return createHmac('sha256', SIMULATED_PAYMENT_CREDENTIALS.webhookSecret).update(body).digest('hex');
  }

  private async notify(event: string, payload: Record<string, unknown>): Promise<void> {
    const eventId = id('evt');
    const body = JSON.stringify({
      entity: 'event',
      account_id: SIMULATED_PAYMENT_CREDENTIALS.accountId,
      event,
      contains: Object.keys(payload),
      payload,
      created_at: Math.floor(Date.now() / 1000),
    });
    if (this.options.holdNotices) {
      this.held.push({ eventId, body });
      this.sent.push({ eventId, body, status: null });
      return;
    }
    await this.deliver(eventId, body);
  }

  private async deliver(eventId: string, body: string): Promise<number | null> {
    let status: number | null;
    const headers = {
      'content-type': 'application/json',
      'x-razorpay-signature': this.sign(body),
      'x-razorpay-event-id': eventId,
    };
    try {
      if (this.options.deliver) status = await this.options.deliver(body, headers);
      else status = (await fetch(this.options.webhookUrl, { method: 'POST', headers, body })).status;
    } catch {
      status = null;
    }
    const existing = this.sent.find((s) => s.eventId === eventId);
    if (existing) existing.status = status;
    else this.sent.push({ eventId, body, status });
    return status;
  }

  private paymentEntity(p: Payment) {
    return {
      entity: {
        id: p.id,
        entity: 'payment',
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        amount_refunded: p.refunded,
        notes: p.notes,
      },
    };
  }

  private linkEntity(l: Link) {
    return {
      id: l.id,
      amount: l.amount,
      currency: l.currency,
      status: l.status,
      reference_id: l.referenceId,
      notes: l.notes,
      amount_paid: l.status === 'paid' ? l.amount : 0,
      payments: l.payments.map((pid) => {
        const p = this.payments.get(pid);
        return { payment_id: pid, amount: p?.amount ?? 0, status: p?.status ?? 'failed' };
      }),
      short_url: `${this.origin}/pay/${l.id}`,
    };
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    const html = (body: string) => {
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Payment simulator</title><style>body{font:16px system-ui;margin:2rem auto;max-width:40rem;padding:0 1rem}button{font:inherit;padding:.5rem 1rem;margin:.25rem}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.25rem .5rem;text-align:left}</style></head><body>${body}</body></html>`,
        );
    };
    const form = async (): Promise<URLSearchParams> => new URLSearchParams(await readBody(req));

    if (url.pathname.startsWith('/v1/')) {
      const auth = `Basic ${Buffer.from(`${SIMULATED_PAYMENT_CREDENTIALS.keyId}:${SIMULATED_PAYMENT_CREDENTIALS.keySecret}`).toString('base64')}`;
      if (req.headers.authorization !== auth) {
        send(401, { error: { code: 'BAD_REQUEST_ERROR' } });
        return;
      }
      if (this.unavailable) {
        send(503, { error: { code: 'SERVER_ERROR' } });
        return;
      }
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'POST' && url.pathname === '/v1/payment_links') {
        const b = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
        if (typeof b.amount !== 'number' || typeof b.currency !== 'string' || typeof b.reference_id !== 'string') {
          send(400, { error: { code: 'BAD_REQUEST_ERROR' } });
          return;
        }
        const link: Link = {
          id: id('plink'),
          amount: b.amount,
          currency: b.currency,
          referenceId: b.reference_id,
          description: typeof b.description === 'string' ? b.description : '',
          notes: (b.notes ?? {}) as Record<string, string>,
          callbackUrl: typeof b.callback_url === 'string' ? b.callback_url : '',
          status: 'created',
          payments: [],
          expireBy: typeof b.expire_by === 'number' ? b.expire_by : 0,
        };
        this.links.set(link.id, link);
        send(200, this.linkEntity(link));
        return;
      }
      if (parts[1] === 'payment_links' && parts[2]) {
        const link = this.links.get(parts[2]);
        if (!link) {
          send(404, { error: { code: 'BAD_REQUEST_ERROR' } });
          return;
        }
        if (req.method === 'POST' && parts[3] === 'cancel') {
          if (link.status === 'created') link.status = 'cancelled';
          send(200, this.linkEntity(link));
          return;
        }
        send(200, this.linkEntity(link));
        return;
      }
      if (parts[1] === 'payments' && parts[2]) {
        const p = this.payments.get(parts[2]);
        if (!p) {
          send(404, { error: { code: 'BAD_REQUEST_ERROR' } });
          return;
        }
        if (parts[3] === 'refunds') {
          send(200, {
            entity: 'collection',
            items: [...this.refunds.values()]
              .filter((r) => r.paymentId === p.id)
              .map((r) => ({ id: r.id, payment_id: r.paymentId, amount: r.amount, status: r.status })),
          });
          return;
        }
        send(200, this.paymentEntity(p).entity);
        return;
      }
      if (parts[1] === 'disputes' && parts[2]) {
        const d = this.disputes.get(parts[2]);
        if (!d) {
          send(404, { error: { code: 'BAD_REQUEST_ERROR' } });
          return;
        }
        send(200, {
          id: d.id,
          payment_id: d.paymentId,
          amount: d.amount,
          currency: d.currency,
          status: d.status,
        });
        return;
      }
      send(404, { error: { code: 'BAD_REQUEST_ERROR' } });
      return;
    }

    // The hosted checkout page.
    const pay = /^\/pay\/(plink_[0-9a-f]+)(\/(paid|failed|cancel))?$/.exec(url.pathname);
    if (pay?.[1]) {
      const link = this.links.get(pay[1]);
      if (!link) {
        html('<h1>Unknown checkout</h1>');
        return;
      }
      if (req.method === 'POST' && pay[3]) {
        await form();
        if (pay[3] === 'paid' || pay[3] === 'failed') await this.pay(link.id, pay[3]);
        const back = new URL(link.callbackUrl);
        back.searchParams.set('razorpay_payment_link_id', link.id);
        back.searchParams.set('razorpay_payment_link_status', pay[3] === 'paid' ? 'paid' : 'pending');
        res.writeHead(303, { location: back.toString() }).end();
        return;
      }
      html(
        `<h1>Payment simulator</h1><p><strong>No money moves.</strong> This page stands in for the provider’s hosted checkout.</p>
        <p>${esc(link.description)}</p><p>Amount: ${esc(link.currency)} ${(link.amount / 100).toFixed(2)} · Status: ${esc(link.status)}</p>
        ${
          link.status === 'created'
            ? `<form method="post" action="/pay/${link.id}/paid"><button>Pay (simulated)</button></form>
        <form method="post" action="/pay/${link.id}/failed"><button>Fail the payment</button></form>
        <form method="post" action="/pay/${link.id}/cancel"><button>Cancel and go back</button></form>`
            : `<p><a href="${esc(link.callbackUrl)}">Back to ColdOutbox</a></p>`
        }`,
      );
      return;
    }

    // The admin page for refunds, disputes and notices.
    if (url.pathname === '/admin' && req.method === 'GET') {
      const rows = [...this.payments.values()]
        .map(
          (p) =>
            `<tr><td>${esc(p.id)}</td><td>${esc(p.currency)} ${(p.amount / 100).toFixed(2)}</td><td>${esc(p.status)}</td><td>${(p.refunded / 100).toFixed(2)}</td><td>
            <form method="post" action="/admin/refund"><input type="hidden" name="payment" value="${esc(p.id)}"><input name="amount" size="6" placeholder="all" aria-label="Refund amount in minor units"><button>Refund</button></form>
            <form method="post" action="/admin/dispute"><input type="hidden" name="payment" value="${esc(p.id)}"><button name="action" value="open">Open dispute</button><button name="action" value="won">Won</button><button name="action" value="lost">Lost</button></form></td></tr>`,
        )
        .join('');
      const notices = this.sent
        .slice(-15)
        .reverse()
        .map((n) => {
          const event = (JSON.parse(n.body) as { event: string }).event;
          return `<tr><td>${esc(n.eventId)}</td><td>${esc(event)}</td><td>${n.status === null ? 'held' : String(n.status)}</td><td><form method="post" action="/admin/repeat"><input type="hidden" name="event" value="${esc(n.eventId)}"><button>Send again</button></form></td></tr>`;
        })
        .join('');
      html(
        `<h1>Payment simulator: admin</h1><p>No money moves. Notices go to ${esc(this.options.webhookUrl)}.</p>
        <form method="post" action="/admin/hold"><button name="on" value="${this.options.holdNotices ? 'off' : 'on'}">${this.options.holdNotices ? 'Stop holding notices' : 'Hold new notices'}</button></form>
        <form method="post" action="/admin/release"><button>Deliver ${String(this.held.length)} held notices, last first</button></form>
        <h2>Payments</h2><table><tr><th>Payment</th><th>Amount</th><th>Status</th><th>Refunded</th><th>Actions</th></tr>${rows}</table>
        <h2>Recent notices</h2><table><tr><th>Event</th><th>Type</th><th>Delivery</th><th></th></tr>${notices}</table>`,
      );
      return;
    }
    if (url.pathname.startsWith('/admin/') && req.method === 'POST') {
      const f = await form();
      const payment = f.get('payment') ?? '';
      if (url.pathname === '/admin/refund') {
        const amount = f.get('amount');
        await this.refund(payment, amount ? Number(amount) : undefined);
      } else if (url.pathname === '/admin/dispute') {
        const action = f.get('action');
        if (action === 'open' || action === 'won' || action === 'lost') await this.dispute(payment, action);
      } else if (url.pathname === '/admin/repeat') await this.repeat(f.get('event') ?? '');
      else if (url.pathname === '/admin/hold') this.options.holdNotices = f.get('on') === 'on';
      else if (url.pathname === '/admin/release') await this.releaseHeld('reverse');
      res.writeHead(303, { location: '/admin' }).end();
      return;
    }
    res.writeHead(404).end();
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 65_536) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}
