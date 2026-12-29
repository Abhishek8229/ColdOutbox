import { z } from 'zod';
import {
  API_PREFIX,
  errorBody,
  restoreReleaseRequest,
  restoreReleaseResult,
  restoreReviewView,
  type RestoreHeldStep,
  type RestoreReleaseResult,
} from '@coldoutbox/contracts';
import {
  ELIGIBILITY_TEXT,
  STEP_LABELS,
  activityReason,
  followUpDueAt,
  gradualDailyLimit,
  nextSendTime,
  plannedSteps,
  stepBlockingReasons,
  type SequenceStep,
} from '@coldoutbox/core';
import {
  armIntent,
  claimOutreach,
  claimedElsewhere,
  evaluate,
  followUpSyncProblem,
  getCampaign,
  getIntent,
  getSendingState,
  leadIntents,
  leadsOfIntents,
  linkLeadsToActivity,
  loadContext,
  lockCampaignForDispatch,
  lockReservations,
  mailboxForSending,
  mailboxSyncFreshness,
  mayHaveBeenSubmitted,
  placeMessage,
  possibleSentCopy,
  recordActivity,
  releaseRestoreHeld,
  repliedInCampaign,
  restoreHeldLeads,
  type CampaignRow,
  type IntentRow,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import { sendingExplanation, type OutboundMode } from './campaign-routes.ts';
import { sendingOff } from './sending-routes.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';

/**
 * Follow-ups a restore from a backup put on hold (reason 'restored_from_backup'). Nothing releases them
 * automatically. A person reviews them here and releases only those with evidence that they never went out:
 * the previous step is confirmed sent, mailbox sync has caught up since the restore with complete history
 * covering everything since that step, and the synced mail holds no message that could be the follow-up.
 * Anything else stays held, with the reason. A released step keeps its approved text and waits its delay after
 * the previous step; the worker repeats every check before it goes out. A held initial email has no earlier
 * conversation to check it against, so it is never released.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };
const params = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, campaignId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'campaignId'],
};
type Params = { workspaceId: string; campaignId: string };

const PEOPLE_PER_PAGE = 50;
const ORDER: readonly SequenceStep[] = ['initial', 'follow_up_1', 'follow_up_2'];

interface Settings {
  outbound: OutboundMode;
  /** How far back mailbox sync reads; evidence older than this may be incomplete. */
  lookbackDays: number;
}

interface StepPlan {
  view: RestoreHeldStep;
  intent: IntentRow;
  /** When it may go (its delay after the confirmed previous step); null waits for the previous step. */
  notBefore: number | null;
}

/** The same steps restore-release.ts selects: held, or a never handed over follow-up marked uncertain. */
const restoreHeld = (i: IntentRow) =>
  i.reason === 'restored_from_backup' &&
  !i.submittedAt &&
  (i.status === 'held' || (i.status === 'unknown' && i.step !== 'initial'));

async function campaignOf(tx: Transaction, workspaceId: string, campaignId: string): Promise<CampaignRow> {
  const campaign = await getCampaign(tx, workspaceId, campaignId);
  if (!campaign) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
  return campaign;
}

