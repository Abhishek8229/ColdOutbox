import { z } from 'zod';
import { booleanFlag, positiveInt, type AppEnv } from './config.ts';

/**
 * Hosted AI drafting (S08: TRY, PAY, BUD). The hosted trial and purchased
 * drafting units are paid by the operator's own provider account, so every
 * setting here protects that money. All of it is off unless configured.
 *
 * HOSTED_AI
 * - off (default): no hosted trial and no purchased units can be spent.
 * - simulated: the local writer with a simulated cost, for development and
 *   tests. Units and budgets move exactly as they would live. Refused in
 *   production.
 * - live: the operator's own Wiro key (WIRO_OPERATOR_KEY) with WIRO_MODEL.
 *   Needs HOSTED_AI_APPROVED=true after the model, provider terms, data
 *   processing and funding are cleared, and the declared operator balance
 *   must cover the hosted limit plus the personal reserve.
 *
 * Money is given in US dollars as decimal text (for example 0.02) and held as
 * integer micro-dollars. A draft's maximum cost (HOSTED_AI_MAX_COST_USD) must
 * be known before any hosted call or trial grant: without it nothing hosted
 * is offered. ColdOutbox never tops up a provider account.
 *
 * TRIAL_GRANTS (off by default): whether owners can claim the free trial of
 * ten hosted drafts. Needs a TRIAL_ALLOWANCE_USD of at least ten drafts at the
 * maximum cost, no larger than the hosted limit, and TRIAL_NETWORK_KEY for
 * the keyed network digests.
 *
 * AI_EMERGENCY_STOP: stops every new AI request (hosted and personal keys).
 * Results already requested are still read, never requested again.
 */

export const HOSTED_MODES = ['off', 'simulated', 'live'] as const;
export type HostedMode = (typeof HOSTED_MODES)[number];

const usd = () =>
  z
    .string()
    .trim()
    .regex(/^\d{1,7}(\.\d{1,6})?$/, 'must be a dollar amount such as 0.02')
    .optional();

export const hostedEnvShape = {
  HOSTED_AI: z.enum(HOSTED_MODES).default('off'),
  HOSTED_AI_APPROVED: booleanFlag(false),
  /** The operator's own Wiro key for hosted drafts ("key" or "key:secret"). Live only; never shown. */
  WIRO_OPERATOR_KEY: z.string().trim().optional(),
  /** The most one hosted draft may cost. Unknown means nothing hosted is offered. */
  HOSTED_AI_MAX_COST_USD: usd(),
  /** All hosted spending together (trial and purchased units), ever. */
  HOSTED_AI_TOTAL_LIMIT_USD: usd(),
  /** All hosted spending together per UTC day. */
  HOSTED_AI_DAILY_LIMIT_USD: usd(),
  /** Hosted drafts one person may start per UTC day, across workspaces. */
  HOSTED_AI_USER_DAILY_DRAFTS: positiveInt(20, 1_000),
  /** Hosted requests in progress at once, across the installation. */
  HOSTED_AI_CONCURRENCY: positiveInt(2, 50),
  /** Live only: the operator's declared provider balance and the part of it that is never used. */
  HOSTED_AI_OPERATOR_BALANCE_USD: usd(),
  HOSTED_AI_RESERVE_USD: usd(),
  TRIAL_GRANTS: z.enum(['off', 'on']).default('off'),
  /** The public trial allowance, separate from the operator's personal reserve. */
  TRIAL_ALLOWANCE_USD: usd(),
  /** Base64 key (at least 32 bytes) for the keyed network digests of trial grants. */
  TRIAL_NETWORK_KEY: z.string().trim().optional(),
  /** Days a trial's network digest is kept before it is erased. */
  TRIAL_NETWORK_RETENTION_DAYS: positiveInt(90, 730),
  AI_EMERGENCY_STOP: booleanFlag(false),
};

export interface HostedAiEnv {
  HOSTED_AI: HostedMode;
  HOSTED_AI_APPROVED: boolean;
  WIRO_OPERATOR_KEY?: string | undefined;
  WIRO_MODEL?: string | undefined;
  HOSTED_AI_MAX_COST_USD?: string | undefined;
  HOSTED_AI_TOTAL_LIMIT_USD?: string | undefined;
  HOSTED_AI_DAILY_LIMIT_USD?: string | undefined;
  HOSTED_AI_USER_DAILY_DRAFTS: number;
  HOSTED_AI_CONCURRENCY: number;
  HOSTED_AI_OPERATOR_BALANCE_USD?: string | undefined;
  HOSTED_AI_RESERVE_USD?: string | undefined;
  TRIAL_GRANTS: 'off' | 'on';
  TRIAL_ALLOWANCE_USD?: string | undefined;
  TRIAL_NETWORK_KEY?: string | undefined;
  TRIAL_NETWORK_RETENTION_DAYS: number;
  AI_EMERGENCY_STOP: boolean;
}

/** Decimal dollars to integer micro-dollars. Inputs were validated by the shape. */
export function dollarsToMicros(value: string | undefined): number | null {
  if (value === undefined) return null;
  const [whole = '0', frac = ''] = value.split('.');
  return Number(whole) * 1_000_000 + Number((frac + '000000').slice(0, 6));
}

const TRIAL_DRAFTS = 10;
const WIRO_KEY = /^[A-Za-z0-9_-]{8,200}(:[A-Za-z0-9_-]{8,200})?$/;

function networkKey(raw: string | undefined): Buffer | null {
  if (!raw || !/^[A-Za-z0-9+/=_-]+$/.test(raw)) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length >= 32 ? key : null;
}

