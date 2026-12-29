/**
 * `pnpm payments:simulator`: run the local payment provider double for
 * manual testing in development. No money moves and no real payment account
 * is involved.
 *
 * It listens on 127.0.0.1:4397 (PAYMENT_SIMULATOR_PORT to change it) and
 * speaks the part of Razorpay's API that ColdOutbox uses. Notices are signed
 * and sent to the local API (PAYMENT_SIMULATOR_WEBHOOK_URL, default
 * http://127.0.0.1:<API_PORT>/api/v1/payments/webhooks/razorpay). Point the
 * API at it with PAYMENTS=simulated (see docs/credits-and-payments.md). The
 * admin page at http://127.0.0.1:4397/admin refunds payments, opens, wins or
 * loses disputes and repeats or reorders notices. State is kept in memory
 * only. Stop it with Ctrl+C.
 */
import { PaymentSimulator } from '../tests/support/payment-simulator.ts';

const port = Number(process.env.PAYMENT_SIMULATOR_PORT ?? '4397');
const apiPort = process.env.API_PORT ?? '4310';
const webhookUrl =
  process.env.PAYMENT_SIMULATOR_WEBHOOK_URL ?? `http://127.0.0.1:${apiPort}/api/v1/payments/webhooks/razorpay`;
const sim = new PaymentSimulator({ webhookUrl });
const origin = await sim.start(port);
console.log(`Payment simulator on ${origin} (admin: ${origin}/admin). Notices go to ${webhookUrl}. No money moves.`);

const stop = () => {
  void sim.stop().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
