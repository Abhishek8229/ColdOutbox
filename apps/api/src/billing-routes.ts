import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import {
  API_PREFIX,
  aiTaskView,
  batchPreview,
  batchRequest,
  batchResult,
  checkoutRequest,
  claimTrialRequest,
  creditHistory,
  creditsOverview,
  errorBody,
  orderList,
  orderView,
  type CreditsOverview,
  type OrderView,
  type PackView,
} from '@coldoutbox/contracts';
import {
  AI_PAYER_TEXT,
  AI_TASK_STATE_TEXT,
  CREDIT_ENTRY_TEXT,
  ORDER_STATUS_TEXT,
  STEP_LABELS,
  TRIAL_DRAFTS,
  activityReason,
  can,
  decideCheckout,
  formatMinor,
  normalizeNetworkAddress,
  parseCreditPacks,
  receiptNumber,
  trialCapacity,
  unitsForAmount,
  type CreditEntryKind,
  type CreditPack,
  type DisputeState,
  type SequenceStep,
} from '@coldoutbox/core';
import {
  aiDraftedLeadIds,
  applyCredit,
  budgetFinish,
  budgetGrantTrial,
  budgetStatus,
  evaluate,
  latestCampaignDraftTasks,
  loadContext,
  draftInputFor,
  inputDigestOf,
  type DraftInput,
  type EvaluatedRecipient,
  disputesForOrder,
  enqueueAiTask,
  getAiTask,
  getBalances,
  getCampaign,
  getOrder,
  insertAiTask,
  insertOrder,
  insertPaymentEvent,
  insertRefund,
  insertTrialGrant,
  listCreditEntries,
  listOrders,
  orderWorkspaceForNotice,
  ownTrialGrant,
  paymentEventSeen,
  paymentEventsForOrder,
  pendingHostedTasks,
  pruneTrialNetworks,
  recordActivity,
  refundsForOrder,
  reportDispute,
  setDbContext,
  trialConflict,
  updateAiTask,
  updateDispute,
  updateOrder,
  userIdentity,
  withDbContext,
  workspaceNameOf,
  type CampaignRow,
  type Database,
  type OrderRow,
  type PgBoss,
  type Transaction,
} from '@coldoutbox/db';
import type { PaymentProvider } from '@coldoutbox/providers';
import { AppError, type AiSettings, type PaymentSettings } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import { taskToView } from './ai-routes.ts';
import type { ApiApp } from './app.ts';
import type { ApiConfig } from './config.ts';
import { hostedProblem, payerContext, payerOptions, requiresUnits, reserveHosted } from './payers.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * S08 routes: the free trial (TRY), drafting-unit balances and history,
 * closing held hosted requests, one-time purchases (PAY) with receipts,
 * payment notices and batch AI drafting. Every route checks the role on the
 * server and runs in one row security transaction. Units are added only
 * after the provider confirms a payment server to server, never from a
 * browser redirect, and each ledger change has a unique key so a repeat
 * never applies twice.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };
const uuid = { type: 'string', format: 'uuid' } as const;
const params = (...names: string[]) =>
  ({ type: 'object', properties: Object.fromEntries(names.map((n) => [n, uuid])), required: names }) as const;

const BATCH_LIMIT = 25;
const CHECKOUT_MINUTES = 30;

export interface BillingRouteDeps {
  tools: SessionTools;
  db: Database;
  boss: PgBoss;
  ai: AiSettings;
  config: ApiConfig;
  payments: { settings: PaymentSettings; provider: PaymentProvider } | null;
}

const actor = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';

const CHANGE: Record<CreditEntryKind, -1 | 0 | 1> = {
  grant: 1,
  purchase: 1,
  reserve: -1,
  release: 1,
  consume: 0,
  refund: -1,
  freeze: -1,
  unfreeze: 1,
  dispute_loss: 0,
};