export function hostedConfigProblems(c: HostedAiEnv, appEnv: AppEnv): string[] {
  const problems: string[] = [];
  const max = dollarsToMicros(c.HOSTED_AI_MAX_COST_USD);
  const total = dollarsToMicros(c.HOSTED_AI_TOTAL_LIMIT_USD) ?? 0;
  const allowance = dollarsToMicros(c.TRIAL_ALLOWANCE_USD) ?? 0;
  if (c.HOSTED_AI === 'simulated' && appEnv === 'production')
    problems.push('HOSTED_AI: simulated hosted drafting is refused in production');
  if (c.HOSTED_AI === 'live') {
    if (!c.HOSTED_AI_APPROVED)
      problems.push(
        'HOSTED_AI_APPROVED: HOSTED_AI=live needs an explicit approval after model, terms, privacy and funding checks',
      );
    if (!c.WIRO_OPERATOR_KEY || !WIRO_KEY.test(c.WIRO_OPERATOR_KEY))
      problems.push('WIRO_OPERATOR_KEY: HOSTED_AI=live needs the operator’s Wiro key ("key" or "key:secret")');
    if (!c.WIRO_MODEL) problems.push('WIRO_MODEL: HOSTED_AI=live needs the Wiro model');
    const balance = dollarsToMicros(c.HOSTED_AI_OPERATOR_BALANCE_USD);
    const reserve = dollarsToMicros(c.HOSTED_AI_RESERVE_USD);
    if (balance === null || reserve === null)
      problems.push(
        'HOSTED_AI_OPERATOR_BALANCE_USD and HOSTED_AI_RESERVE_USD: HOSTED_AI=live needs the declared provider balance and the personal reserve',
      );
    else if (total + reserve > balance)
      problems.push(
        'HOSTED_AI_TOTAL_LIMIT_USD: the hosted limit plus the personal reserve must not exceed the declared operator balance',
      );
  }
  if (c.HOSTED_AI !== 'off' && max !== null && max <= 0)
    problems.push('HOSTED_AI_MAX_COST_USD: must be above zero; leave it unset when the cost is unknown');
  if (c.TRIAL_GRANTS === 'on') {
    if (c.HOSTED_AI === 'off') problems.push('TRIAL_GRANTS: the trial needs HOSTED_AI=simulated or live');
    if (max === null) problems.push('TRIAL_GRANTS: the trial needs HOSTED_AI_MAX_COST_USD (a known maximum cost)');
    if (max !== null && allowance < max * TRIAL_DRAFTS)
      problems.push('TRIAL_ALLOWANCE_USD: must cover at least one trial of ten drafts at the maximum cost');
    if (allowance > total) problems.push('TRIAL_ALLOWANCE_USD: must not exceed HOSTED_AI_TOTAL_LIMIT_USD');
    if (!networkKey(c.TRIAL_NETWORK_KEY))
      problems.push('TRIAL_NETWORK_KEY: the trial needs a base64 key of at least 32 bytes for network digests');
  }
  return problems;
}

export interface HostedAiSettings {
  mode: HostedMode;
  /** The operator's Wiro key as "key" or "key:secret". Only in live mode; never logged or returned. */
  operatorKey: string | null;
  model: string | null;
  /** The most one hosted draft may cost, or null when unknown (nothing hosted is offered then). */
  maxCostMicros: number | null;
  totalLimitMicros: number;
  dailyLimitMicros: number;
  userDailyDrafts: number;
  concurrency: number;
  trial: {
    enabled: boolean;
    allowanceMicros: number;
    networkKey: Buffer | null;
    retentionDays: number;
  };
  emergencyStop: boolean;
}

/** Settings from validated configuration. Call only after hostedConfigProblems() returned nothing. */
export function hostedSettings(c: HostedAiEnv): HostedAiSettings {
  const mode: HostedMode = c.HOSTED_AI === 'live' && !c.HOSTED_AI_APPROVED ? 'off' : c.HOSTED_AI;
  return {
    mode,
    operatorKey: mode === 'live' ? (c.WIRO_OPERATOR_KEY ?? null) : null,
    model: mode === 'live' ? (c.WIRO_MODEL ?? null) : null,
    maxCostMicros: dollarsToMicros(c.HOSTED_AI_MAX_COST_USD),
    totalLimitMicros: dollarsToMicros(c.HOSTED_AI_TOTAL_LIMIT_USD) ?? 0,
    dailyLimitMicros: dollarsToMicros(c.HOSTED_AI_DAILY_LIMIT_USD) ?? 0,
    userDailyDrafts: c.HOSTED_AI_USER_DAILY_DRAFTS,
    concurrency: c.HOSTED_AI_CONCURRENCY,
    trial: {
      enabled: c.TRIAL_GRANTS === 'on' && mode !== 'off',
      allowanceMicros: dollarsToMicros(c.TRIAL_ALLOWANCE_USD) ?? 0,
      networkKey: networkKey(c.TRIAL_NETWORK_KEY),
      retentionDays: c.TRIAL_NETWORK_RETENTION_DAYS,
    },
    emergencyStop: c.AI_EMERGENCY_STOP,
  };
}

/** Hosted drafting off, as with no configuration. For tests and tools that build settings by hand. */
export const HOSTED_OFF: HostedAiSettings = {
  mode: 'off',
  operatorKey: null,
  model: null,
  maxCostMicros: null,
  totalLimitMicros: 0,
  dailyLimitMicros: 0,
  userDailyDrafts: 20,
  concurrency: 2,
  trial: { enabled: false, allowanceMicros: 0, networkKey: null, retentionDays: 90 },
  emergencyStop: false,
};
