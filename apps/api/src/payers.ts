import type { PayerOption } from '@coldoutbox/contracts';
import {
  AI_PAYER_TEXT,
  can,
  counted,
  isHostedPayer,
  poolForPayer,
  type AiPayer,
  type HostedPayer,
  type Role,
} from '@coldoutbox/core';
import {
  applyCredit,
  budgetReserve,
  budgetStatus,
  getAiCredential,
  getBalances,
  type AiCredentialRow,
  type Balances,
  type BudgetCode,
  type BudgetStatus,
  type Transaction,
} from '@coldoutbox/db';
import { AppError, type AiSettings } from '@coldoutbox/runtime';

/**
 * Who could pay for one AI draft and why not (S07 KEY, S08 TRY, PAY, BUD).
 * Every option says what it costs and what leaves ColdOutbox. A request
 * names one payer and never moves to another: a refused key, an empty trial
 * or exhausted hosted funding fails the request, it does not switch.
 */

export interface PayerContext {
  ai: AiSettings;
  role: Role;
  credential: AiCredentialRow | null;
  balances: Balances;
  budget: BudgetStatus | null;
}

export async function payerContext(
  tx: Transaction,
  ai: AiSettings,
  access: { workspaceId: string; role: Role },
): Promise<PayerContext> {
  return {
    ai,
    role: access.role,
    credential: await getAiCredential(tx, access.workspaceId, 'wiro'),
    balances: await getBalances(tx, access.workspaceId),
    budget: ai.hosted.mode === 'off' ? null : await budgetStatus(tx),
  };
}

const STOPPED =
  'AI requests are stopped on this server (AI_EMERGENCY_STOP). Write by hand or paste text; nothing is lost.';

/** Why hosted drafting (trial or purchased units) cannot run at all on this server, or null. */
export function hostedProblem(ai: AiSettings, budget: BudgetStatus | null): string | null {
  const h = ai.hosted;
  if (h.emergencyStop) return STOPPED;
  if (h.mode === 'off')
    return 'Hosted AI drafts are not offered on this server (HOSTED_AI=off). Manual writing, pasted text and your own key work as usual.';
  if (h.maxCostMicros === null)
    return 'The most a hosted draft can cost is not known on this server, so no hosted draft is offered.';
  if (budget?.paused)
    return 'Hosted AI is paused on this server while a provider cost is checked. Your units stay in your balance.';
  if (budget && budget.todayReservedMicros + budget.todaySpentMicros + h.maxCostMicros > h.dailyLimitMicros)
    return 'Today’s hosted AI limit on this server is reached. Your units stay in your balance; try again tomorrow.';
  return null;
}

/** Whether the purchased-unit pool can still be funded from the operator's hosted limit. */
function paidFundingProblem(ai: AiSettings, budget: BudgetStatus | null): string | null {
  const max = ai.hosted.maxCostMicros;
  if (!budget || max === null) return null;
  const out =
    budget.trialCommittedMicros +
    budget.trialReservedMicros +
    budget.trialSpentMicros +
    budget.paidReservedMicros +
    budget.paidSpentMicros;
  return out + max > ai.hosted.totalLimitMicros
    ? 'Hosted AI funding on this server is used up for now. Your purchased units stay in your balance and are not lost.'
    : null;
}

const dataFor = (ai: AiSettings, hosted: boolean): string => {
  const live = hosted ? ai.hosted.mode === 'live' : ai.mode === 'live';
  const model = hosted ? ai.hosted.model : ai.model;
  return live
    ? `The campaign’s allowed lead fields, your brief, approved research facts, the chosen samples and, for a follow-up, the earlier email with other details removed, go to Wiro${model ? ` (model ${model})` : ''}${hosted ? ' through ColdOutbox’s own account' : ' with your workspace’s key'}. Nothing else leaves ColdOutbox.`
    : (hosted ? ai.hosted.mode : ai.mode) === 'simulated'
      ? 'Simulated: nothing leaves this server.'
      : 'AI writing is off; nothing is sent anywhere.';
};