export function registerBillingRoutes(app: ApiApp, deps: BillingRouteDeps): void {
  const { tools, db, boss, ai, config } = deps;
  const ws = `${API_PREFIX}/workspaces/:workspaceId`;
  const packs: CreditPack[] = parseCreditPacks(config.CREDIT_PACKS).packs;
  const payments = deps.payments;

  const activity = (
    tx: Transaction,
    input: {
      workspaceId: string;
      userId: string | null;
      name: string;
      action: Parameters<typeof recordActivity>[1]['action'];
      reason: string;
      label: string;
      correlationId: string;
    },
  ) =>
    recordActivity(tx, {
      workspaceId: input.workspaceId,
      actorUserId: input.userId,
      actorName: input.name,
      action: input.action,
      reason: input.reason,
      subjectType: 'workspace',
      subjectId: input.workspaceId,
      subjectLabel: input.label,
      correlationId: input.correlationId,
    });

  // -------------------------------------------------------------------------
  // Trial keys: identity (plain SHA-256, stable for good) and network (keyed digest)
  // -------------------------------------------------------------------------

  const identityKey = (issuer: string, subject: string) =>
    createHash('sha256').update(`${issuer}\n${subject}`).digest('hex');
  const networkKey = (ip: string | undefined): string | null => {
    const network = normalizeNetworkAddress(ip);
    const key = ai.hosted.trial.networkKey;
    return network && key ? createHmac('sha256', key).update(network).digest('hex') : null;
  };

  const packView = (p: CreditPack): PackView => ({
    id: p.id,
    label: p.label,
    units: p.units,
    amountMinor: p.amountMinor,
    currency: p.currency,
    priceText: formatMinor(p.amountMinor, p.currency),
  });

  const checkoutProblem = (role: WorkspaceAccess['role'], hosted: string | null): string | null => {
    if (!payments)
      return 'Purchases are not offered on this server (PAYMENTS=off). Manual writing, pasted text and your own key stay free.';
    if (packs.length === 0) return 'No drafting-unit packs are configured on this server.';
    if (hosted) return `Purchases are paused because hosted drafts cannot be written right now. ${hosted}`;
    if (!can(role, 'billing.manage')) return 'Only a workspace owner can buy drafting units.';
    return null;
  };

  const disclosure = (workspaceName: string): string => {
    const provider = payments?.settings.mode === 'razorpay' ? 'Razorpay' : 'the local payment simulator';
    const refunds = payments?.settings.termsUrl
      ? `Terms and refunds: ${payments.settings.termsUrl}.`
      : payments?.settings.supportContact
        ? `Ask about refunds: ${payments.settings.supportContact}.`
        : 'Refunds are handled by the operator of this server.';
    return [
      `You pay on ${provider}’s hosted page; ColdOutbox never sees or stores card or bank details.`,
      `The units go to this workspace (${workspaceName}) only and cannot be moved to another workspace.`,
      'Units are added once, after the provider confirms the payment to ColdOutbox, never from the return page.',
      'A one-time purchase: no subscription, no automatic recharge and no charge for sending email.',
      'Units pay for ColdOutbox hosted AI drafts only. They are not provider credits and are never resold or transferred.',
      refunds,
    ].join(' ');
  };

  const overview = async (
    tx: Transaction,
    request: FastifyRequest,
    access: WorkspaceAccess,
  ): Promise<CreditsOverview> => {
    const balances = await getBalances(tx, access.workspaceId);
    const budget = ai.hosted.mode === 'off' ? null : await budgetStatus(tx);
    const hosted = hostedProblem(ai, budget);
    const own = await ownTrialGrant(tx, access.userId);
    const workspaceName = (await workspaceNameOf(tx, access.workspaceId)) ?? 'this workspace';
    let state: CreditsOverview['trial']['state'];
    let explanation: string;
    if (own) {
      state = own.workspaceId === access.workspaceId ? 'claimed' : 'claimed_elsewhere';
      explanation =
        state === 'claimed'
          ? `You claimed the free trial here on ${own.createdAt.slice(0, 10)}. One trial per Google account, for good.`
          : `You claimed your free trial in another workspace (${own.workspaceName ?? 'one of yours'}). One trial per Google account, for good.`;
    } else if (!ai.hosted.trial.enabled) {
      state = 'off';
      explanation =
        'The free trial is not offered on this server (TRIAL_GRANTS=off, the default). Manual writing, pasted text and your own key are free.';
    } else if (!can(access.role, 'billing.manage')) {
      state = 'not_owner';
      explanation = 'A workspace owner can claim the free trial for this workspace.';
    } else {
      const identity = await userIdentity(tx, access.userId);
      const conflict = identity
        ? await trialConflict(tx, identityKey(identity.issuer, identity.subject), networkKey(request.ip))
        : 'identity';
      const out = budget ? budget.trialCommittedMicros + budget.trialReservedMicros + budget.trialSpentMicros : 0;
      const capacity = trialCapacity(ai.hosted.trial.allowanceMicros, out, ai.hosted.maxCostMicros ?? 0);
      if (conflict === 'identity') {
        state = 'identity_used';
        explanation = 'This Google account already received the free trial. It is granted once per account.';
      } else if (conflict === 'network') {
        state = 'network_used';
        explanation =
          'A free trial was already claimed from your network, so it is not offered again here. This happens on shared networks too. Manual writing stays free, and you can use your own key or buy units.' +
          (payments?.settings.supportContact ? ` To ask for a review: ${payments.settings.supportContact}.` : '');
      } else if (budget?.paused || hosted) {
        state = 'paused';
        explanation = hosted ?? 'Hosted AI is paused on this server.';
      } else if (capacity === 0) {
        state = 'unfunded';
        explanation =
          'The free trial allowance on this server is fully committed to earlier trials, so no new trial can be started now.';
      } else {
        state = 'available';
        explanation = `Claim ${String(TRIAL_DRAFTS)} free hosted AI drafts for this workspace. One trial per Google account and per network, for good. A failed or empty draft does not count.`;
      }
    }
    const pending = await pendingHostedTasks(tx, access.workspaceId);
    const problem = checkoutProblem(access.role, hosted);
    return {
      hosted: { mode: ai.hosted.mode, available: hosted === null, reason: hosted },
      trial: {
        state,
        explanation,
        drafts: TRIAL_DRAFTS,
        canClaim: state === 'available',
        workspaceName: own?.workspaceName ?? null,
        claimedAt: own?.createdAt ?? null,
        balance: balances.trial,
      },
      purchased: balances.purchased,
      pending: pending.map((t) => ({
        id: t.id,
        payer: t.payer as CreditsOverview['pending'][number]['payer'],
        status: t.status as CreditsOverview['pending'][number]['status'],
        statusText: AI_TASK_STATE_TEXT[t.status as keyof typeof AI_TASK_STATE_TEXT],
        step: t.step as SequenceStep | null,
        campaignId: t.campaignId,
        campaignName: t.campaignName,
        createdAt: t.createdAt,
        checkable: t.providerTaskId !== null && (t.status === 'submitted' || t.status === 'unknown'),
        resolvable: t.status === 'unknown' && can(access.role, 'billing.manage'),
      })),
      payments: {
        mode: payments?.settings.mode ?? 'off',
        available: problem === null,
        reason: problem,
        packs: packs.map(packView),
        disclosure: disclosure(workspaceName),
        termsUrl: payments?.settings.termsUrl ?? null,
        supportContact: payments?.settings.supportContact ?? null,
      },
      afterTrial: [
        'Write or edit drafts by hand: always free.',
        'Paste text written with another tool: always free.',
        'Use your workspace’s own Wiro key: Wiro charges that account.',
        'Buy a one-time pack of drafting units, when purchases are offered.',
      ],
      can: {
        spend: can(access.role, 'credits.spend') && can(access.role, 'ai.generate'),
        manage: can(access.role, 'billing.manage'),
      },
      manualAlwaysFree: true as const,
    };
  };

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/credits`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(creditsOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'credits.view', (tx, access) =>
        overview(tx, request, access),
      ),
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/credits/history`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(creditHistory), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'credits.view', async (tx, access) => ({
        entries: (await listCreditEntries(tx, access.workspaceId, { limit: 100 })).map((e) => ({
          id: e.id,
          pool: e.pool,
          kind: e.kind,
          kindText: CREDIT_ENTRY_TEXT[e.kind],
          units: e.units,
          change: CHANGE[e.kind] * e.units,
          availableAfter: e.availableAfter,
          reservedAfter: e.reservedAfter,
          frozenAfter: e.frozenAfter,
          step: (e.taskStep as SequenceStep | null) ?? null,
          campaignName: e.campaignName,
          taskId: e.aiTaskId,
          taskStatusText: e.taskStatus ? AI_TASK_STATE_TEXT[e.taskStatus as keyof typeof AI_TASK_STATE_TEXT] : null,
          orderId: e.orderId,
          receiptNumber: e.receiptNumber,
          actor: e.actorName,
          createdAt: e.createdAt,
        })),
      })),
  );

  // -------------------------------------------------------------------------
  // The free trial (TRY): once per Google identity, once per network
  // -------------------------------------------------------------------------

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/credits/trial`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(claimTrialRequest),
        response: { 200: json(creditsOverview), ...errors },
      },
    },
    async (request) => {
      claimTrialRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', async (tx, access) => {
        if (!ai.hosted.trial.enabled)
          throw new AppError(
            'trial_off',
            'The free trial is not offered on this server. Manual writing stays free.',
            409,
          );
        const budget = await budgetStatus(tx);
        const hosted = hostedProblem(ai, budget);
        if (hosted) throw new AppError('hosted_unavailable', hosted, 409);
        await pruneTrialNetworks(tx);
        if (await ownTrialGrant(tx, access.userId)) return overview(tx, request, access);
        const identity = await userIdentity(tx, access.userId);
        if (!identity) throw new AppError('signed_out', 'Sign in to continue.', 401);
        const idKey = identityKey(identity.issuer, identity.subject);
        const netKey = networkKey(request.ip);
        if (!netKey)
          throw new AppError(
            'network_unknown',
            'ColdOutbox could not identify your network, so the trial cannot be checked. Manual writing stays free.',
            409,
          );
        const refuse = (conflict: 'identity' | 'network') =>
          conflict === 'identity'
            ? new AppError('trial_used', 'This Google account already received the free trial.', 409)
            : new AppError(
                'trial_network_used',
                'A free trial was already claimed from your network. Manual writing stays free; you can use your own key or buy units.',
                409,
              );
        const before = await trialConflict(tx, idKey, netKey);
        if (before) {
          // A simultaneous request of the same person may have just committed: that grant is theirs.
          if (await ownTrialGrant(tx, access.userId)) return overview(tx, request, access);
          throw refuse(before);
        }
        const max = ai.hosted.maxCostMicros ?? 0;
        const grantId = await insertTrialGrant(tx, {
          identityKey: idKey,
          networkKey: netKey,
          retentionDays: ai.hosted.trial.retentionDays,
          userId: access.userId,
          workspaceId: access.workspaceId,
          units: TRIAL_DRAFTS,
          committedMicros: max * TRIAL_DRAFTS,
        });
        if (!grantId) {
          // A simultaneous request won: the same person gets that one grant, anyone else is refused.
          if (await ownTrialGrant(tx, access.userId)) return overview(tx, request, access);
          throw refuse((await trialConflict(tx, idKey, netKey)) ?? 'network');
        }
        const code = await budgetGrantTrial(tx, {
          units: TRIAL_DRAFTS,
          maxMicros: ai.hosted.maxCostMicros,
          allowanceMicros: ai.hosted.trial.allowanceMicros,
          totalLimitMicros: ai.hosted.totalLimitMicros,
        });
        if (code !== 'ok')
          throw new AppError(
            'trial_unfunded',
            code === 'cost_unknown'
              ? 'The cost of a hosted draft is not known, so no trial can be funded.'
              : 'The free trial allowance on this server cannot fund another trial right now. Nothing was granted.',
            409,
          );
        await applyCredit(tx, {
          workspaceId: access.workspaceId,
          pool: 'trial',
          kind: 'grant',
          units: TRIAL_DRAFTS,
          key: `trial:${grantId}`,
          actorUserId: access.userId,
        });
        await activity(tx, {
          workspaceId: access.workspaceId,
          userId: access.userId,
          name: actor(request),
          action: 'trial.claimed',
          reason: activityReason.trialClaimed(TRIAL_DRAFTS),
          label: 'Free trial',
          correlationId: request.id,
        });
        return overview(tx, request, access);
      });
    },
  );

  // Close an uncertain hosted request: its unit is returned, it is never sent again.
  app.post<{ Params: { workspaceId: string; taskId: string } }>(
    `${ws}/ai/tasks/:taskId/resolve`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'taskId'), response: { 200: json(aiTaskView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', async (tx, access) => {
        const task = await getAiTask(tx, access.workspaceId, request.params.taskId, { lock: true });
        if (!task) throw new AppError('task_not_found', 'This request does not exist in this workspace.', 404);
        if (task.units === 0 || task.status !== 'unknown')
          throw new AppError('not_resolvable', 'Only an uncertain hosted request can be closed.', 409);
        await updateAiTask(tx, access.workspaceId, task.id, {
          status: 'failed',
          errorCode: 'resolved_by_owner',
          finished: true,
        });
        await applyCredit(tx, {
          workspaceId: access.workspaceId,
          pool: task.payer === 'hosted_trial' ? 'trial' : 'purchased',
          kind: 'release',
          units: task.units,
          key: `release:${task.id}`,
          aiTaskId: task.id,
          actorUserId: access.userId,
        });
        // The provider may have been paid: the reserved maximum is counted as spent.
        await budgetFinish(tx, {
          taskId: task.id,
          workspaceId: access.workspaceId,
          outcome: 'lost',
          actualMicros: null,
        });
        await activity(tx, {
          workspaceId: access.workspaceId,
          userId: access.userId,
          name: actor(request),
          action: 'ai.task_resolved',
          reason: activityReason.aiTaskResolved(),
          label: 'AI request',
          correlationId: request.id,
        });
        const fresh = await getAiTask(tx, access.workspaceId, task.id);
        return taskToView(fresh ?? task);
      }),
  );

  // -------------------------------------------------------------------------
  // One-time purchases (PAY)
  // -------------------------------------------------------------------------

  const orderToView = async (tx: Transaction, o: OrderRow): Promise<OrderView> => ({
    id: o.id,
    packId: o.packId,
    units: o.units,
    amountMinor: o.amountMinor,
    currency: o.currency,
    priceText: formatMinor(o.amountMinor, o.currency),
    provider: o.provider,
    environment: o.environment,
    status: o.status,
    statusText:
      o.status === 'pending' && o.lastAttemptFailed
        ? 'The last payment attempt failed. You can try again on the same page; nothing was added.'
        : ORDER_STATUS_TEXT[o.status],
    receiptNumber: o.receiptNumber,
    providerReference: o.providerCheckoutId,
    providerPaymentId: o.providerPaymentId,
    checkoutUrl: o.status === 'pending' ? o.checkoutUrl : null,
    lastAttemptFailed: o.lastAttemptFailed,
    refundedMinor: o.refundedMinor,
    refundedUnits: o.refundedUnits,
    unrecoveredUnits: o.unrecoveredUnits,
    disputeState: o.disputeState,
    createdBy: o.createdByName,
    createdAt: o.createdAt,
    paidAt: o.paidAt,
    checkedAt: o.checkedAt,
    refunds: (await refundsForOrder(tx, o.workspaceId, o.id)).map((r) => ({
      reference: r.providerRefundId,
      amountMinor: r.amountMinor,
      unitsReversed: r.unitsReversed,
      unitsUnrecovered: r.unitsUnrecovered,
      processedAt: r.processedAt,
    })),
    disputes: (await disputesForOrder(tx, o.workspaceId, o.id)).map((d) => ({
      reference: d.providerDisputeId,
      status: d.status,
      unitsFrozen: d.unitsFrozen,
      updatedAt: d.updatedAt,
    })),
    events: await paymentEventsForOrder(tx, o.workspaceId, o.id),
  });

  /**
   * Read the checkout's state from the provider and apply it once: a captured
   * payment of exactly the order's amount adds its units, processed refunds
   * take units back (never below zero), disputes hold units until they end.
   * Every change has a unique ledger key. Optionally records the notice that
   * prompted it, in the same transaction. Returns false when the provider
   * could not be read (nothing changed).
   */
  const reconcile = async (
    workspaceId: string,
    orderId: string,
    notice: { eventId: string; type: string } | null,
  ): Promise<boolean> => {
    if (!payments) return false;
    const first = await withDbContext(db, { workspaceId }, async (tx) => {
      const o = await getOrder(tx, workspaceId, orderId);
      return o
        ? { order: o, disputes: (await disputesForOrder(tx, workspaceId, orderId)).map((d) => d.providerDisputeId) }
        : null;
    });
    if (!first?.order.providerCheckoutId) return false;
    const read = await payments.provider.fetchCheckout(first.order.providerCheckoutId, first.disputes);
    if (read.kind !== 'ok') return false;
    await withDbContext(db, { workspaceId }, async (tx) => {
      const order = await getOrder(tx, workspaceId, orderId, { lock: true });
      if (!order) return;
      const decision = decideCheckout(
        {
          orderId: order.id,
          amountMinor: order.amountMinor,
          currency: order.currency,
          environment: order.environment,
          merchantId: order.merchantId,
        },
        read.state,
      );
      let outcome = 'checked';
      const corr = notice ? `pay-${notice.eventId.slice(0, 24)}` : `pay-${order.id.slice(0, 8)}`;
      const log = (action: Parameters<typeof recordActivity>[1]['action'], reason: string) =>
        activity(tx, {
          workspaceId,
          userId: null,
          name: 'ColdOutbox',
          action,
          reason,
          label: order.receiptNumber ?? 'Purchase',
          correlationId: corr,
        });
      if (decision.kind === 'mismatch') {
        await updateOrder(tx, workspaceId, order.id, {
          status: 'review',
          reviewReason: decision.reason,
          checked: true,
        });
        outcome = `review_${decision.reason}`;
      } else {
        let current = order;
        if (decision.status === 'paid' && decision.payment) {
          if (!current.receiptNumber) {
            const added = await applyCredit(tx, {
              workspaceId,
              pool: 'purchased',
              kind: 'purchase',
              units: order.units,
              key: `purchase:${order.id}`,
              orderId: order.id,
            });
            await updateOrder(tx, workspaceId, order.id, {
              status: 'paid',
              reviewReason: null,
              providerPaymentId: decision.payment.id,
              receiptNumber: receiptNumber(order.id, new Date()),
              paid: true,
            });
            if (added.applied) await log('order.paid', activityReason.orderPaid(order.units));
            outcome = 'fulfilled';
          }
          current = (await getOrder(tx, workspaceId, order.id)) ?? current;
          // Refunds: each provider refund applies once; units are taken back only from the spendable balance.
          const known = new Set((await refundsForOrder(tx, workspaceId, order.id)).map((r) => r.providerRefundId));
          let refundedMinor = current.refundedMinor;
          let refundedUnits = current.refundedUnits;
          let unrecovered = current.unrecoveredUnits;
          for (const r of decision.refunds) {
            if (known.has(r.id)) continue;
            refundedMinor = Math.min(order.amountMinor, refundedMinor + r.amountMinor);
            const due = unitsForAmount(order.units, order.amountMinor, refundedMinor) - refundedUnits - unrecovered;
            const balances = await getBalances(tx, workspaceId);
            const take = Math.max(0, Math.min(due, balances.purchased.available));
            const entry =
              take > 0
                ? await applyCredit(tx, {
                    workspaceId,
                    pool: 'purchased',
                    kind: 'refund',
                    units: take,
                    key: `refund:${r.id}`,
                    orderId: order.id,
                  })
                : null;
            await insertRefund(tx, {
              workspaceId,
              orderId: order.id,
              provider: order.provider,
              providerRefundId: r.id,
              amountMinor: r.amountMinor,
              unitsReversed: take,
              unitsUnrecovered: Math.max(0, due - take),
              entryId: entry?.applied ? entry.entryId : null,
            });
            refundedUnits += take;
            unrecovered += Math.max(0, due - take);
            await log('order.refunded', activityReason.orderRefunded(take, Math.max(0, due - take)));
            outcome = 'refund_applied';
          }
          // Disputes: units are held while open, returned when won, removed when lost.
          const rows = new Map(
            (await disputesForOrder(tx, workspaceId, order.id)).map((d) => [d.providerDisputeId, d]),
          );
          for (const d of decision.disputes) {
            const row = rows.get(d.id);
            if (!row) continue;
            const target = d.status === 'closed' ? 'won' : d.status;
            if (row.status === target) continue;
            let frozen = row.unitsFrozen;
            if (target === 'open' && row.status === 'reported') {
              const balances = await getBalances(tx, workspaceId);
              const want = unitsForAmount(order.units, order.amountMinor, d.amountMinor);
              frozen = Math.max(0, Math.min(want, balances.purchased.available));
              if (frozen > 0)
                await applyCredit(tx, {
                  workspaceId,
                  pool: 'purchased',
                  kind: 'freeze',
                  units: frozen,
                  key: `freeze:${d.id}`,
                  orderId: order.id,
                });
            } else if (target === 'won' && frozen > 0) {
              await applyCredit(tx, {
                workspaceId,
                pool: 'purchased',
                kind: 'unfreeze',
                units: frozen,
                key: `unfreeze:${d.id}`,
                orderId: order.id,
              });
              frozen = 0;
            } else if (target === 'lost') {
              if (frozen > 0)
                await applyCredit(tx, {
                  workspaceId,
                  pool: 'purchased',
                  kind: 'dispute_loss',
                  units: frozen,
                  key: `dispute_loss:${d.id}`,
                  orderId: order.id,
                });
              unrecovered += Math.max(0, unitsForAmount(order.units, order.amountMinor, d.amountMinor) - frozen);
              frozen = 0;
            }
            await updateDispute(tx, {
              workspaceId,
              provider: order.provider,
              providerDisputeId: d.id,
              amountMinor: d.amountMinor,
              status: target,
              unitsFrozen: frozen,
            });
            rows.set(d.id, { ...row, status: target, unitsFrozen: frozen });
            await log('order.disputed', activityReason.orderDisputed(target));
            outcome = `dispute_${target}`;
          }
          const states = [...rows.values()].map((r) => r.status);
          const disputeState: DisputeState = states.includes('open')
            ? 'open'
            : states.includes('lost')
              ? 'lost'
              : states.includes('won') || states.includes('closed')
                ? 'won'
                : 'none';
          await updateOrder(tx, workspaceId, order.id, {
            refundedMinor,
            refundedUnits,
            unrecoveredUnits: unrecovered,
            disputeState,
            status: refundedMinor >= order.amountMinor ? 'refunded' : current.status === 'review' ? 'review' : 'paid',
            checked: true,
          });
        } else if (decision.status === 'pending') {
          await updateOrder(tx, workspaceId, order.id, {
            lastAttemptFailed: decision.lastAttemptFailed,
            checked: true,
          });
          outcome = decision.lastAttemptFailed ? 'attempt_failed' : 'pending';
        } else if (order.status === 'pending' || order.status === 'creating') {
          await updateOrder(tx, workspaceId, order.id, {
            status: decision.status,
            lastAttemptFailed: decision.lastAttemptFailed,
            checked: true,
          });
          await log('order.closed', activityReason.orderClosed(decision.status));
          outcome = decision.status;
        }
      }
      if (notice)
        await insertPaymentEvent(tx, {
          workspaceId,
          orderId: order.id,
          provider: order.provider,
          eventId: notice.eventId,
          eventType: notice.type,
          outcome,
        });
    });
    return true;
  };

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/billing/orders`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(orderList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', async (tx, access) => {
        const orders = await listOrders(tx, access.workspaceId, 50);
        return { orders: await Promise.all(orders.map((o) => orderToView(tx, o))) };
      }),
  );

  app.get<{ Params: { workspaceId: string; orderId: string } }>(
    `${ws}/billing/orders/:orderId`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'orderId'), response: { 200: json(orderView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', async (tx, access) => {
        const o = await getOrder(tx, access.workspaceId, request.params.orderId);
        if (!o) throw new AppError('order_not_found', 'This purchase does not exist in this workspace.', 404);
        return orderToView(tx, o);
      }),
  );

  const callbackOrigin = (request: FastifyRequest): string => {
    if (config.PUBLIC_ORIGIN) return config.PUBLIC_ORIGIN;
    const host = request.headers.host ?? '';
    if (config.APP_ENV !== 'production' && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host))
      return `http://${host}`;
    throw new AppError('origin_unknown', 'This server has no PUBLIC_ORIGIN, so checkout cannot return here.', 409);
  };

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/billing/checkout`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(checkoutRequest),
        response: { 201: json(orderView), ...errors },
      },
    },
    async (request, reply) => {
      const input = checkoutRequest.parse(request.body);
      const origin = callbackOrigin(request);
      const made = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'billing.manage',
        async (tx, access) => {
          const budget = ai.hosted.mode === 'off' ? null : await budgetStatus(tx);
          const problem = checkoutProblem(access.role, hostedProblem(ai, budget));
          if (problem || !payments) throw new AppError('checkout_unavailable', problem ?? 'Purchases are off.', 409);
          // The server fixes the pack, units, amount and currency. The browser only names a pack.
          const pack = packs.find((p) => p.id === input.packId);
          if (!pack) throw new AppError('pack_not_found', 'That pack is not offered on this server.', 422);
          const order = await insertOrder(tx, {
            workspaceId: access.workspaceId,
            operationKey: input.operationKey,
            packId: pack.id,
            units: pack.units,
            amountMinor: pack.amountMinor,
            currency: pack.currency,
            provider: payments.settings.mode === 'razorpay' ? 'razorpay' : 'simulated',
            environment: payments.settings.environment,
            merchantId: payments.provider.merchantId,
            userId: access.userId,
          });
          if (order.created)
            await activity(tx, {
              workspaceId: access.workspaceId,
              userId: access.userId,
              name: actor(request),
              action: 'order.created',
              reason: activityReason.orderCreated(pack.units),
              label: pack.label,
              correlationId: request.id,
            });
          return { workspaceId: access.workspaceId, id: order.id, pack };
        },
      );
      if (!payments) throw new AppError('checkout_unavailable', 'Purchases are off.', 409);
      const existing = await withDbContext(db, { workspaceId: made.workspaceId }, (tx) =>
        getOrder(tx, made.workspaceId, made.id),
      );
      if (existing && existing.status === 'creating' && !existing.providerCheckoutId) {
        const result = await payments.provider.createCheckout({
          orderId: made.id,
          receipt: receiptNumber(made.id, new Date()),
          amountMinor: made.pack.amountMinor,
          currency: made.pack.currency,
          description: `ColdOutbox: ${made.pack.label} (${String(made.pack.units)} drafting units)`,
          callbackUrl: `${origin}/w/${made.workspaceId}/writing/credits?order=${made.id}`,
          expiresAt: new Date(Date.now() + CHECKOUT_MINUTES * 60_000),
        });
        await withDbContext(db, { workspaceId: made.workspaceId }, (tx) =>
          result.kind === 'created'
            ? updateOrder(tx, made.workspaceId, made.id, {
                status: 'pending',
                providerCheckoutId: result.checkoutId,
                checkoutUrl: result.url,
              })
            : updateOrder(tx, made.workspaceId, made.id, {
                status: 'failed',
                reviewReason: result.kind === 'refused' ? `checkout_${result.code}`.slice(0, 40) : 'checkout_unknown',
              }),
        );
        if (result.kind !== 'created')
          throw new AppError(
            'checkout_failed',
            'The payment provider did not start a checkout. Nothing was charged; try again in a moment.',
            409,
          );
      }
      const view = await withDbContext(db, { workspaceId: made.workspaceId }, async (tx) => {
        const o = await getOrder(tx, made.workspaceId, made.id);
        if (!o) throw new Error('order missing');
        return orderToView(tx, o);
      });
      return reply.status(201).send(view);
    },
  );

  // Ask the provider for the checkout's state (on return from checkout or by hand). Server to server only.
  app.post<{ Params: { workspaceId: string; orderId: string } }>(
    `${ws}/billing/orders/:orderId/check`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: { params: params('workspaceId', 'orderId'), response: { 200: json(orderView), ...errors } },
    },
    async (request) => {
      const found = await tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', (tx, access) =>
        getOrder(tx, access.workspaceId, request.params.orderId),
      );
      if (!found) throw new AppError('order_not_found', 'This purchase does not exist in this workspace.', 404);
      await reconcile(found.workspaceId, found.id, null);
      return tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', async (tx, access) => {
        const o = await getOrder(tx, access.workspaceId, found.id);
        if (!o) throw new AppError('order_not_found', 'This purchase does not exist in this workspace.', 404);
        return orderToView(tx, o);
      });
    },
  );

  app.post<{ Params: { workspaceId: string; orderId: string } }>(
    `${ws}/billing/orders/:orderId/cancel`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'orderId'), response: { 200: json(orderView), ...errors } },
    },
    async (request) => {
      const found = await tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', (tx, access) =>
        getOrder(tx, access.workspaceId, request.params.orderId),
      );
      if (!found) throw new AppError('order_not_found', 'This purchase does not exist in this workspace.', 404);
      if (found.status !== 'pending' || !found.providerCheckoutId || !payments)
        throw new AppError(
          'not_cancellable',
          'Only a checkout that is still waiting for payment can be cancelled.',
          409,
        );
      await payments.provider.cancelCheckout(found.providerCheckoutId);
      // The provider's answer decides: a payment that went through first is still credited.
      await reconcile(found.workspaceId, found.id, null);
      return tools.inWorkspace(request, request.params.workspaceId, 'billing.manage', async (tx, access) => {
        const o = await getOrder(tx, access.workspaceId, found.id);
        if (!o) throw new AppError('order_not_found', 'This purchase does not exist in this workspace.', 404);
        return orderToView(tx, o);
      });
    },
  );

  // Payment notices: no session; the signature over the original body is the authority.
  if (payments) {
    void app.register((scope, _options, done) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 65_536 }, (_request, body, done) => {
        done(null, body);
      });
      scope.post<{ Params: { provider: string } }>(
        `${API_PREFIX}/payments/webhooks/:provider`,
        { config: { rateLimit: { max: 600, timeWindow: 60_000 } } },
        async (request, reply) => {
          if (request.params.provider !== 'razorpay') return reply.status(404).send({ ok: false });
          const raw = Buffer.isBuffer(request.body) ? request.body : null;
          const notice = raw ? payments.provider.verifyNotice(raw, request.headers) : null;
          if (!notice) {
            request.log.warn('payment notice refused: signature, merchant or format did not verify');
            return reply.status(401).send({ ok: false });
          }
          const orderRef =
            notice.orderRef ?? (notice.paymentId ? await payments.provider.paymentReference(notice.paymentId) : null);
          if (!orderRef) {
            request.log.info({ type: notice.type }, 'payment notice for no ColdOutbox order, acknowledged');
            return reply.status(202).send({ ok: true });
          }
          const found = await withDbContext(db, { paymentOrderId: orderRef }, async (tx) => {
            const workspaceId = await orderWorkspaceForNotice(tx, orderRef);
            if (!workspaceId) return null;
            await setDbContext(tx, { workspaceId, paymentOrderId: null });
            if (
              await paymentEventSeen(
                tx,
                payments.settings.mode === 'razorpay' ? 'razorpay' : 'simulated',
                notice.eventId,
              )
            )
              return { workspaceId, duplicate: true };
            if (notice.disputeId)
              await reportDispute(tx, {
                workspaceId,
                orderId: orderRef,
                provider: payments.settings.mode === 'razorpay' ? 'razorpay' : 'simulated',
                providerDisputeId: notice.disputeId,
              });
            return { workspaceId, duplicate: false };
          });
          if (!found) return reply.status(202).send({ ok: true });
          if (found.duplicate) return reply.status(200).send({ ok: true, duplicate: true });
          // The notice only prompts a read from the provider; nothing is applied from its payload.
          const ok = await reconcile(found.workspaceId, orderRef, { eventId: notice.eventId, type: notice.type });
          if (!ok) return reply.status(503).send({ ok: false });
          return reply.status(200).send({ ok: true });
        },
      );
      done();
    });
  }

  // -------------------------------------------------------------------------
  // Batch AI drafts: the count and its units are shown and confirmed first
  // -------------------------------------------------------------------------

  type BatchParams = { workspaceId: string; campaignId: string };
  const stepQuery = {
    type: 'object',
    properties: {
      step: { type: 'string', enum: ['initial', 'follow_up_1', 'follow_up_2'] },
      leadIds: { type: 'string', maxLength: 40_000 },
      replace: { type: 'string', enum: ['0', '1'] },
    },
    required: ['step'],
  } as const;

  /**
   * Who a batch would write for, from one evaluation of the campaign. Never
   * people with an open or unclear request. With a writing method (final
   * revamp), existing drafts are kept unless a replace was asked for, approved
   * drafts are never rewritten in bulk, and a follow-up waits for the person's
   * initial draft. Without one, people who already have an AI draft are skipped, as before.
   */
  const eligibleFor = async (
    tx: Transaction,
    workspaceId: string,
    campaign: CampaignRow,
    step: SequenceStep,
    options: { leadIds?: string[]; replace?: boolean } = {},
  ) => {
    const out: { leadId: string; fingerprint: string; recipient: EvaluatedRecipient }[] = [];
    const counts = { remaining: 0, approvedKept: 0, existing: 0 };
    if (campaign.status !== 'draft') return { eligible: out, problem: 'campaign_archived' as const, ...counts };
    const ctx = await loadContext(tx, campaign);
    if (!ctx.settings.ai) return { eligible: out, problem: 'ai_not_enabled' as const, ...counts };
    const personal = ctx.settings.writing !== undefined;
    const evaluated = await evaluate(tx, ctx, options.leadIds ? { leadIds: options.leadIds } : {});
    const tasks = await latestCampaignDraftTasks(tx, workspaceId, campaign.id);
    const legacyDone = personal ? new Set<string>() : await aiDraftedLeadIds(tx, workspaceId, campaign.id, step);
    for (const r of evaluated) {
      if (r.eligibility.status === 'blocked') continue;
      const index = r.steps.findIndex((x) => x.step === step);
      const s = r.steps[index];
      if (!s) continue;
      const open = tasks.get(`${r.row.leadId}|${step}`);
      if (open === 'queued' || open === 'running' || open === 'submitted' || open === 'unknown') continue;
      if (personal) {
        if (s.state === 'approved') {
          counts.approvedKept += 1;
          continue;
        }
        if (s.edited && !options.replace) {
          counts.existing += 1;
          continue;
        }
        if (index > 0 && !r.steps[index - 1]?.edited) continue;
      } else if (legacyDone.has(r.row.leadId)) continue;
      counts.remaining += 1;
      if (out.length < BATCH_LIMIT) out.push({ leadId: r.row.leadId, fingerprint: s.fingerprint, recipient: r });
    }
    return { eligible: out, problem: null, ...counts };
  };
  /** The provider input of each person in a batch, and one digest over all of them for the person to confirm. */
  const batchInputs = async (
    tx: Transaction,
    workspaceId: string,
    campaign: CampaignRow,
    step: SequenceStep,
    eligible: { leadId: string; recipient: EvaluatedRecipient }[],
  ) => {
    const inputs = new Map<string, DraftInput>();
    const ctx = eligible.length > 0 ? await loadContext(tx, campaign) : null;
    for (const e of ctx ? eligible : []) {
      const built = ctx ? await draftInputFor(tx, ctx, e.recipient, { workspaceId, step }) : null;
      if (built?.ok) inputs.set(e.leadId, built.value);
    }
    const fingerprint = inputDigestOf(step, [...inputs].map(([leadId, i]) => [leadId, i.previewFingerprint]).sort());
    return { inputs, fingerprint };
  };
  const batchQuery = (q: Record<string, string | undefined>) => ({
    leadIds: q.leadIds
      ? q.leadIds
          .split(',')
          .filter((x) => /^[0-9a-f-]{36}$/i.test(x))
          .slice(0, 1000)
      : undefined,
    replace: q.replace === '1',
  });

  app.get<{ Params: BatchParams; Querystring: { step: SequenceStep; leadIds?: string; replace?: string } }>(
    `${ws}/campaigns/:campaignId/ai-batch`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 64 * 1024,
      schema: {
        params: params('workspaceId', 'campaignId'),
        querystring: stepQuery,
        response: { 200: json(batchPreview), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await getCampaign(tx, access.workspaceId, request.params.campaignId);
        if (!campaign) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
        const payers = payerOptions(await payerContext(tx, ai, access));
        const { eligible, problem, remaining, approvedKept, existing } = await eligibleFor(
          tx,
          access.workspaceId,
          campaign,
          request.query.step,
          batchQuery(request.query),
        );
        const reason = problem
          ? problem === 'ai_not_enabled'
            ? 'AI writing help is off for this campaign. Turn it on under “Writing help and research”.'
            : 'The campaign is archived.'
          : !can(access.role, 'ai.generate')
            ? 'Your role cannot ask for AI drafts.'
            : eligible.length === 0
              ? `Everyone in this campaign already has an AI draft of the ${STEP_LABELS[request.query.step].toLowerCase()} or cannot receive one.`
              : !payers.some((p) => p.available)
                ? (payers.find((p) => p.reason)?.reason ?? 'No way to pay for AI drafts is available.')
                : null;
        return {
          step: request.query.step,
          available: reason === null,
          reason,
          eligible: eligible.length,
          limit: BATCH_LIMIT,
          payers,
          fingerprint: (await batchInputs(tx, access.workspaceId, campaign, request.query.step, eligible)).fingerprint,
          remaining,
          approvedKept,
          existing,
        };
      }),
  );

  app.post<{ Params: BatchParams }>(
    `${ws}/campaigns/:campaignId/ai-batch`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 64 * 1024,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        params: params('workspaceId', 'campaignId'),
        body: jsonInput(batchRequest),
        response: { 202: json(batchResult), ...errors },
      },
    },
    async (request, reply) => {
      const input = batchRequest.parse(request.body);
      const result = await tools.inWorkspace(request, request.params.workspaceId, 'ai.generate', async (tx, access) => {
        const campaign = await getCampaign(tx, access.workspaceId, request.params.campaignId, { lock: true });
        if (!campaign) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
        const payer = payerOptions(await payerContext(tx, ai, access)).find((p) => p.payer === input.payer);
        if (!payer?.available)
          throw new AppError('payer_unavailable', payer?.reason ?? 'That way to pay is not available.', 409);
        const { eligible } = await eligibleFor(tx, access.workspaceId, campaign, input.step, {
          leadIds: input.leadIds,
          replace: input.replace === true,
        });
        if (eligible.length !== input.expectedCount)
          throw new AppError(
            'stale_batch',
            `The batch changed: ${String(eligible.length)} people can get a draft now, not ${String(input.expectedCount)}. Nothing was requested; check the count again.`,
            409,
          );
        const reviewed = await batchInputs(tx, access.workspaceId, campaign, input.step, eligible);
        if (reviewed.fingerprint !== input.fingerprint)
          throw new AppError(
            'stale_batch',
            'The information to be sent changed after you reviewed the batch. Nothing was requested; review it again.',
            409,
          );
        if (payer.balance !== null && payer.balance < eligible.length)
          throw new AppError(
            'no_units',
            `This batch needs ${String(eligible.length)} units and ${String(payer.balance)} are left. Nothing was requested.`,
            409,
          );
        const taskIds: string[] = [];
        let units = 0;
        for (const [i, e] of eligible.entries()) {
          const confirmed = reviewed.inputs.get(e.leadId);
          if (!confirmed) throw new Error('batch input missing');
          const made = await insertAiTask(tx, {
            workspaceId: access.workspaceId,
            kind: 'draft',
            payer: input.payer,
            provider: payer.provider,
            model: payer.model,
            operationKey: `${input.operationKey.slice(0, 100)}_${String(i)}`,
            campaignId: campaign.id,
            leadId: e.leadId,
            step: input.step,
            baseFingerprint: e.fingerprint,
            inputDigest: confirmed.inputDigest,
            units: requiresUnits(input.payer) ? 1 : 0,
            regenerate: input.replace === true,
            requestedBy: access.userId,
          });
          if (!made.created) continue;
          // Every unit and its budget are reserved in this one transaction; any refusal requests nothing at all.
          if (requiresUnits(input.payer)) {
            await reserveHosted(tx, ai, {
              workspaceId: access.workspaceId,
              userId: access.userId,
              taskId: made.id,
              payer: input.payer,
            });
            units += 1;
          }
          await enqueueAiTask(tx, boss, { workspaceId: access.workspaceId, taskId: made.id });
          taskIds.push(made.id);
        }
        if (taskIds.length > 0)
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor(request),
            action: 'draft.generation_requested',
            reason: activityReason.draftGenerationRequested(
              `${STEP_LABELS[input.step].toLowerCase()} for ${String(taskIds.length)} people`,
              AI_PAYER_TEXT[input.payer].label.toLowerCase(),
            ),
            subjectType: 'campaign',
            subjectId: campaign.id,
            subjectLabel: campaign.name.slice(0, 200),
            correlationId: request.id,
          });
        return { created: taskIds.length, unitsReserved: units, taskIds };
      });
      return reply.status(202).send(result);
    },
  );
}