/** Every restore-held step of these people, decided now. With `lock`, their held rows are locked. */
async function review(
  tx: Transaction,
  campaign: CampaignRow,
  leadIds: string[],
  options: Settings & { lock: boolean; now: number },
) {
  const { workspaceId, id: campaignId } = campaign;
  const { now } = options;
  const ctx = await loadContext(tx, campaign);
  const state = await getSendingState(tx, workspaceId);
  const everyone: string[] = [];
  if (campaign.status !== 'draft') everyone.push('The campaign is archived.');
  if (campaign.runState !== 'running')
    everyone.push('The campaign is not running. Releasing never resumes or restarts a campaign.');
  if (state.stoppedAt) everyone.push('Sending is stopped for the workspace. Resume sending first.');
  if (options.outbound === 'off') everyone.push(sendingExplanation(options.outbound));
  const evaluated = new Map(
    (leadIds.length ? await evaluate(tx, ctx, { leadIds, only: true }) : []).map((r) => [r.row.leadId, r]),
  );
  const planned = plannedSteps(ctx.settings);
  // One look per mailbox: can its Sent folder be trusted now, and when was it last read?
  const mailboxes = new Map<string, { problem: string | null; readAt: number }>();
  const sentFolder = async (mailboxId: string) => {
    const known = mailboxes.get(mailboxId);
    if (known) return known;
    const mailbox = await mailboxForSending(tx, workspaceId, mailboxId);
    const sync = await mailboxSyncFreshness(tx, workspaceId, mailboxId);
    const unread = followUpSyncProblem(sync, now);
    const read = {
      problem:
        mailbox?.status !== 'connected'
          ? 'The sending mailbox is not connected, so its Sent folder cannot be checked.'
          : unread?.kind === 'wait'
            ? 'The mailbox has not been refreshed cleanly in the last ten minutes. Wait for sync, then review again.'
            : unread
              ? 'The mailbox history is incomplete, so a sent copy could be missing.'
              : null,
      readAt: sync?.lastSuccessAt?.getTime() ?? 0,
    };
    mailboxes.set(mailboxId, read);
    return read;
  };

  const plans: StepPlan[] = [];
  for (const leadId of leadIds) {
    const all = await leadIntents(tx, workspaceId, campaignId, leadId);
    const held = all.filter(restoreHeld);
    if (options.lock) for (const i of held) Object.assign(i, await getIntent(tx, workspaceId, i.id, { lock: true }));
    const r = evaluated.get(leadId);
    const person: string[] = [...everyone];
    if (!r) person.push('The person is no longer in this campaign’s audience.');
    else {
      if (r.eligibility.status === 'blocked')
        for (const x of r.eligibility.reasons)
          person.push(`${ELIGIBILITY_TEXT[x].label}: ${ELIGIBILITY_TEXT[x].explanation}`);
      if (await repliedInCampaign(tx, workspaceId, campaignId, leadId))
        person.push('The person replied in this campaign.');
    }
    const releasable = new Set<string>();
    for (const intent of held.filter(restoreHeld)) {
      const step = intent.step;
      if (!step) continue;
      const why = [...person];
      if (!planned.includes(step)) why.push(`The campaign no longer sends a ${STEP_LABELS[step].toLowerCase()}.`);
      if (r && r.eligibility.status !== 'blocked')
        for (const x of stepBlockingReasons(r.eligibility.reasons, step))
          why.push(`${ELIGIBILITY_TEXT[x].label}: ${ELIGIBILITY_TEXT[x].explanation}`);
      if (r && r.sender?.id !== intent.mailboxId)
        why.push('The original mailbox is no longer this person’s sender in the campaign.');
      if ((await claimedElsewhere(tx, workspaceId, campaignId, [intent.emailHash])).size > 0)
        why.push('Another campaign is writing to this person now.');
      if (intent.submittedAt || intent.providerMessageId || (await mayHaveBeenSubmitted(tx, workspaceId, intent.id)))
        why.push('A submission of this message was recorded, so the provider may already have taken it.');

      let needs: string | null = null;
      let notBefore: number | null = null;
      let previous = all.find((i) => i.step === ORDER[ORDER.indexOf(step) - 1]);
      // Read again under a lock: if mailbox sync confirms it now, it then sees this step waiting, or this
      // sees it sent.
      if (options.lock && previous?.status === 'accepted')
        previous = (await getIntent(tx, workspaceId, previous.id, { lock: true })) ?? previous;
      // The newest step confirmed sent: a sent copy of this one can only be later than it.
      const anchor = all
        .filter((i) => i.step && ORDER.indexOf(i.step) < ORDER.indexOf(step))
        .map((i) => (i.id === previous?.id ? previous : i))
        .filter((i) => i.status === 'sent' && i.sentAt)
        .at(-1);
      if (step === 'initial')
        why.push(
          'A restored backup holds no conversation to check an initial email against, so it stays held for good.',
        );
      else if (!previous) why.push('The previous step is missing, so this follow-up cannot go out.');
      else if (previous.status === 'sent') {
        if (!previous.providerThreadId || !previous.internetMessageId || !previous.conversationId)
          why.push('The previous step has no confirmed conversation to check or to continue.');
      } else if (restoreHeld(previous) && releasable.has(previous.id)) needs = previous.id;
      else if (previous.status === 'unknown')
        why.push('The previous step’s outcome is uncertain. Check the Sent folder and record it first.');
      else if (!['waiting', 'scheduled', 'submitting', 'accepted'].includes(previous.status))
        why.push('The previous step was not sent, so this follow-up cannot go out.');

      if (step !== 'initial') {
        const folder = await sentFolder(intent.mailboxId);
        if (folder.problem) why.push(folder.problem);
        // The hold was written by the restore: only a refresh after it can have read what was sent since.
        else if (folder.readAt <= Date.parse(intent.updatedAt))
          why.push('The mailbox has not been refreshed since the restore. Wait for sync, then review again.');
        if (!anchor?.sentAt) why.push('No earlier step is confirmed in the Sent folder yet.');
        else if (Date.parse(anchor.sentAt) < now - options.lookbackDays * 86_400_000)
          why.push(
            `The previous step is older than the ${String(options.lookbackDays)} days mailbox sync reads, so a sent copy could be missed.`,
          );
        else if (
          await possibleSentCopy(tx, workspaceId, {
            intentId: intent.id,
            mailboxId: intent.mailboxId,
            leadId,
            recipientEmail: intent.recipientEmail,
            conversationId: anchor.conversationId,
            providerThreadId: anchor.providerThreadId,
            since: anchor.sentAt,
          })
        )
          why.push('The mailbox shows a later message to this person that may be this follow-up. It stays held.');
      }
      if (why.length === 0 && previous?.status === 'sent' && previous.sentAt) {
        const due = followUpDueAt(ctx.settings, step, Date.parse(previous.sentAt));
        if (due === null) why.push('The campaign’s schedule ends before this follow-up would be due.');
        else notBefore = Math.max(now, due);
      }
      if (why.length === 0) releasable.add(intent.id);
      plans.push({
        intent,
        notBefore,
        view: {
          intentId: intent.id,
          leadId,
          recipientEmail: intent.recipientEmail,
          senderEmail: intent.senderEmail,
          step,
          label: STEP_LABELS[step],
          releasable: why.length === 0,
          reasons: why,
          needs,
        },
      });
    }
  }
  return { ctx, plans };
}