export function payerOptions(c: PayerContext, options: { hosted: boolean } = { hosted: true }): PayerOption[] {
  const { ai } = c;
  const stop = ai.hosted.emergencyStop ? STOPPED : null;
  const simulated: PayerOption = {
    payer: 'simulated',
    ...AI_PAYER_TEXT.simulated,
    available: stop === null && ai.mode === 'simulated',
    reason:
      stop ??
      (ai.mode === 'simulated'
        ? null
        : ai.mode === 'off'
          ? 'AI writing is turned off on this server.'
          : 'The local simulation is only for development and tests.'),
    provider: 'simulated',
    model: null,
    external: false,
    units: 0,
    balance: null,
    costText: 'Free. The local simulation costs nothing and uses no units.',
    dataText: 'Nothing leaves this server.',
  };
  const keyProblem =
    stop ??
    (ai.mode !== 'live'
      ? ai.mode === 'off'
        ? 'AI writing is turned off on this server.'
        : 'Personal keys are used only when the server runs with AI_DRAFTS=live.'
      : !c.credential
        ? 'No Wiro key is saved for this workspace.'
        : c.credential.lastStatus === 'auth_failed'
          ? 'Wiro refused the saved key. An owner can save it again. No other key is tried.'
          : c.credential.lastStatus === 'key_unreadable'
            ? 'The saved key could not be opened. An owner can save it again.'
            : null);
  const personal: PayerOption = {
    payer: 'personal_key',
    ...AI_PAYER_TEXT.personal_key,
    available: keyProblem === null,
    reason: keyProblem,
    provider: 'wiro',
    model: ai.model,
    external: true,
    units: 0,
    balance: null,
    costText: 'Wiro charges your workspace’s own account. No ColdOutbox units are used, and no other account is tried.',
    dataText: dataFor(ai, false),
  };
  // The local simulation is a test double: it is offered only where it runs.
  const local = ai.mode === 'simulated' ? [simulated] : [];
  if (!options.hosted) return [...local, personal];
  const hosted = hostedProblem(ai, c.budget);
  const spend =
    can(c.role, 'credits.spend') && can(c.role, 'ai.generate') ? null : 'Your role cannot spend drafting units.';
  const provider = ai.hosted.mode === 'live' ? 'wiro' : 'simulated';
  const trialLeft = c.balances.trial.available;
  const trialNone =
    c.balances.trial.consumed + c.balances.trial.reserved + trialLeft === 0
      ? 'This workspace has no free trial drafts.'
      : trialLeft === 0
        ? c.balances.trial.reserved > 0
          ? 'The remaining free trial drafts are reserved by requests still in progress.'
          : 'All free trial drafts are used. Write by hand, paste text from another tool, use your own key or buy drafting units.'
        : null;
  const trialReason = hosted ?? spend ?? trialNone;
  const trial: PayerOption = {
    payer: 'hosted_trial',
    ...AI_PAYER_TEXT.hosted_trial,
    available: trialReason === null,
    reason: trialReason,
    provider,
    model: ai.hosted.model,
    external: ai.hosted.mode === 'live',
    units: 1,
    balance: trialLeft,
    costText: `Uses 1 free trial draft (${counted(trialLeft, 'draft')} left). A failed or empty result uses none. ColdOutbox pays the provider.`,
    dataText: dataFor(ai, true),
  };
  const paidLeft = c.balances.purchased.available;
  const paidNone =
    paidLeft === 0
      ? c.balances.purchased.reserved > 0
        ? 'The remaining purchased units are reserved by requests still in progress.'
        : 'This workspace has no purchased drafting units.'
      : null;
  const paidReason = hosted ?? spend ?? paidNone ?? paidFundingProblem(ai, c.budget);
  const purchased: PayerOption = {
    payer: 'purchased',
    ...AI_PAYER_TEXT.purchased,
    available: paidReason === null,
    reason: paidReason,
    provider,
    model: ai.hosted.model,
    external: ai.hosted.mode === 'live',
    units: 1,
    balance: paidLeft,
    costText: `Uses 1 purchased drafting unit (${counted(paidLeft, 'unit')} left). A failed or empty result uses none.`,
    dataText: dataFor(ai, true),
  };
  return [...local, personal, trial, purchased];
}

const BUDGET_TEXT: Record<Exclude<BudgetCode, 'ok'>, string> = {
  cost_unknown: 'The most a hosted draft can cost is not known, so nothing was requested.',
  paused: 'Hosted AI is paused on this server while a provider cost is checked. Nothing was requested.',
  busy: 'Several hosted drafts are already being written on this server. Try again in a minute; nothing was requested.',
  user_daily_limit: 'You reached today’s limit of hosted drafts. Try again tomorrow; nothing was requested.',
  daily_limit: 'Today’s hosted AI limit on this server is reached. Nothing was requested; your units are kept.',
  trial_unfunded: 'Trial funding is not available right now. Nothing was requested; your trial drafts are kept.',
  total_limit: 'Hosted AI funding on this server is used up for now. Nothing was requested; your units are kept.',
};

/**
 * Reserve one unit and the budget for one hosted request, in the caller's
 * transaction, before the job is queued. Throws (rolling everything back)
 * when either is not available, so nothing is requested and nothing is spent.
 */
export async function reserveHosted(
  tx: Transaction,
  ai: AiSettings,
  r: { workspaceId: string; userId: string; taskId: string; payer: HostedPayer },
): Promise<void> {
  const pool = poolForPayer(r.payer);
  if (!pool) throw new Error('not a hosted payer');
  const unit = await applyCredit(tx, {
    workspaceId: r.workspaceId,
    pool,
    kind: 'reserve',
    units: 1,
    key: `reserve:${r.taskId}`,
    aiTaskId: r.taskId,
    actorUserId: r.userId,
  });
  if (!unit.applied && unit.reason === 'insufficient')
    throw new AppError(
      'no_units',
      pool === 'trial'
        ? 'No free trial drafts are left. Write by hand, paste text, use your own key or buy drafting units.'
        : 'No purchased drafting units are left.',
      409,
    );
  const code = await budgetReserve(tx, {
    taskId: r.taskId,
    workspaceId: r.workspaceId,
    userId: r.userId,
    pool,
    maxMicros: ai.hosted.maxCostMicros,
    totalLimitMicros: ai.hosted.totalLimitMicros,
    dailyLimitMicros: ai.hosted.dailyLimitMicros,
    userDailyDrafts: ai.hosted.userDailyDrafts,
  });
  if (code !== 'ok') throw new AppError(`budget_${code}`, BUDGET_TEXT[code], 409);
}

export const requiresUnits = (payer: AiPayer): payer is HostedPayer => isHostedPayer(payer);
