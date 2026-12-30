import { z } from 'zod';
import {
  API_PREFIX,
  errorBody,
  outreachResumeRequest,
  outreachResumeResult,
  outreachResumeView,
  type OutreachResumeResult,
  type OutreachResumeView,
  type ResumableCampaign,
  type ResumableStep,
} from '@coldoutbox/contracts';
import {
  ELIGIBILITY_TEXT,
  STEP_LABELS,
  activityReason,
  followUpDueAt,
  gradualDailyLimit,
  nextSendTime,
  plannedSteps,
  type EligibilityReason,
  type SequenceStep,
} from '@coldoutbox/core';
import {
  armIntent,
  campaignContacts,
  claimOutreach,
  claimedElsewhere,
  deletedSteps,
  evaluate,
  getCampaign,
  getIntent,
  getSendingState,
  heldComposeEmails,
  insertReplacement,
  leadForResume,
  leadIntents,
  linkLeadsToActivity,
  loadContext,
  lockCampaignForDispatch,
  placeMessage,
  recordActivity,
  repliedInCampaign,
  replacementsOf,
  type CampaignContext,
  type CampaignRow,
  type DeletedStep,
  type EvaluatedRecipient,
  type IntentRow,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import { sendingExplanation, type OutboundMode } from './campaign-routes.ts';
import { sendingOff } from './sending-routes.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';

/**
 * Optional outreach resumption after a lead is restored from the Recycle Bin (restoring alone resumes
 * nothing). The review lists, per campaign, the steps deleting the lead cancelled and whether each can
 * go out again now, with the same checks as launch: a running campaign, no emergency stop, the person
 * still eligible (do-not-contact, bounces, holds, permission), no reply, the original mailbox, a current
 * approval and a place in the schedule. Only steps the person chooses are resumed, each as a new intent
 * linked to the cancelled one; nothing that reached the provider is ever resumed, and the worker repeats
 * every check before dispatch. Paused, stopped or finished campaigns are never resumed by this.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };
const params = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, leadId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'leadId'],
};
type Params = { workspaceId: string; leadId: string };

const RUN_TEXT: Record<CampaignRow['runState'], string> = {
  not_launched: 'Not launched',
  running: 'Running',
  paused: 'Paused',
  cancelled: 'Stopped',
  completed: 'Completed',
};

const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);
const previousOf = (step: SequenceStep): SequenceStep | null =>
  step === 'follow_up_2' ? 'follow_up_1' : step === 'follow_up_1' ? 'initial' : null;

/** The dispatcher's own rule: these reasons do not stop a message of a launched sequence. */
const blocking = (reasons: EligibilityReason[], step: SequenceStep) =>
  reasons.filter(
    (r) =>
      r !== 'other_campaign' && r !== 'possible_duplicate' && !(step !== 'initial' && r === 'existing_conversation'),
  );

interface StepPlan {
  view: ResumableStep;
  original: DeletedStep;
  /** Waits for its previous step (resumed with it, or awaiting confirmation) instead of a time of its own. */
  waits: boolean;
  /** The earliest the step may go out (a follow-up's eligible time), before placing it in the schedule. */
  notBefore: number | null;
  subject: string;
  body: string;
  fingerprint: string;
}

interface CampaignPlan {
  view: ResumableCampaign;
  campaign: CampaignRow;
  ctx: CampaignContext;
  steps: StepPlan[];
}

/** When the step could go out from `notBefore`: the same placement launch and follow-ups use. */
async function earliest(
  tx: Transaction,
  ctx: CampaignContext,
  campaign: CampaignRow,
  original: DeletedStep,
  notBefore: number,
  now: number,
): Promise<{ at: number; pending: boolean } | null> {
  if (!ctx.settings.pacing) {
    const at = nextSendTime(ctx.settings, notBefore);
    return at === null ? null : { at, pending: false };
  }
  return placeMessage(tx, {
    workspaceId: campaign.workspaceId,
    campaignId: campaign.id,
    intentId: original.intentId,
    mailboxId: original.mailboxId,
    settings: ctx.settings,
    notBefore,
    campaignAllowance: gradualDailyLimit(
      ctx.settings,
      campaign.launchedAt ? Date.parse(campaign.launchedAt) : now,
      campaign.gradualFrozenAt ? Date.parse(campaign.gradualFrozenAt) : null,
      now,
    ),
  });
}

/** Everything the review shows, decided now. With `lock`, the lead and its cancelled steps are locked. */
async function review(
  tx: Transaction,
  workspaceId: string,
  leadId: string,
  options: { lock: boolean; now: number; outbound: OutboundMode },
): Promise<{ view: OutreachResumeView; plans: CampaignPlan[] }> {
  const lead = await leadForResume(tx, workspaceId, leadId, options.lock);
  if (!lead) throw new AppError('lead_not_found', 'This lead does not exist in this workspace.', 404);
  const cancelled = await deletedSteps(tx, workspaceId, leadId, { lock: options.lock });
  const campaignIds = [...new Set(cancelled.map((s) => s.campaignId))].sort();
  const contacts = await campaignContacts(tx, workspaceId, leadId, campaignIds);
  const state = await getSendingState(tx, workspaceId);
  const plans: CampaignPlan[] = [];
  for (const campaignId of campaignIds) {
    // Shared, like the worker's own campaign lock before handing a message over: pause, stop and edits wait for
    // this, while a dispatch holding the same shared lock is not blocked by it (no lock-order cycle).
    if (options.lock) await lockCampaignForDispatch(tx, workspaceId, campaignId);
    const campaign = await getCampaign(tx, workspaceId, campaignId);
    if (!campaign) continue;
    const ctx = await loadContext(tx, campaign);
    const own = cancelled.filter((s) => s.campaignId === campaignId);
    const mailbox = own[0];
    if (!mailbox) continue;
    const reasons: string[] = [];
    if (lead.deleted) reasons.push('The lead is still in the Recycle Bin. Restore it first.');
    if (campaign.status !== 'draft') reasons.push('The campaign is archived.');
    if (campaign.runState === 'paused')
      reasons.push('The campaign is paused. Resuming this person never resumes the campaign: resume it first.');
    else if (campaign.runState === 'cancelled') reasons.push('The campaign was stopped. It is never restarted.');
    else if (campaign.runState === 'completed') reasons.push('The campaign has finished. It is never restarted.');
    else if (campaign.runState === 'not_launched') reasons.push('The campaign was never launched.');
    if (state.stoppedAt) reasons.push('Sending is stopped for the whole workspace (emergency stop).');
    if (options.outbound === 'off') reasons.push(sendingExplanation(options.outbound));
    const [r]: (EvaluatedRecipient | undefined)[] = await evaluate(tx, ctx, { leadIds: [leadId], only: true });
    if (!r) reasons.push('The person is no longer in this campaign’s audience.');
    else {
      // Do-not-contact (an opt-out, a permanent bounce), earlier refusals and an archived lead all block.
      if (r.eligibility.status === 'blocked')
        for (const x of r.eligibility.reasons)
          if (x === 'archived') {
            if (!lead.deleted) reasons.push('The lead is archived. Unarchive it first.');
          } else reasons.push(`${ELIGIBILITY_TEXT[x].label}: ${ELIGIBILITY_TEXT[x].explanation}`);
      // The message stays with the mailbox it was planned for; it never moves to another one.
      if (r.sender?.id !== mailbox.mailboxId)
        reasons.push(
          `The original mailbox (${mailbox.senderEmail}) is no longer this person’s sender in the campaign. A message never moves to another mailbox.`,
        );
      if ((await claimedElsewhere(tx, workspaceId, campaignId, [mailbox.emailHash])).size > 0)
        reasons.push('Another campaign is writing to this person now.');
      if (await repliedInCampaign(tx, workspaceId, campaignId, leadId))
        reasons.push('The person replied in this campaign. Remaining steps stay cancelled.');
    }
    const current = await leadIntents(tx, workspaceId, campaignId, leadId);
    const byStep = new Map<SequenceStep, IntentRow>(current.flatMap((i) => (i.step ? [[i.step, i]] : [])));
    const planned = plannedSteps(ctx.settings);
    const steps: StepPlan[] = [];
    for (const original of own) {
      const why: string[] = [];
      const label = STEP_LABELS[original.step];
      if (!planned.includes(original.step)) why.push(`The campaign no longer sends a ${label.toLowerCase()}.`);
      const draft = r?.steps.find((s) => s.step === original.step);
      if (r && (!draft || draft.state !== 'approved'))
        why.push('Its draft is not approved as it stands now. Approve it again in the campaign first.');
      if (r)
        for (const x of blocking(r.eligibility.reasons, original.step))
          if (r.eligibility.status !== 'blocked' && x !== 'archived')
            why.push(`${ELIGIBILITY_TEXT[x].label}: ${ELIGIBILITY_TEXT[x].explanation}`);
      // The previous step decides when a follow-up may go: Follow-up 2 never before Follow-up 1.
      let needs: string | null = null;
      let waits = false;
      // An initial email is never planned before the time it had been planned for.
      let notBefore: number | null =
        original.step === 'initial' && original.dueAt ? Math.max(options.now, Date.parse(original.dueAt)) : options.now;
      let earliestText = '';
      const prevStep = previousOf(original.step);
      if (prevStep) {
        let prev = byStep.get(prevStep);
        // A previous step awaiting confirmation is locked and read again: if mailbox sync confirms it at this
        // moment, either it sees this replacement afterwards and schedules it, or this sees it sent.
        if (options.lock && prev?.status === 'accepted')
          prev = (await getIntent(tx, workspaceId, prev.id, { lock: true })) ?? prev;
        // "the initial email", "Follow-up 1": how the review names the step a follow-up depends on.
        const prevLabel = prevStep === 'initial' ? 'the initial email' : STEP_LABELS[prevStep];
        const days = followUpDelay(ctx, original.step);
        if (prev?.status === 'sent' && prev.sentAt) {
          const due = followUpDueAt(ctx.settings, original.step, Date.parse(prev.sentAt));
          if (due === null) why.push('The campaign’s schedule ends before this follow-up would be due.');
          notBefore = due === null ? null : Math.max(options.now, due);
        } else if (prev?.status === 'accepted') {
          waits = true;
          notBefore = null;
          earliestText = `After the sent copy of ${prevLabel} is confirmed, and ${String(days)} days after it.`;
        } else if (
          prev?.status === 'cancelled' &&
          prev.reason === 'lead_deleted' &&
          own.some((o) => o.intentId === prev.id)
        ) {
          needs = prev.id;
          waits = true;
          notBefore = null;
          earliestText = `Only together with ${prevLabel}: ${String(days)} days after it is sent.`;
        } else
          why.push(
            `${prevLabel.charAt(0).toUpperCase()}${prevLabel.slice(1)} was not sent, so this follow-up cannot go out.`,
          );
      }
      let earliestAt: string | null = null;
      if (notBefore !== null && why.length === 0 && reasons.length === 0) {
        const placed = await earliest(tx, ctx, campaign, original, notBefore, options.now);
        if (placed === null) why.push('The campaign’s schedule has ended (its end date has passed).');
        else earliestAt = new Date(placed.at).toISOString();
      }
      steps.push({
        view: {
          intentId: original.intentId,
          step: original.step,
          label,
          resumable: why.length === 0 && reasons.length === 0,
          reasons: why,
          needs,
          earliestAt,
          earliestText,
        },
        original,
        waits,
        notBefore,
        subject: draft?.subject ?? '',
        body: draft?.body ?? '',
        fingerprint: draft?.fingerprint ?? '',
      });
    }
    // A follow-up that needs a step that cannot be resumed cannot be resumed either.
    for (const s of steps)
      if (s.view.needs && !steps.find((x) => x.view.intentId === s.view.needs)?.view.resumable) {
        if (s.view.resumable) s.view.reasons.push('It needs the step before it, which cannot be resumed.');
        s.view.resumable = false;
      }
    const contact = contacts.get(campaignId);
    plans.push({
      campaign,
      ctx,
      steps,
      view: {
        campaignId,
        name: campaign.name,
        runState: campaign.runState,
        statusText: RUN_TEXT[campaign.runState],
        mailbox: { id: mailbox.mailboxId, email: mailbox.senderEmail },
        sent: contact?.sent ?? 0,
        lastContactedAt: iso(contact?.lastContactedAt ?? null),
        steps: steps.map((s) => s.view),
        reasons,
      },
    });
  }
  return {
    plans,
    view: {
      leadId,
      deleted: lead.deleted,
      campaigns: plans.map((p) => p.view),
      heldComposeEmails: await heldComposeEmails(tx, workspaceId, leadId),
    },
  };
}

function followUpDelay(ctx: CampaignContext, step: SequenceStep): number {
  return step === 'follow_up_2' ? ctx.settings.sequence.followUp2.delayDays : ctx.settings.sequence.followUp1.delayDays;
}

export function registerOutreachResumeRoutes(app: ApiApp, deps: { tools: SessionTools; outbound: OutboundMode }): void {
  const { tools, outbound } = deps;
  const path = `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/outreach-resume`;

  app.get<{ Params: Params }>(
    path,
    {
      preHandler: tools.requireSession,
      schema: { params, response: { 200: json(outreachResumeView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const { view } = await review(tx, access.workspaceId, request.params.leadId, {
          lock: false,
          now: Date.now(),
          outbound,
        });
        return view;
      }),
  );

  app.post<{ Params: Params }>(
    path,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params,
        body: jsonInput(outreachResumeRequest),
        response: { 200: json(outreachResumeResult), ...errors },
      },
    },
    async (request) => {
      const input = outreachResumeRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.launch', (tx, access) => {
        if (outbound === 'off') throw sendingOff();
        return resume(tx, request, access, request.params.leadId, [...new Set(input.intentIds)], outbound);
      });
    },
  );
}