export function registerRestoreReleaseRoutes(app: ApiApp, deps: { tools: SessionTools } & Settings): void {
  const { tools, ...settings } = deps;
  const path = `${API_PREFIX}/workspaces/:workspaceId/campaigns/:campaignId/sending/restore-release`;

  app.get<{ Params: Params; Querystring: { page?: string } }>(
    path,
    {
      preHandler: tools.requireSession,
      schema: {
        params,
        querystring: { type: 'object', properties: { page: { type: 'string', pattern: '^[1-9][0-9]{0,5}$' } } },
        response: { 200: json(restoreReviewView), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'sending.resume', async (tx, access) => {
        const campaign = await campaignOf(tx, access.workspaceId, request.params.campaignId);
        const page = Number(request.query.page ?? '1');
        const { leadIds, total } = await restoreHeldLeads(tx, access.workspaceId, campaign.id, {
          limit: PEOPLE_PER_PAGE,
          offset: (page - 1) * PEOPLE_PER_PAGE,
        });
        const { plans } = await review(tx, campaign, leadIds, { ...settings, lock: false, now: Date.now() });
        return {
          steps: plans.map((p) => p.view),
          people: total,
          page,
          pageCount: Math.max(1, Math.ceil(total / PEOPLE_PER_PAGE)),
        };
      }),
  );

  app.post<{ Params: Params }>(
    path,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params,
        body: jsonInput(restoreReleaseRequest),
        response: { 200: json(restoreReleaseResult), ...errors },
      },
    },
    async (request) => {
      const input = restoreReleaseRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.resume', async (tx, access) => {
        if (settings.outbound === 'off') throw sendingOff();
        const result = await release(tx, access, request.params.campaignId, [...new Set(input.intentIds)], settings);
        if (result.leads.length > 0) {
          const eventId = await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: request.auth?.session.displayName ?? 'Member',
            action: 'campaign.restore_released',
            reason: activityReason.restoreReleased(result.released.length),
            subjectType: 'campaign',
            subjectId: result.campaign.id,
            subjectLabel: result.campaign.name.slice(0, 200),
            correlationId: request.id,
          });
          await linkLeadsToActivity(tx, access.workspaceId, eventId, result.leads);
        }
        return { released: result.released, already: result.already };
      });
    },
  );
}

