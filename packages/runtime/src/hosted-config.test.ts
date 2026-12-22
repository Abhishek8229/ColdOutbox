import { describe, expect, it } from 'vitest';
import { parseEnv } from './config.ts';
import { hostedConfigProblems, hostedEnvShape, hostedSettings } from './hosted-config.ts';
import { paymentSettings, paymentsConfigProblems, paymentsEnvShape } from './payments-config.ts';

const hosted = (env: Record<string, string>) =>
  parseEnv({ ...hostedEnvShape, WIRO_MODEL: hostedEnvShape.WIRO_OPERATOR_KEY }, env);
const payments = (env: Record<string, string>) => parseEnv(paymentsEnvShape, env);
const KEY = Buffer.alloc(32, 7).toString('base64');

describe('hosted AI and the operator budget (BUD)', () => {
  it('is off by default and offers no funded trial', () => {
    const c = hosted({});
    expect(hostedConfigProblems(c, 'development')).toEqual([]);
    const s = hostedSettings(c);
    expect(s.mode).toBe('off');
    expect(s.trial.enabled).toBe(false);
    expect(s.maxCostMicros).toBeNull();
    expect(s.totalLimitMicros).toBe(0);
  });

  it('needs a known maximum cost, a covering allowance within the limit and a network key for the trial', () => {
    const base = { HOSTED_AI: 'simulated', TRIAL_GRANTS: 'on', TRIAL_NETWORK_KEY: KEY };
    expect(hostedConfigProblems(hosted(base), 'development').join(' ')).toMatch(/HOSTED_AI_MAX_COST_USD/);
    const tooSmall = {
      ...base,
      HOSTED_AI_MAX_COST_USD: '0.05',
      TRIAL_ALLOWANCE_USD: '0.40',
      HOSTED_AI_TOTAL_LIMIT_USD: '1',
    };
    expect(hostedConfigProblems(hosted(tooSmall), 'development').join(' ')).toMatch(/at least one trial/);
    const overLimit = {
      ...base,
      HOSTED_AI_MAX_COST_USD: '0.02',
      TRIAL_ALLOWANCE_USD: '2',
      HOSTED_AI_TOTAL_LIMIT_USD: '1',
    };
    expect(hostedConfigProblems(hosted(overLimit), 'development').join(' ')).toMatch(/must not exceed/);
    const ok = { ...base, HOSTED_AI_MAX_COST_USD: '0.02', TRIAL_ALLOWANCE_USD: '0.40', HOSTED_AI_TOTAL_LIMIT_USD: '1' };
    expect(hostedConfigProblems(hosted(ok), 'development')).toEqual([]);
    expect(hostedSettings(hosted(ok)).trial).toMatchObject({ enabled: true, allowanceMicros: 400_000 });
    expect(hostedConfigProblems(hosted(ok), 'production').join(' ')).toMatch(/refused in production/);
  });

  it('keeps live hosted AI off without approval and protects the personal reserve', () => {
    const live = {
      HOSTED_AI: 'live',
      WIRO_OPERATOR_KEY: 'operatorkey123',
      WIRO_MODEL: 'owner/model',
      HOSTED_AI_MAX_COST_USD: '0.02',
      HOSTED_AI_TOTAL_LIMIT_USD: '5',
      HOSTED_AI_OPERATOR_BALANCE_USD: '25',
      HOSTED_AI_RESERVE_USD: '21',
    };
    const problems = hostedConfigProblems(hosted(live), 'development').join(' ');
    expect(problems).toMatch(/HOSTED_AI_APPROVED/);
    expect(problems).toMatch(/personal reserve must not exceed/);
    expect(hostedSettings(hosted(live)).mode).toBe('off');
    const fine = { ...live, HOSTED_AI_APPROVED: 'true', HOSTED_AI_RESERVE_USD: '20' };
    expect(hostedConfigProblems(hosted(fine), 'development')).toEqual([]);
  });
});

describe('one-time purchases (PAY)', () => {
  it('keeps real checkout off without explicit approval and the simulator out of production', () => {
    expect(paymentSettings(payments({}))).toBeNull();
    const real = payments({
      PAYMENTS: 'razorpay',
      CREDIT_PACKS: '[]',
      RAZORPAY_KEY_ID: 'rzp_test_abcdef123',
      RAZORPAY_KEY_SECRET: 'secret-secret-1',
      RAZORPAY_WEBHOOK_SECRET: 'webhook-secret-1',
      RAZORPAY_ACCOUNT_ID: 'acc_abcdef123',
    });
    expect(paymentsConfigProblems(real, 'development', []).join(' ')).toMatch(/PAYMENTS_APPROVED/);
    expect(paymentSettings(real)).toBeNull();
    const sim = payments({
      PAYMENTS: 'simulated',
      CREDIT_PACKS: '[{}]',
      PAYMENT_SIMULATOR_URL: 'http://10.0.0.5:4397',
    });
    const problems = paymentsConfigProblems(sim, 'production', []).join(' ');
    expect(problems).toMatch(/refused in production/);
    expect(problems).toMatch(/loopback/);
  });
});
