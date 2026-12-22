import { z } from 'zod';
import { booleanFlag, type AppEnv } from './config.ts';

/**
 * One-time purchases of drafting units (S08: PAY). Off unless configured.
 *
 * PAYMENTS
 * - off (default): no checkout. Manual work, personal keys and any units
 *   already bought keep working.
 * - simulated: the local payment simulator (`pnpm payments:simulator`), which
 *   speaks the same API and signed notices as the Razorpay adapter. Only a
 *   loopback simulator URL is accepted, and it is refused in production. No
 *   money moves.
 * - razorpay: real checkout. Needs PAYMENTS_APPROVED=true after merchant
 *   eligibility, provider permissions, pricing, tax, privacy, refunds and
 *   fulfilment are approved, plus the merchant's keys, webhook secret and
 *   account ID. Not verified against a live account.
 *
 * CREDIT_PACKS: the packs offered, as a JSON array of
 * {"id","units","amountMinor","currency","label"}. Nothing is built in; the
 * values in .env.example are simulator placeholders, not prices.
 */

export const PAYMENT_MODES = ['off', 'simulated', 'razorpay'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];

export const paymentsEnvShape = {
  PAYMENTS: z.enum(PAYMENT_MODES).default('off'),
  PAYMENTS_APPROVED: booleanFlag(false),
  CREDIT_PACKS: z.string().trim().optional(),
  PAYMENT_SIMULATOR_URL: z.string().trim().optional(),
  RAZORPAY_KEY_ID: z.string().trim().optional(),
  RAZORPAY_KEY_SECRET: z.string().trim().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().trim().optional(),
  RAZORPAY_ACCOUNT_ID: z.string().trim().optional(),
  /** A public page with the purchase terms and refund process, shown before checkout. */
  BILLING_TERMS_URL: z.string().trim().optional(),
  /** Where a person asks about a pending payment or held request (an address or a URL). Shown as text. */
  BILLING_SUPPORT_CONTACT: z.string().trim().max(200).optional(),
};

interface PaymentsEnv {
  PAYMENTS: PaymentMode;
  PAYMENTS_APPROVED: boolean;
  CREDIT_PACKS?: string | undefined;
  PAYMENT_SIMULATOR_URL?: string | undefined;
  RAZORPAY_KEY_ID?: string | undefined;
  RAZORPAY_KEY_SECRET?: string | undefined;
  RAZORPAY_WEBHOOK_SECRET?: string | undefined;
  RAZORPAY_ACCOUNT_ID?: string | undefined;
  BILLING_TERMS_URL?: string | undefined;
  BILLING_SUPPORT_CONTACT?: string | undefined;
}

export const DEFAULT_PAYMENT_SIMULATOR_URL = 'http://127.0.0.1:4397';

/** Fixed, non-secret values the simulator and the API share. They are refused with real checkout. */
export const SIMULATED_PAYMENT_CREDENTIALS = {
  keyId: 'rzp_test_simulated0001',
  keySecret: 'simulated-key-secret',
  webhookSecret: 'simulated-webhook-secret',
  accountId: 'acc_simulated0001',
} as const;

function loopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && u.pathname === '/';
  } catch {
    return false;
  }
}

export function paymentsConfigProblems(c: PaymentsEnv, appEnv: AppEnv, packProblems: string[]): string[] {
  const problems: string[] = [];
  if (c.PAYMENTS !== 'off') {
    if (!c.CREDIT_PACKS) problems.push('CREDIT_PACKS: checkout needs at least one configured pack');
    problems.push(...packProblems);
  }
  if (c.PAYMENTS === 'simulated') {
    if (appEnv === 'production') problems.push('PAYMENTS: the payment simulator is refused in production');
    if (c.PAYMENT_SIMULATOR_URL !== undefined && !loopbackUrl(c.PAYMENT_SIMULATOR_URL))
      problems.push('PAYMENT_SIMULATOR_URL: must be a loopback http origin such as http://127.0.0.1:4397');
  }
  if (c.PAYMENTS === 'razorpay') {
    if (!c.PAYMENTS_APPROVED)
      problems.push(
        'PAYMENTS_APPROVED: real checkout needs an explicit approval of eligibility, pricing, privacy and fulfilment',
      );
    if (!c.RAZORPAY_KEY_ID || !/^rzp_(test|live)_[A-Za-z0-9]{6,40}$/.test(c.RAZORPAY_KEY_ID))
      problems.push('RAZORPAY_KEY_ID: must be a Razorpay key ID (rzp_test_… or rzp_live_…)');
    if (!c.RAZORPAY_KEY_SECRET || c.RAZORPAY_KEY_SECRET.length < 12)
      problems.push('RAZORPAY_KEY_SECRET: required for real checkout');
    if (!c.RAZORPAY_WEBHOOK_SECRET || c.RAZORPAY_WEBHOOK_SECRET.length < 12)
      problems.push('RAZORPAY_WEBHOOK_SECRET: required to verify payment notices');
    if (!c.RAZORPAY_ACCOUNT_ID || !/^acc_[A-Za-z0-9]{6,40}$/.test(c.RAZORPAY_ACCOUNT_ID))
      problems.push('RAZORPAY_ACCOUNT_ID: required to check each notice is for this merchant (acc_…)');
    if (c.RAZORPAY_KEY_ID?.startsWith('rzp_test_') && appEnv === 'production')
      problems.push('RAZORPAY_KEY_ID: test keys are refused in production');
  }
  if (c.BILLING_TERMS_URL !== undefined && !/^https:\/\/[^\s]+$/.test(c.BILLING_TERMS_URL))
    problems.push('BILLING_TERMS_URL: must be an https URL');
  return problems;
}

export interface PaymentSettings {
  mode: PaymentMode;
  apiBase: string;
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  accountId: string;
  environment: 'test' | 'live';
  termsUrl: string | null;
  supportContact: string | null;
}

/** Settings from validated configuration, or null when checkout is off. Never logged. */
export function paymentSettings(c: PaymentsEnv): PaymentSettings | null {
  const common = { termsUrl: c.BILLING_TERMS_URL ?? null, supportContact: c.BILLING_SUPPORT_CONTACT ?? null };
  if (c.PAYMENTS === 'simulated')
    return {
      mode: 'simulated',
      apiBase: (c.PAYMENT_SIMULATOR_URL ?? DEFAULT_PAYMENT_SIMULATOR_URL).replace(/\/+$/, ''),
      ...SIMULATED_PAYMENT_CREDENTIALS,
      environment: 'test',
      ...common,
    };
  if (c.PAYMENTS === 'razorpay' && c.PAYMENTS_APPROVED && c.RAZORPAY_KEY_ID)
    return {
      mode: 'razorpay',
      apiBase: 'https://api.razorpay.com',
      keyId: c.RAZORPAY_KEY_ID,
      keySecret: c.RAZORPAY_KEY_SECRET ?? '',
      webhookSecret: c.RAZORPAY_WEBHOOK_SECRET ?? '',
      accountId: c.RAZORPAY_ACCOUNT_ID ?? '',
      environment: c.RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'live' : 'test',
      ...common,
    };
  return null;
}