/** All or nothing: every chosen step still held must pass the review again, decided under the locks. */
async function release(
  tx: Transaction,
  access: WorkspaceAccess,
  campaignId: string,
  requested: string[],
  settings: Settings,
) {
  const workspaceId = access.workspaceId;
  const now = Date.now();
  // The worker's own order: its reservation lock, the workspace stop, then the rows. Two releases, and a release
  // and a dispatch, are decided one after the other.
  await lockReservations(tx, workspaceId);
  await getSendingState(tx, workspaceId, 'share');
  await lockCampaignForDispatch(tx, workspaceId, campaignId);
  const campaign = await campaignOf(tx, workspaceId, campaignId);
  const owners = await leadsOfIntents(tx, workspaceId, campaignId, requested);
  if (owners.size !== requested.length)
    throw new AppError('message_not_found', 'A chosen message does not belong to this campaign.', 404);
  const leadIds = [...new Set(owners.values())].sort();
  const { ctx, plans } = await review(tx, campaign, leadIds, { ...settings, lock: true, now });
  const byId = new Map(plans.map((p) => [p.intent.id, p]));
  const already = requested.filter((id) => !byId.has(id));
  const wanted = new Set(requested.filter((id) => byId.has(id)));
  for (const id of wanted) {
    const view = byId.get(id)?.view;
    if (!view) continue;
    const refuse = (why: string) =>
      new AppError('not_releasable', `${view.recipientEmail}, ${view.label}: ${why} Nothing was released.`, 409);
    if (!view.releasable) throw refuse(view.reasons[0] ?? 'It cannot be released now.');
    if (view.needs && !wanted.has(view.needs)) throw refuse('Release the step before it too.');
  }
  const released: RestoreReleaseResult['released'] = [];
  const leads = new Set<string>();
  // In step order per person, as reviewed.
  for (const { intent, notBefore, view } of plans) {
    if (!wanted.has(intent.id) || !intent.leadId) continue;
    if (!(await claimOutreach(tx, { workspaceId, emailHash: intent.emailHash, campaignId, leadId: intent.leadId })))
      throw new AppError(
        'not_releasable',
        `${view.recipientEmail}: another campaign is writing to this person now. Nothing was released.`,
        409,
      );
    let due: number | null = null;
    let pending = false;
    if (notBefore !== null) {
      if (ctx.settings.pacing) {
        const placed = await placeMessage(tx, {
          workspaceId,
          campaignId,
          intentId: intent.id,
          mailboxId: intent.mailboxId,
          settings: ctx.settings,
          notBefore,
          campaignAllowance: gradualDailyLimit(
            ctx.settings,
            campaign.launchedAt ? Date.parse(campaign.launchedAt) : now,
            campaign.gradualFrozenAt ? Date.parse(campaign.gradualFrozenAt) : null,
            now,
          ),
        });
        due = placed?.at ?? null;
        pending = placed?.pending ?? false;
      } else due = nextSendTime(ctx.settings, notBefore);
      if (due === null) throw new AppError('not_releasable', 'The campaign’s schedule has ended.', 409);
    }
    const status = due === null ? 'waiting' : 'scheduled';
    const dueAt = due === null ? null : new Date(due);
    const written = await releaseRestoreHeld(tx, workspaceId, intent.id, {
      status,
      dueAt,
      reason: pending ? 'replan_pending' : null,
    });
    if (!written) {
      already.push(intent.id);
      continue;
    }
    if (dueAt) await armIntent(tx, workspaceId, intent.id, dueAt);
    released.push({ intentId: intent.id, status, dueAt: dueAt ? dueAt.toISOString() : null });
    leads.add(intent.leadId);
  }
  return { campaign, released, already, leads: [...leads] };
}