async function resume(
  tx: Transaction,
  request: FastifyRequest,
  access: WorkspaceAccess,
  leadId: string,
  requested: string[],
  outbound: OutboundMode,
): Promise<OutreachResumeResult> {
  const workspaceId = access.workspaceId;
  const now = Date.now();
  // The lead first (a delete or restore of it waits), then its cancelled steps and their campaigns, so two
  // requests for the same person are decided one after the other and the second sees the first's result.
  const { plans } = await review(tx, workspaceId, leadId, { lock: true, now, outbound });
  const done = await replacementsOf(tx, workspaceId, requested);
  const already = requested.filter((id) => done.has(id));
  const wanted = new Set(requested.filter((id) => !done.has(id)));
  if (wanted.size === 0) return { resumed: [], already };
  const chosen = plans.flatMap((p) => p.steps.filter((s) => wanted.has(s.view.intentId)).map((s) => ({ p, s })));
  if (chosen.length !== wanted.size)
    throw new AppError(
      'not_resumable',
      'A chosen step is not a cancelled step of this person any more. Review again; nothing was resumed.',
      409,
    );
  for (const { p, s } of chosen) {
    const why = [...p.view.reasons, ...s.view.reasons];
    if (!s.view.resumable)
      throw new AppError(
        'not_resumable',
        `${p.view.name}, ${s.view.label}: ${why[0] ?? 'It cannot be resumed now.'} Nothing was resumed.`,
        409,
      );
    if (s.view.needs && !wanted.has(s.view.needs) && !done.has(s.view.needs))
      throw new AppError(
        'not_resumable',
        `${p.view.name}, ${s.view.label}: choose the step before it too. A follow-up never goes before the step it follows. Nothing was resumed.`,
        409,
      );
  }
  const resumed: OutreachResumeResult['resumed'] = [];
  for (const p of plans) {
    const mine = chosen.filter((c) => c.p === p).map((c) => c.s);
    if (mine.length === 0) continue;
    const first = mine[0]?.original;
    if (!first) continue;
    // The person's outreach claim was released when the lead was deleted; it is taken again, or refused.
    if (!(await claimOutreach(tx, { workspaceId, emailHash: first.emailHash, campaignId: p.campaign.id, leadId })))
      throw new AppError(
        'not_resumable',
        `${p.view.name}: another campaign is writing to this person now. Nothing was resumed.`,
        409,
      );
    for (const s of mine) {
      // Placed again at write time, so steps resumed together never take the same place in a mailbox's day.
      const placed =
        s.waits || s.notBefore === null ? null : await earliest(tx, p.ctx, p.campaign, s.original, s.notBefore, now);
      if (!s.waits && placed === null)
        throw new AppError(
          'not_resumable',
          `${p.view.name}, ${s.view.label}: the schedule has ended. Nothing was resumed.`,
          409,
        );
      const id = await insertReplacement(tx, workspaceId, {
        original: s.original,
        leadId,
        subject: s.subject,
        body: s.body,
        fingerprint: s.fingerprint,
        status: placed ? 'scheduled' : 'waiting',
        reason: placed?.pending ? 'replan_pending' : null,
        dueAt: placed ? new Date(placed.at) : null,
      });
      if (!id) {
        already.push(s.view.intentId);
        continue;
      }
      if (placed) await armIntent(tx, workspaceId, id, new Date(placed.at));
      resumed.push({
        intentId: s.view.intentId,
        replacementId: id,
        step: s.view.step,
        status: placed ? 'scheduled' : 'waiting',
        dueAt: placed ? new Date(placed.at).toISOString() : null,
      });
    }
    const count = resumed.filter((x) => mine.some((s) => s.view.intentId === x.intentId)).length;
    if (count > 0) {
      const eventId = await recordActivity(tx, {
        workspaceId,
        actorUserId: access.userId,
        actorName: actorName(request),
        action: 'campaign.outreach_resumed',
        reason: activityReason.outreachResumed(count),
        subjectType: 'campaign',
        subjectId: p.campaign.id,
        subjectLabel: p.campaign.name.slice(0, 200),
        correlationId: request.id,
      });
      await linkLeadsToActivity(tx, workspaceId, eventId, [leadId]);
    }
  }
  return { resumed, already };
}

const actorName = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';
