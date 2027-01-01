import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  API_PREFIX,
  campaignRun,
  campaignStatus,
  conversationOutbound,
  errorBody,
  intentPage,
  interestedRequest,
  launchRequest,
  launchResult,
  limitRequest,
  notificationList,
  observationRequest,
  placementOverview,
  placementRequest,
  queuedIntent,
  replyRequest,
  resolveRequest,
  resumePreview,
  resumeRequest,
  resumeResult,
  runActionRequest,
  scheduleLoad,
  sendingOverview,
  stopRequest,
  stopResult,
  testAddressRequest,
  type CampaignStatus,
  type ConversationOutbound,
} from '@coldoutbox/contracts';
import {
  DISPATCH_REASON_TEXT,
  INTENT_STATUS_TEXT,
  LIMIT_SCOPE_TEXT,
  OPT_OUT_FOOTER,
  PLACEMENT_FOLDER_TEXT,
  TEST_PROVIDER_TEXT,
  WORKSPACE_DAILY_CEILING,
  activityReason,
  addressKey,
  can,
  limitNotChosenText,
  mailboxesWithoutChosenLimit,
  insideWindow,
  sendingDomainInput,
  sendingDomainNotes,
  cleanNote,
  domainOf,
  followUpDueAt,
  gradualDailyLimit,
  stepBlockingReasons,
  reportingDay,
  isPersonalGoogleAddress,
  nextSendTime,
  planLaunchTimes,
  normalizeSettings,
  plannedSteps,
  replySubject,
  settingsProblems,
  sharedByDate,
  spreadDueTimes,
  todayIn,
  isValidTimeZone,
  type AuthResult,
  type BusyPoint,
  type IntentStatus,
  type PlacementFolder,
  type ActivityAction,
} from '@coldoutbox/core';
import {
  acknowledgeSafetyFailures,
  addRecipientOptOut,
  stopPendingOutreach,
  addTestAddress,
  armIntent,
  armIntents,
  assignVariantsOnce,
  claimOutreachMany,
  insertIntentRows,
  cancelOpenSteps,
  claimedElsewhere,
  emailHash,
  evaluate,
  findMailbox,
  findOptOutToken,
  fullyApproved,
  repliedOpenSteps,
  sentSteps,
  getCampaign,
  getIntent,
  getSendingState,
  heldCampaignIntents,
  holdLaterSteps,
  insertIntents,
  insertPlacementTest,
  intentByOperation,
  intentCounts,
  isSuppressed,
  isTestAddress,
  latestHandoff,
  leadAddressExists,
  leadIntents,
  launchedLeadIds,
  listIntents,
  listIntentSummaries,
  followUpTimes,
  nextPlannedDue,
  type FollowUpTimes,
  type IntentSummaryRow,
  listSenderDomains,
  hasChosenLimit,
  listMailboxOverview,
  listNotifications,
  listPlacementTests,
  listTestAddresses,
  loadContext,
  dismissNotifications,
  mailboxBusyPoints,
  mailboxForSending,
  placeMessage,
  sharedScheduleLoad,
  markIntentSent,
  readableMailboxIds,
  replyHold,
  rearmScheduled,
  reasonCounts,
  recordActivity,
  refreshSendStatistics,
  recordHandoff,
  recordObservation,
  refreshHeldIntent,
  replaceIntentText,
  unsentCampaignIntents,
  lockReservations,
  releaseClaims,
  removeTestAddress,
  replyTarget,
  reservationTotal,
  leadEmailKey,
  runningCampaignIds,
  setDbContext,
  resumeWorkspaceSending,
  setIntentState,
  setRunState,
  globalLimitsForMailboxes,
  loadGlobalLimits,
  reportingTimeZone,
  saveGlobalLimits,
  sentCount,
  stopWorkspaceSending,
  unfreezeGradual,
  useOptOutToken,
  withDbContext,
  type CampaignContext,
  type CampaignRow,
  type Database,
  type EvaluatedRecipient,
  type NewIntent,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import { asksToStop } from './opt-out-body.ts';
import type { ApiApp } from './app.ts';
import { sendingExplanation, type OutboundMode } from './campaign-routes.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * S06 routes: the emergency stop and workspace limit, campaign launch, pause,
 * resume and cancel, the list of upcoming and finished messages, resolving an
 * uncertain send, manual replies, the interested handoff, notifications,
 * manual placement tests and the public one-click opt-out.
 *
 * The API never submits mail. It writes send intents and the worker sends
 * them after repeating every check immediately before submission.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };

const idParams = (...names: string[]) => ({
  type: 'object',
  properties: Object.fromEntries(names.map((n) => [n, { type: 'string', format: 'uuid' }])),
  required: names,
});
const campaignParams = idParams('workspaceId', 'campaignId');
type CampaignParams = { workspaceId: string; campaignId: string };

const PAGE_SIZE = 50;
const actor = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';
const iso = (v: string | null | undefined): string | null => (v ? new Date(v).toISOString() : null);

export const sendingOff = () =>
  new AppError(
    'sending_off',
    'Sending is turned off on this server (OUTBOUND_SENDING=off). Nothing can be launched or sent. The operator turns it on with OUTBOUND_SENDING=live.',
    409,
  );
/** People written per batch during a launch; the emergency stop is checked between batches. */
const LAUNCH_BATCH = 500;
const stoppedDuringLaunch = () =>
  new AppError(
    'sending_stopped',
    'The emergency stop was pressed while this campaign was launching. Nothing was launched.',
    409,
  );
const stopped = () =>
  new AppError(
    'workspace_stopped',
    'The emergency stop is on for this workspace. Resume sending first; nothing new leaves while it is on.',
    409,
  );

export function reasonText(reason: string | null): string | null {
  if (!reason) return null;
  if (reason in DISPATCH_REASON_TEXT) return DISPATCH_REASON_TEXT[reason as keyof typeof DISPATCH_REASON_TEXT];
  if (reason.startsWith('limit_')) {
    const text = (LIMIT_SCOPE_TEXT as Record<string, string | undefined>)[reason.slice(6)];
    return `${text ?? 'A limit was reached.'} It goes out at the next allowed time.`;
  }
  if (reason === 'spacing') return 'Spaced out from the mailbox’s previous message.';
  if (reason === 'replan_pending')
    return 'Part of a long backlog after a delay: its new time is planned at this opening, in its original order.';
  if (reason === 'replanned')
    return 'Re-planned after a delay (for example the server was down), so the backlog is spread out instead of sent at once.';
  if (reason === 'waiting_for_sync') return 'Waiting for the mailbox to be refreshed, so replies are seen first.';
  if (reason === 'waiting_for_sent_folder') return 'Waiting for the previous step to appear in the Sent folder.';
  if (reason === 'no_outcome_recorded')
    return 'The worker stopped before the provider’s answer was recorded. It is never resent automatically.';
  return `Provider answer: ${reason.replace(/_/g, ' ')}.`;
}

const activity = (
  tx: Transaction,
  request: FastifyRequest,
  access: WorkspaceAccess,
  action: ActivityAction,
  reason: string,
  subject: { type: 'campaign' | 'workspace' | 'conversation' | 'mailbox'; id: string; label: string },
) =>
  recordActivity(tx, {
    workspaceId: access.workspaceId,
    actorUserId: access.userId,
    actorName: actor(request),
    action,
    reason,
    subjectType: subject.type,
    subjectId: subject.id,
    subjectLabel: subject.label.slice(0, 200),
    correlationId: request.id,
  });

function toIntentRow(i: Omit<IntentSummaryRow, 'leadName'> & { leadName?: string | null }, times: FollowUpTimes) {
  const corrected = times.get(i.id);
  return {
    id: i.id,
    kind: i.kind,
    step: i.step,
    status: i.status,
    statusLabel: INTENT_STATUS_TEXT[i.status],
    reason: i.reason,
    reasonText: reasonText(i.reason),
    recipient: i.recipientEmail,
    leadId: i.leadId,
    leadName: i.leadName ?? null,
    sender: i.senderEmail,
    subject: i.subject,
    dueAt: i.status !== 'scheduled' ? null : corrected === undefined ? i.dueAt : corrected,
    dueEstimated: i.status === 'scheduled' && typeof corrected === 'string',
    submittedAt: i.submittedAt,
    acceptedAt: i.acceptedAt,
    sentAt: i.sentAt,
    attempts: i.attempts,
    simulated: i.simulated,
  };
}

// ---------------------------------------------------------------------------
// Launch plan: who would be launched now, and why not everyone
// ---------------------------------------------------------------------------

interface LaunchPlan {
  ready: EvaluatedRecipient[];
  /**
   * Held steps to put back, and unsent ones still on their way that carry a superseded version.
   * `notBefore` is null while the previous step is not sent: the step waits.
   */
  refreshable: {
    intent: Awaited<ReturnType<typeof unsentCampaignIntents>>[number];
    sender: NonNullable<EvaluatedRecipient['sender']>;
    subject: string;
    body: string;
    fingerprint: string;
    notBefore: number | null;
  }[];
  /** How many messages a launch would queue or put back, and a digest of exactly which ones. */
  messages: number;
  digest: string;
  alreadyLaunched: number;
  claimedElsewhere: number;
  blockers: string[];
  notes: string[];
}

async function launchPlan(
  tx: Transaction,
  ctx: CampaignContext,
  outbound: OutboundMode,
  stoppedNow: boolean,
): Promise<LaunchPlan> {
  const c = ctx.campaign;
  const evaluated = await evaluate(tx, ctx);
  const blockers: string[] = [];
  const notes: string[] = [];
  if (outbound === 'off') blockers.push(sendingExplanation(outbound));
  if (stoppedNow) blockers.push('The emergency stop is on for this workspace.');
  if (c.status !== 'draft') blockers.push('The campaign is archived.');
  if (c.runState === 'cancelled')
    blockers.push('The campaign’s sending was cancelled. Create a new campaign to write again.');
  for (const p of settingsProblems(
    c.name,
    ctx.settings,
    c.audienceCount,
    todayIn(ctx.settings.schedule.timeZone, Date.now()),
  ))
    if (c.runState === 'not_launched' || p.section !== 'schedule' || p.field !== 'startDate') blockers.push(p.message);
  if (nextSendTime(ctx.settings, Date.now()) === null)
    blockers.push('No sending window is left before the end date. Change the schedule first.');

  const launched = await launchedLeadIds(tx, c.workspaceId, c.id);
  const candidates = evaluated.filter((r) => r.eligibility.status === 'eligible' && fullyApproved(r));
  const fresh = candidates.filter((r) => !launched.has(r.row.leadId));
  const elsewhere = await claimedElsewhere(
    tx,
    c.workspaceId,
    c.id,
    fresh.map((r) => r.row.emailHash),
  );
  const ready = fresh.filter((r) => {
    const m = r.sender;
    if (!m || m.status !== 'connected' || !m.canSend) return false;
    if (m.simulated !== (outbound === 'simulated')) return false;
    return !elsewhere.has(r.row.emailHash);
  });
  // Unsent steps whose current version is approved now: Apply approvals puts held ones back and replaces the
  // text of those still on their way with an older version, without waiting for the worker to hold them.
  const refreshable: LaunchPlan['refreshable'] = [];
  const byLead = new Map(evaluated.map((r) => [r.row.leadId, r]));
  const parked = (await unsentCampaignIntents(tx, c.workspaceId, c.id)).filter(
    (i) =>
      i.status === 'held' ||
      byLead.get(i.leadId ?? '')?.steps.find((x) => x.step === i.step)?.fingerprint !== i.fingerprint,
  );
  const followUps = parked.some((i) => i.step !== 'initial');
  const sentAt = new Map(
    (followUps ? await sentSteps(tx, c.workspaceId, c.id) : []).map((s) => [`${s.leadId}|${s.step}`, s.sentAt]),
  );
  const replied = new Set(
    (followUps ? await repliedOpenSteps(tx, c.workspaceId) : []).flatMap((x) =>
      x.campaignId === c.id ? [x.leadId] : [],
    ),
  );
  for (const i of parked) {
    const r = i.leadId ? byLead.get(i.leadId) : undefined;
    const s = r?.steps.find((x) => x.step === i.step);
    if (!r || !s || s.state !== 'approved' || r.eligibility.status === 'blocked' || replied.has(r.row.leadId)) continue;
    // Its own conversation is expected only once this sequence has sent into it.
    const underWay = s.step !== 'initial' && sentAt.has(`${r.row.leadId}|initial`);
    const blocking = underWay ? stepBlockingReasons(r.eligibility.reasons, s.step) : r.eligibility.reasons;
    if (blocking.length > 0) continue;
    const m = r.sender;
    if (!m || m.id !== i.mailboxId || m.status !== 'connected' || !m.canSend) continue;
    if (m.simulated !== (outbound === 'simulated')) continue;
    // A follow-up keeps its delay after the previous step's sent time, inside the sending windows.
    let notBefore: number | null = 0;
    if (s.step !== 'initial') {
      const previous = sentAt.get(`${r.row.leadId}|${s.step === 'follow_up_2' ? 'follow_up_1' : 'initial'}`);
      notBefore = previous ? followUpDueAt(ctx.settings, s.step, previous.getTime()) : null;
      // No window left before the end date: it stays as it is, and is never sent with the old text.
      if (previous && notBefore === null) continue;
    }
    refreshable.push({ intent: i, sender: m, subject: s.subject, body: s.body, fingerprint: s.fingerprint, notBefore });
  }
  if (outbound === 'live') {
    const boxes = [...ready.flatMap((r) => (r.sender ? [r.sender] : [])), ...refreshable.map((x) => x.sender)];
    const missing = mailboxesWithoutChosenLimit(
      [...new Map(boxes.map((m) => [m.id, m])).values()],
      (await loadGlobalLimits(tx, c.workspaceId)).entries,
    );
    if (missing.length > 0) blockers.push(limitNotChosenText(missing));
  }
  // Authentication of the domains these messages would leave from, shown where the launch is confirmed.
  const sendingFrom = new Set([
    ...fresh.flatMap((r) => (r.sender ? [r.sender.domain] : [])),
    ...refreshable.map((x) => x.sender.domain),
  ]);
  if (sendingFrom.size > 0) {
    const domains = (await listSenderDomains(tx, c.workspaceId)).filter((d) => sendingFrom.has(d.domain));
    const auth = sendingDomainNotes(domains.map(sendingDomainInput), new Date());
    notes.push(...auth.notes);
    if (outbound === 'live' && auth.unauthenticated.length > 0)
      blockers.push(
        `${auth.unauthenticated.join(', ')} ${auth.unauthenticated.length === 1 ? 'has' : 'have'} neither SPF nor DKIM set up. Receivers refuse or filter such mail; fix the records and check again before real sending.`,
      );
  }
  const noSend = fresh.filter((r) => r.sender && !r.sender.canSend).length;
  if (noSend > 0)
    notes.push(
      `${noSend.toLocaleString('en')} eligible, approved ${noSend === 1 ? 'person is' : 'people are'} assigned to a mailbox without send permission. An owner can choose Allow sending on the Mailboxes page.`,
    );
  const mismatch = fresh.filter((r) => r.sender && r.sender.simulated !== (outbound === 'simulated')).length;
  if (mismatch > 0 && outbound !== 'off')
    notes.push(
      `${mismatch.toLocaleString('en')} assigned to a mailbox that does not match this server’s sending mode.`,
    );
  if (elsewhere.size > 0)
    notes.push(
      `${elsewhere.size.toLocaleString('en')} already being contacted by another campaign. Two campaigns never write to the same person.`,
    );
  const held = evaluated.length - candidates.length;
  if (held > 0)
    notes.push(
      `${held.toLocaleString('en')} ${held === 1 ? 'person is' : 'people are'} not eligible or not fully approved and stay out. See the pre-launch checks.`,
    );

  if (ready.length === 0 && refreshable.length === 0 && blockers.length === 0)
    blockers.push(
      launched.size > 0
        ? 'Everyone eligible and approved is already launched.'
        : 'Nobody is ready yet: a person must be eligible, have every planned message approved and a mailbox with send permission.',
    );
  // Every message a launch would queue or put back, so the confirmation cannot be applied to a different set.
  const planned = [
    ...ready.flatMap((r) => r.steps.map((s) => `${r.row.leadId}|${s.step}|${s.fingerprint}`)),
    ...refreshable.map((x) => `${x.intent.leadId ?? ''}|${x.intent.step ?? ''}|${x.fingerprint}`),
  ].sort();
  return {
    ready,
    refreshable,
    messages: planned.length,
    digest: createHash('sha256').update(planned.join('\n')).digest('hex'),
    alreadyLaunched: launched.size,
    claimedElsewhere: elsewhere.size,
    blockers,
    notes,
  };
}

/**
 * The sending view. A poll skips the recipient checks: `readiness` is null and launching is not offered,
 * so its cost does not grow with the audience. Launching checks everyone again either way.
 */
async function runView(
  tx: Transaction,
  access: WorkspaceAccess,
  campaign: CampaignRow,
  outbound: OutboundMode,
  poll = false,
): Promise<CampaignStatus> {
  const state = await getSendingState(tx, access.workspaceId);
  const settings = normalizeSettings(campaign.settings);
  const plan = poll ? null : await launchPlan(tx, await loadContext(tx, campaign), outbound, state.stoppedAt !== null);
  const counts = await intentCounts(tx, access.workspaceId, { campaignId: campaign.id });
  const reasons = await reasonCounts(tx, access.workspaceId, campaign.id);
  const nextDue = await nextPlannedDue(tx, access.workspaceId, campaign.id);
  const safety = campaign.safetyEvidence as { rule?: string; failures?: number; sample?: number; at?: string } | null;
  const canLaunch = can(access.role, 'campaigns.launch');
  const r = campaign.runState;
  return {
    campaignId: campaign.id,
    revision: campaign.revision,
    runState: r,
    launchedAt: iso(campaign.launchedAt),
    pausedAt: iso(campaign.pausedAt),
    pauseReason: campaign.pauseReason,
    safety:
      campaign.pauseReason === 'safety' && safety
        ? {
            rule: safety.rule ?? '',
            failures: safety.failures ?? 0,
            sample: safety.sample ?? 0,
            at: safety.at ?? null,
          }
        : null,
    gradual: {
      enabled: Boolean(settings.gradual),
      todayLimit: gradualDailyLimit(
        settings,
        campaign.launchedAt ? Date.parse(campaign.launchedAt) : Date.now(),
        campaign.gradualFrozenAt ? Date.parse(campaign.gradualFrozenAt) : null,
        Date.now(),
      ),
      frozen: campaign.gradualFrozenAt !== null,
    },
    outbound,
    workspaceStopped: state.stoppedAt !== null,
    readiness: plan && {
      ready: plan.ready.length,
      messages: plan.messages,
      refreshMessages: plan.refreshable.length,
      replaceMessages: plan.refreshable.filter((x) => x.intent.status !== 'held').length,
      refreshPeople: new Set(plan.refreshable.map((x) => x.intent.leadId)).size,
      planDigest: plan.digest,
      alreadyLaunched: plan.alreadyLaunched,
      claimedElsewhere: plan.claimedElsewhere,
      blockers: plan.blockers,
      notes: plan.notes,
    },
    counts,
    reasons: reasons.map((x) => ({
      status: x.status,
      reason: x.reason,
      label: reasonText(x.reason) ?? x.reason,
      count: x.n,
    })),
    nextDueAt: nextDue.at,
    nextDueEstimated: nextDue.estimated,
    footer: OPT_OUT_FOOTER,
    can: {
      launch:
        plan !== null &&
        canLaunch &&
        plan.blockers.length === 0 &&
        (plan.ready.length > 0 || plan.refreshable.length > 0) &&
        (r === 'not_launched' || r === 'running' || r === 'paused' || r === 'completed'),
      pause: canLaunch && r === 'running',
      resume: can(access.role, 'sending.resume') && r === 'paused',
      cancel: canLaunch && (r === 'running' || r === 'paused'),
      resolve: can(access.role, 'sending.resume'),
    },
  };
}

// ---------------------------------------------------------------------------
// Opt-out page (public, no login)
// ---------------------------------------------------------------------------

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1d2433}button{font:inherit;padding:.6rem 1.1rem;border-radius:.4rem;border:1px solid #1d2433;background:#1d2433;color:#fff;cursor:pointer}button:focus-visible{outline:3px solid #6b8afd;outline-offset:2px}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`;
}

const TOKEN = /^[A-Za-z0-9_-]{20,64}$/;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerSendingRoutes(
  app: ApiApp,
  deps: { tools: SessionTools; db: Database; outbound: OutboundMode },
): void {
  const { tools, db, outbound } = deps;
  const ws = `${API_PREFIX}/workspaces/:workspaceId`;
  const one = `${ws}/campaigns/:campaignId`;

  const loadCampaign = async (tx: Transaction, access: WorkspaceAccess, id: string, lock = false) => {
    const c = await getCampaign(tx, access.workspaceId, id, { lock });
    if (!c) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
    return c;
  };

  // ----- Workspace sending: overview, emergency stop, resume, limit --------

  const overview = async (tx: Transaction, access: WorkspaceAccess) => {
    const state = await getSendingState(tx, access.workspaceId);
    const counts = await intentCounts(tx, access.workspaceId);
    const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
    const notes = can(access.role, 'notifications.view')
      ? await listNotifications(tx, access.workspaceId, readable, { includeDismissed: false, limit: 1 })
      : { open: 0, urgent: 0 };
    return {
      outbound,
      outboundExplanation: sendingExplanation(outbound),
      stop: {
        stopped: state.stoppedAt !== null,
        stoppedAt: state.stoppedAt,
        stoppedBy: state.stoppedByName,
        note: state.stopNote,
        resumedAt: state.resumedAt,
        resumedBy: state.resumedByName,
        inFlight: counts.submitting,
      },
      dailyLimit: state.dailyLimit,
      ceiling: WORKSPACE_DAILY_CEILING,
      reserved24h: await reservedLastDay(tx, access.workspaceId),
      ...(await sentTodayFigures(tx, access.workspaceId)),
      counts,
      notifications: { open: notes.open, urgent: notes.urgent },
      can: {
        stop: can(access.role, 'sending.stop'),
        resume: can(access.role, 'sending.resume'),
        setLimit: can(access.role, 'sending.limits'),
      },
    };
  };

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/sending`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(sendingOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'workspace.view', (tx, access) => overview(tx, access)),
  );

  // The emergency stop commits at once and never waits behind other work.
  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/sending/stop`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, body: jsonInput(stopRequest), response: { 200: json(stopResult), ...errors } },
    },
    async (request) => {
      const input = stopRequest.parse(request.body ?? {});
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.stop', async (tx, access) => {
        const result = await stopWorkspaceSending(tx, {
          workspaceId: access.workspaceId,
          userId: access.userId,
          note: cleanNote(input.note) ?? null,
        });
        if (result.changed) {
          await activity(tx, request, access, 'sending.stopped', activityReason.sendingStopped(result.inFlight), {
            type: 'workspace',
            id: access.workspaceId,
            label: 'Emergency stop',
          });
        }
        return { stopped: true, inFlight: result.inFlight, parked: result.parked };
      });
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/sending/resume-preview`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(resumePreview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'sending.resume', async (tx, access) => {
        const state = await getSendingState(tx, access.workspaceId);
        const counts = await intentCounts(tx, access.workspaceId);
        const running = (await listCampaignsRunning(tx, access.workspaceId)).length;
        return {
          stopped: state.stoppedAt !== null,
          scheduled: counts.scheduled,
          held: counts.held,
          unknown: counts.unknown,
          submitting: counts.submitting,
          runningCampaigns: running,
          explanation:
            'Resuming puts scheduled messages back on the schedule. Each one is checked again just before it goes out, and limits pace them, so a backlog never leaves at once. Uncertain messages stay held.',
        };
      }),
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/sending/resume`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(resumeRequest),
        response: { 200: json(resumeResult), ...errors },
      },
    },
    async (request) => {
      resumeRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.resume', async (tx, access) => {
        const result = await resumeWorkspaceSending(tx, { workspaceId: access.workspaceId, userId: access.userId });
        if (result.changed) {
          const counts = await intentCounts(tx, access.workspaceId);
          await activity(
            tx,
            request,
            access,
            'sending.resumed',
            activityReason.sendingResumed(result.rearmed, counts.unknown),
            { type: 'workspace', id: access.workspaceId, label: 'Emergency stop' },
          );
        }
        return { resumed: result.changed, rearmed: result.rearmed };
      });
    },
  );

  app.put<{ Params: { workspaceId: string } }>(
    `${ws}/sending/limit`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(limitRequest),
        response: { 200: json(sendingOverview), ...errors },
      },
    },
    async (request) => {
      const input = limitRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.limits', async (tx, access) => {
        // The same single source and lock as the Global Limits page: one workspace limit, never two.
        const current = await loadGlobalLimits(tx, access.workspaceId);
        const saved = await saveGlobalLimits(tx, {
          workspaceId: access.workspaceId,
          userId: access.userId,
          expectedVersion: current.limitsVersion,
          workspace: Math.min(input.dailyLimit, WORKSPACE_DAILY_CEILING),
          domains: [],
          mailboxes: [],
        });
        if (saved.changes.length > 0)
          await activity(tx, request, access, 'sending.limit_changed', activityReason.limitChanged(input.dailyLimit), {
            type: 'workspace',
            id: access.workspaceId,
            label: 'Sending limit',
          });
        return overview(tx, access);
      });
    },
  );

  // ----- Campaign run --------------------------------------------------------

  // What the schedule preview plans from: eligible people not launched yet, by mailbox and company,
  // and the work other campaigns (and, once running, this one) already hold in the shared ceilings.
  app.get<{ Params: CampaignParams }>(
    `${one}/schedule-load`,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(scheduleLoad), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        const evaluated = await evaluate(tx, ctx);
        const launched = await launchedLeadIds(tx, access.workspaceId, campaign.id);
        const waiting = evaluated.filter(
          (r) => r.eligibility.status === 'eligible' && r.senderIndex >= 0 && !launched.has(r.row.leadId),
        );
        const companies = new Map<string, number>();
        const company = waiting.map((r) => {
          if (r.row.personal || !r.row.companyGroup) return null;
          const k = companies.get(r.row.companyGroup);
          if (k !== undefined) return k;
          companies.set(r.row.companyGroup, companies.size);
          return companies.size - 1;
        });
        const ids = ctx.settings.senders.mailboxIds;
        // Counts per local date in the zone on screen (it may not be saved yet); anything else falls back to the saved one.
        const asked = (request.query as { timeZone?: unknown } | undefined)?.timeZone;
        const timeZone = typeof asked === 'string' && isValidTimeZone(asked) ? asked : ctx.settings.schedule.timeZone;
        const shared = await sharedScheduleLoad(tx, {
          workspaceId: access.workspaceId,
          campaignId: campaign.id,
          mailboxIds: ids,
          timeZone,
        });
        const state = await getSendingState(tx, access.workspaceId);
        const own =
          campaign.runState === 'not_launched'
            ? { mailboxes: [], domains: [], workspace: [] }
            : await sharedScheduleLoad(tx, {
                workspaceId: access.workspaceId,
                campaignId: campaign.id,
                mailboxIds: ids,
                timeZone,
                which: 'own',
              });
        const mailboxes = ids.map((id, i) => ({
          id,
          email: ctx.senders[i]?.email ?? 'Removed mailbox',
          domain: ctx.senders[i]?.domain ?? 'unknown',
        }));
        return {
          generatedAt: new Date().toISOString(),
          timeZone,
          mailboxes,
          globalLimits: await globalLimitsForMailboxes(tx, access.workspaceId, mailboxes),
          recipients: { mailbox: waiting.map((r) => r.senderIndex), company },
          notEligible: evaluated.filter((r) => r.eligibility.status !== 'eligible').length,
          workspaceDaily: state.dailyLimit,
          launchedAt: campaign.launchedAt ? new Date(campaign.launchedAt).toISOString() : null,
          shared,
          own,
        };
      }),
  );

  // `readiness=none` is the page's poll: state and figures only, without checking the recipients again.
  app.get<{ Params: CampaignParams; Querystring: { readiness?: 'full' | 'none' } }>(
    `${one}/sending`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: campaignParams,
        querystring: {
          type: 'object',
          properties: { readiness: { type: 'string', enum: ['full', 'none'] } },
          additionalProperties: false,
        },
        response: { 200: json(campaignStatus), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        return runView(tx, access, campaign, outbound, request.query.readiness === 'none');
      }),
  );

  // Launch, or apply new approvals to a running campaign. Only the eligible, approved set, after confirmation.
  app.post<{ Params: CampaignParams }>(
    `${one}/launch`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 20, timeWindow: 60_000 } },
      schema: {
        params: campaignParams,
        body: jsonInput(launchRequest),
        response: { 200: json(launchResult), ...errors },
      },
    },
    async (request) => {
      const input = launchRequest.parse(request.body);
      if (outbound === 'off') throw sendingOff();
      const result = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'campaigns.launch',
        async (tx, access) => {
          // Applying to a launched campaign rewrites unsent messages. The reservation lock comes first, in the
          // worker's order, so no dispatch decision is half way through one of them and neither side deadlocks.
          const { runState } = await loadCampaign(tx, access, request.params.campaignId);
          if (runState !== 'not_launched') await lockReservations(tx, access.workspaceId);
          const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
          if (campaign.revision !== input.expectedRevision)
            throw new AppError(
              'stale_revision',
              'Someone changed this campaign after you opened it. Reload and check the launch again; nothing was launched.',
              409,
            );
          // The stop row is not locked while the launch writes: an emergency stop must never wait for a launch.
          // It is read again as the launch goes, and under a brief lock just before commit; a stop in between
          // rolls the whole launch back.
          const state = await getSendingState(tx, access.workspaceId);
          if (state.stoppedAt) throw stopped();
          const checkStop = async (lock: 'none' | 'share') => {
            const latest = await getSendingState(tx, access.workspaceId, lock);
            if (latest.stoppedAt || latest.stopVersion !== state.stopVersion) throw stoppedDuringLaunch();
          };
          const ctx = await loadContext(tx, campaign);
          const plan = await launchPlan(tx, ctx, outbound, false);
          if (plan.blockers.length > 0) throw new AppError('cannot_launch', plan.blockers[0] ?? 'Not ready.', 409);
          if (plan.ready.length !== input.confirmPeople)
            throw new AppError(
              'launch_changed',
              `The number of people ready changed from ${input.confirmPeople.toLocaleString('en')} to ${plan.ready.length.toLocaleString('en')} since you looked. Review it again; nothing was launched.`,
              409,
            );
          // Held messages are only put back by someone who confirmed exactly them.
          if (input.confirmPlan === undefined ? plan.refreshable.length > 0 : input.confirmPlan !== plan.digest)
            throw new AppError(
              'launch_changed',
              `Review and confirm the exact messages: ${plan.messages.toLocaleString('en')} would be scheduled now, ${plan.refreshable.length.toLocaleString('en')} of them already launched. Reload if the numbers look old; nothing was launched.`,
              409,
            );
          const steps = plannedSteps(ctx.settings);
          const now = Date.now();
          // Spread first sends per mailbox through the sending windows; the worker still checks every limit.
          const byMailbox = new Map<string, EvaluatedRecipient[]>();
          for (const r of plan.ready) {
            const id = r.sender?.id ?? '';
            byMailbox.set(id, [...(byMailbox.get(id) ?? []), r]);
          }
          const domainsCount = new Map<string, number>();
          for (const id of byMailbox.keys()) {
            const d = plan.ready.find((r) => r.sender?.id === id)?.sender?.domain ?? '';
            domainsCount.set(d, (domainsCount.get(d) ?? 0) + 1);
          }
          const perMailbox = (domain: string) =>
            Math.max(
              1,
              Math.min(
                ctx.settings.limits.mailboxDaily,
                Math.floor(ctx.settings.limits.domainDaily / Math.max(1, domainsCount.get(domain) ?? 1)),
                Math.floor(gradualDailyLimit(ctx.settings, now, null, now) / Math.max(1, byMailbox.size)),
              ),
            );
          let added = 0;
          const toArm: { id: string; at: Date }[] = [];
          // Sending patterns: the shared planner decides each person's day (every limit, the hours left, other
          // campaigns' use of shared ceilings, room for follow-ups) and time (the pattern). Campaigns saved before
          // patterns existed keep the original fixed pacing below, unchanged.
          let plannedAt: Map<string, number | null> | null = null;
          if (ctx.settings.pacing) {
            const ids = ctx.settings.senders.mailboxIds;
            const index = new Map(ids.map((id, i) => [id, i]));
            const tz = ctx.settings.schedule.timeZone;
            const load = (which: 'others' | 'own') =>
              sharedScheduleLoad(tx, {
                workspaceId: access.workspaceId,
                campaignId: campaign.id,
                mailboxIds: ids,
                timeZone: tz,
                which,
              });
            const others = await load('others');
            const own = campaign.runState === 'not_launched' ? undefined : await load('own');
            const input = {
              settings: ctx.settings,
              mailboxes: ids.map((id, i) => ({
                id,
                email: ctx.senders[i]?.email ?? '',
                domain: ctx.senders[i]?.domain ?? '',
              })),
              recipients: plan.ready.map((r) => ({
                mailbox: index.get(r.sender?.id ?? '') ?? -1,
                company: r.row.personal ? null : r.row.companyGroup,
              })),
              now,
              seed: campaign.id,
              shared: sharedByDate(others),
              own: own ? sharedByDate(own) : undefined,
              workspaceDaily: state.dailyLimit,
              globalLimits: await globalLimitsForMailboxes(
                tx,
                access.workspaceId,
                ids.map((id, i) => ({ id, email: ctx.senders[i]?.email ?? '', domain: ctx.senders[i]?.domain ?? '' })),
              ),
              launchedAt: campaign.launchedAt ? Date.parse(campaign.launchedAt) : null,
            };
            let laid = planLaunchTimes(input);
            // Exact times other campaigns (or this one, already running) hold in the same mailboxes, over the
            // whole span this plan covers, however long: one date-range query per mailbox in use, then the plan
            // is laid again clear of them. Skipped when nothing else uses these mailboxes.
            const span = laid.times.filter((t): t is number => t !== null);
            const busyIds = ids.filter(
              (id) =>
                (others.mailboxes.find((m) => m.id === id)?.days.length ?? 0) > 0 ||
                (own?.mailboxes.find((m) => m.id === id)?.days.length ?? 0) > 0,
            );
            if (span.length > 0 && busyIds.length > 0) {
              const from = span.reduce((a, t) => Math.min(a, t), Infinity) - 86_400_000;
              const to = span.reduce((a, t) => Math.max(a, t), -Infinity) + 86_400_000;
              const busy: Record<string, BusyPoint[]> = {};
              for (const id of busyIds)
                busy[id] = await mailboxBusyPoints(tx, {
                  workspaceId: access.workspaceId,
                  mailboxId: id,
                  campaignId: campaign.id,
                  settings: ctx.settings,
                  from,
                  to,
                });
              laid = planLaunchTimes({ ...input, busy });
            }
            plannedAt = new Map(plan.ready.map((r, i) => [r.row.leadId, laid.times[i] ?? null]));
          }
          for (const [mailboxId, people] of byMailbox) {
            const domain = people[0]?.sender?.domain ?? '';
            const times = plannedAt ? [] : spreadDueTimes(ctx.settings, now, people.length, perMailbox(domain));
            const experiment = ctx.settings.experiment ?? null;
            // Written in batches, so a large launch costs a few queries per batch instead of several per person.
            for (let start = 0; start < people.length; start += LAUNCH_BATCH) {
              await checkStop('none');
              const batch = people.slice(start, start + LAUNCH_BATCH).map((r, j) => ({ r, k: start + j }));
              const claimed = await claimOutreachMany(tx, {
                workspaceId: access.workspaceId,
                campaignId: campaign.id,
                people: batch.map(({ r }) => ({ emailHash: r.row.emailHash, leadId: r.row.leadId })),
              });
              const mine = batch.filter(({ r }) => r.sender && claimed.has(r.row.emailHash));
              // S07: write each person's A/B variant down once; every step below carries it.
              const variants = experiment
                ? await assignVariantsOnce(tx, {
                    workspaceId: access.workspaceId,
                    campaignId: campaign.id,
                    experimentId: experiment.id,
                    people: mine.flatMap(({ r }) => (r.variant ? [{ leadId: r.row.leadId, variant: r.variant }] : [])),
                  })
                : new Map<string, 'a' | 'b'>();
              const items: NewIntent[] = [];
              for (const { r, k } of mine) {
                const m = r.sender;
                if (!m) continue;
                const planned = plannedAt ? plannedAt.get(r.row.leadId) : times[k];
                const due = planned ?? undefined;
                const variant = experiment && r.variant ? (variants.get(r.row.leadId) ?? r.variant) : null;
                // A different variant on record means these drafts were reviewed for the other text.
                if (variant !== null && variant !== r.variant)
                  throw new AppError(
                    'launch_changed',
                    'A person’s A/B variant on record differs from the reviewed drafts. Reload and review again; nothing was launched.',
                    409,
                  );
                for (const s of r.steps) {
                  if (!steps.includes(s.step)) continue;
                  items.push({
                    kind: 'campaign',
                    campaignId: campaign.id,
                    leadId: r.row.leadId,
                    step: s.step,
                    mailboxId,
                    senderEmail: m.email,
                    senderDomain: m.domain,
                    recipientEmail: r.row.email,
                    emailHash: r.row.emailHash,
                    companyKey: r.row.personal ? null : r.row.companyGroup,
                    subject: s.subject,
                    body: s.body,
                    fingerprint: s.fingerprint,
                    status: s.step === 'initial' ? (due === undefined ? 'held' : 'scheduled') : 'waiting',
                    reason: s.step === 'initial' && due === undefined ? 'schedule_ended' : null,
                    dueAt: s.step === 'initial' && due !== undefined ? new Date(due) : null,
                    simulated: m.simulated,
                    experimentId: variant ? (experiment?.id ?? null) : null,
                    variant,
                  });
                }
              }
              const inserted = await insertIntentRows(tx, access.workspaceId, items);
              added += new Set(inserted.map((i) => i.leadId)).size;
              const dueByLead = new Map(
                items.flatMap((i) => (i.step === 'initial' && i.dueAt ? [[i.leadId ?? '', i.dueAt] as const] : [])),
              );
              for (const i of inserted) {
                const at = dueByLead.get(i.leadId ?? '');
                if (i.step === 'initial' && i.status === 'scheduled' && at) toArm.push({ id: i.id, at });
              }
            }
          }
          let refreshed = 0;
          for (const x of plan.refreshable) {
            const text = {
              workspaceId: access.workspaceId,
              intentId: x.intent.id,
              subject: x.subject,
              body: x.body,
              fingerprint: x.fingerprint,
            };
            const planned = x.intent.dueAt ? Date.parse(x.intent.dueAt) : null;
            const delayKept = planned !== null && x.notBefore !== null && planned >= x.notBefore;
            // Still on its way and not earlier than the delay allows: its time and claim stand, only the text changes.
            const stands = x.notBefore === null || delayKept;
            if (x.intent.status === 'waiting' || (x.intent.status === 'scheduled' && stands)) {
              if (await replaceIntentText(tx, text)) refreshed += 1;
              continue;
            }
            // A held message keeps a planned time that is still ahead and allowed; otherwise it gets a new one.
            const keep = delayKept && planned > now && insideWindow(ctx.settings, planned);
            let due =
              x.notBefore === null
                ? null
                : new Date(keep ? planned : Math.max(x.notBefore, nextSendTime(ctx.settings, now) ?? now));
            // A provider's retry time on record is never shortened.
            if (due && x.intent.preSubmitFailures > 0 && x.intent.dueAt)
              due = new Date(Math.max(due.getTime(), Date.parse(x.intent.dueAt)));
            // With a sending pattern, a message approved again joins its mailbox's day in a free place
            // instead of everyone re-approved at once leaving together.
            if (due && !keep && ctx.settings.pacing) {
              const placed = await placeMessage(tx, {
                workspaceId: access.workspaceId,
                campaignId: campaign.id,
                intentId: x.intent.id,
                mailboxId: x.intent.mailboxId,
                settings: ctx.settings,
                notBefore: due.getTime(),
                campaignAllowance: gradualDailyLimit(
                  ctx.settings,
                  campaign.launchedAt ? Date.parse(campaign.launchedAt) : now,
                  campaign.gradualFrozenAt ? Date.parse(campaign.gradualFrozenAt) : null,
                  due.getTime(),
                ),
              });
              if (placed !== null) due = new Date(placed.at);
            }
            if (
              await refreshHeldIntent(tx, {
                ...text,
                status: due ? 'scheduled' : 'waiting',
                dueAt: due,
              })
            ) {
              refreshed += 1;
              if (due) toArm.push({ id: x.intent.id, at: due });
            }
          }
          const first = campaign.runState === 'not_launched' || campaign.runState === 'completed';
          if (first)
            await setRunState(tx, {
              workspaceId: access.workspaceId,
              campaignId: campaign.id,
              state: 'running',
              userId: access.userId,
              launch: true,
            });
          await activity(
            tx,
            request,
            access,
            first ? 'campaign.launched' : 'campaign.approvals_applied',
            first
              ? activityReason.campaignLaunched(added, added * steps.length)
              : activityReason.approvalsApplied(added, refreshed),
            { type: 'campaign', id: campaign.id, label: campaign.name },
          );
          const fresh = await loadCampaign(tx, access, campaign.id);
          const run = await runView(tx, access, fresh, outbound);
          // Armed last: a moved message's schedule entry already exists, and a stop that deletes it while this
          // still has work to do would deadlock with the check below.
          if (first || campaign.runState === 'running') await armIntents(tx, access.workspaceId, toArm);
          // A stop committed before this lock ends the launch; one that arrives after it waits only for the
          // commit and then parks everything the launch scheduled.
          await checkStop('share');
          return { added, refreshed, run };
        },
      );
      // Fresh statistics after a large launch, so the first mailbox syncs plan their reply lookups well.
      if (result.added >= LAUNCH_BATCH)
        await withDbContext(db, { workspaceId: request.params.workspaceId }, (tx) => refreshSendStatistics(tx)).catch(
          (err: unknown) => {
            request.log.warn({ err }, 'planner statistics not refreshed after launch');
          },
        );
      return result;
    },
  );

  const runAction = (path: 'pause' | 'resume' | 'cancel') =>
    app.post<{ Params: CampaignParams }>(
      `${one}/sending/${path}`,
      {
        preHandler: tools.requireSession,
        schema: {
          params: campaignParams,
          body: jsonInput(runActionRequest),
          response: { 200: json(campaignRun), ...errors },
        },
      },
      async (request) => {
        const input = runActionRequest.parse(request.body ?? {});
        const permission = path === 'resume' ? 'sending.resume' : 'campaigns.launch';
        return tools.inWorkspace(request, request.params.workspaceId, permission, async (tx, access) => {
          const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
          const base = { workspaceId: access.workspaceId, campaignId: campaign.id, userId: access.userId };
          const label = { type: 'campaign' as const, id: campaign.id, label: campaign.name };
          if (path === 'pause') {
            if (campaign.runState !== 'running')
              throw new AppError('not_running', 'This campaign is not sending, so it cannot be paused.', 409);
            await setRunState(tx, { ...base, state: 'paused', pauseReason: 'manual' });
            await activity(tx, request, access, 'campaign.paused', activityReason.campaignPaused(), label);
          } else if (path === 'resume') {
            if (campaign.runState !== 'paused') throw new AppError('not_paused', 'This campaign is not paused.', 409);
            const note = cleanNote(input.note);
            if (campaign.pauseReason === 'safety' && (!note || note.length < 3))
              throw new AppError(
                'review_required',
                'A safety pause needs a review. Say what you checked, in a few words, before resuming.',
                422,
              );
            const state = await getSendingState(tx, access.workspaceId);
            await setRunState(tx, { ...base, state: 'running' });
            if (campaign.pauseReason === 'safety') {
              await acknowledgeSafetyFailures(tx, access.workspaceId, campaign.id);
              await unfreezeGradual(tx, access.workspaceId, campaign.id);
            }
            // Held, unsent steps get every check again; anything still blocked is held again with its reason.
            const settings = normalizeSettings(campaign.settings);
            // Initial emails keeping a time still ahead go back first, then the oldest, so passed ones are
            // placed around them.
            const ahead = (h: { step: string | null; dueAt: string | null }) =>
              Number(h.step === 'initial' && h.dueAt !== null && Date.parse(h.dueAt) > Date.now());
            const held = (await heldCampaignIntents(tx, access.workspaceId, campaign.id)).sort(
              (a, b) => ahead(b) - ahead(a) || Date.parse(a.dueAt ?? '9999') - Date.parse(b.dueAt ?? '9999'),
            );
            for (const h of held) {
              if (h.reason === 'approval_changed') continue;
              const previous =
                h.step === 'initial'
                  ? undefined
                  : (await leadIntents(tx, access.workspaceId, campaign.id, h.leadId ?? '')).find(
                      (i) => i.step === (h.step === 'follow_up_2' ? 'follow_up_1' : 'initial') && i.status === 'sent',
                    );
              const ready = h.step === 'initial' || previous !== undefined;
              // A provider's retry time on record is never shortened.
              const retryAt = h.preSubmitFailures > 0 && h.dueAt ? Date.parse(h.dueAt) : 0;
              let due = Math.max(Date.now(), retryAt);
              let reason: string | null = null;
              // The instant from which a sending pattern finds the message a free place; null leaves `due` as it is.
              let placeFrom: number | null = null;
              if (h.step === 'initial') {
                // A planned time still ahead is kept. A passed one, or one the hours or dates no longer allow,
                // moves to the next time they do, never earlier.
                const planned = h.dueAt ? Date.parse(h.dueAt) : 0;
                const open = nextSendTime(settings, Math.max(due, planned));
                if (open === null) {
                  await setIntentState(tx, access.workspaceId, h.id, { status: 'held', reason: 'schedule_ended' });
                  continue;
                }
                due = open;
                if (open !== planned) placeFrom = open;
              } else if (h.step && previous?.sentAt) {
                // A follow-up keeps its delay after the previous step's sent time, inside the sending windows.
                const notBefore = followUpDueAt(settings, h.step, Date.parse(previous.sentAt));
                if (notBefore === null) {
                  await setIntentState(tx, access.workspaceId, h.id, { status: 'held', reason: 'schedule_ended' });
                  continue;
                }
                // A time already planned ahead is not brought forward.
                if (h.dueAt) due = Math.max(due, Date.parse(h.dueAt));
                if (notBefore > due) {
                  due = notBefore;
                  placeFrom = notBefore;
                }
              }
              // With a sending pattern it takes a free place from then on, as when it was first scheduled.
              if (placeFrom !== null && settings.pacing) {
                const placed = await placeMessage(tx, {
                  workspaceId: access.workspaceId,
                  campaignId: campaign.id,
                  intentId: h.id,
                  mailboxId: h.mailboxId,
                  settings,
                  notBefore: placeFrom,
                  campaignAllowance: gradualDailyLimit(
                    settings,
                    campaign.launchedAt ? Date.parse(campaign.launchedAt) : null,
                    // Resuming a safety pause has just unfrozen gradual sending.
                    campaign.pauseReason !== 'safety' && campaign.gradualFrozenAt
                      ? Date.parse(campaign.gradualFrozenAt)
                      : null,
                    placeFrom,
                  ),
                });
                if (placed) {
                  due = placed.at;
                  if (placed.pending) reason = 'replan_pending';
                }
              }
              await setIntentState(tx, access.workspaceId, h.id, {
                status: ready ? 'scheduled' : 'waiting',
                reason: ready ? reason : null,
                dueAt: ready ? new Date(due) : null,
              });
            }
            if (!state.stoppedAt) await rearmScheduled(tx, access.workspaceId, campaign.id);
            await activity(tx, request, access, 'campaign.resumed', activityReason.campaignResumed(), label);
          } else {
            if (campaign.runState !== 'running' && campaign.runState !== 'paused')
              throw new AppError('not_running', 'This campaign is not sending.', 409);
            const cancelled = await cancelOpenSteps(tx, {
              workspaceId: access.workspaceId,
              campaignId: campaign.id,
              reason: 'campaign_cancelled',
            });
            await releaseClaims(tx, {
              workspaceId: access.workspaceId,
              campaignId: campaign.id,
              reason: 'campaign_cancelled',
            });
            await setRunState(tx, { ...base, state: 'cancelled' });
            await activity(
              tx,
              request,
              access,
              'campaign.cancelled',
              activityReason.campaignCancelled(cancelled.length),
              label,
            );
          }
          return runView(tx, access, await loadCampaign(tx, access, campaign.id), outbound);
        });
      },
    );
  runAction('pause');
  runAction('resume');
  runAction('cancel');

  app.get<{ Params: CampaignParams; Querystring: { status?: string; page?: string } }>(
    `${one}/sending/messages`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: campaignParams,
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['upcoming', 'held', 'unknown', 'sent', 'failed', 'cancelled', 'all'] },
            page: { type: 'string', pattern: '^[1-9][0-9]{0,4}$' },
          },
          additionalProperties: false,
        },
        response: { 200: json(intentPage), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const status = request.query.status ?? 'upcoming';
        const statuses: IntentStatus[] | undefined =
          status === 'upcoming'
            ? ['scheduled', 'waiting', 'submitting', 'accepted']
            : status === 'held'
              ? ['held']
              : status === 'unknown'
                ? ['unknown']
                : status === 'sent'
                  ? ['sent']
                  : status === 'failed'
                    ? ['failed']
                    : status === 'cancelled'
                      ? ['cancelled']
                      : undefined;
        const page = Number(request.query.page ?? '1');
        const list = await listIntentSummaries(tx, access.workspaceId, {
          campaignId: campaign.id,
          ...(statuses ? { statuses } : {}),
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE,
        });
        const times = await followUpTimes(tx, access.workspaceId, { intentIds: list.rows.map((r) => r.id) });
        return {
          rows: list.rows.map((r) => toIntentRow(r, times)),
          total: list.total,
          page,
          pageSize: PAGE_SIZE,
          pageCount: Math.max(1, Math.ceil(list.total / PAGE_SIZE)),
        };
      }),
  );

  // A person checked the mailbox and records what happened to an uncertain send. It is never resent.
  app.post<{ Params: { workspaceId: string; intentId: string } }>(
    `${ws}/sending/intents/:intentId/resolve`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: idParams('workspaceId', 'intentId'),
        body: jsonInput(resolveRequest),
        response: { 200: json(queuedIntent), ...errors },
      },
    },
    async (request) => {
      const input = resolveRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.resume', async (tx, access) => {
        const intent = await getIntent(tx, access.workspaceId, request.params.intentId, { lock: true });
        if (!intent) throw new AppError('message_not_found', 'This message does not exist in this workspace.', 404);
        if (intent.status !== 'unknown' && intent.status !== 'accepted')
          throw new AppError('not_uncertain', 'Only an uncertain or unconfirmed message can be resolved by hand.', 409);
        if (input.outcome === 'sent') {
          await markIntentSent(tx, {
            workspaceId: access.workspaceId,
            intentId: intent.id,
            conversationId: null,
            providerThreadId: null,
            internetMessageId: null,
            sentAt: new Date(intent.submittedAt ?? Date.now()),
          });
          // Without evidence of the conversation, later steps cannot stay in the same thread.
          if (intent.campaignId && intent.leadId && !intent.providerThreadId)
            await holdLaterSteps(tx, {
              workspaceId: access.workspaceId,
              campaignId: intent.campaignId,
              leadId: intent.leadId,
              reason: 'no_thread',
            });
        } else {
          await setIntentState(tx, access.workspaceId, intent.id, { status: 'cancelled', reason: 'resolved_not_sent' });
          if (intent.campaignId && intent.leadId)
            await cancelOpenSteps(tx, {
              workspaceId: access.workspaceId,
              campaignId: intent.campaignId,
              leadId: intent.leadId,
              reason: 'previous_step_uncertain',
            });
        }
        await activity(tx, request, access, 'send.resolved', activityReason.sendResolved(input.outcome === 'sent'), {
          type: intent.campaignId ? 'campaign' : 'mailbox',
          id: intent.campaignId ?? intent.mailboxId,
          label: intent.campaignId ? 'Campaign message' : intent.senderDomain,
        });
        const after = await getIntent(tx, access.workspaceId, intent.id);
        return { intentId: intent.id, status: after?.status ?? intent.status, repeated: false };
      });
    },
  );

  // ----- Notifications -------------------------------------------------------

  app.get<{ Params: { workspaceId: string }; Querystring: { all?: string } }>(
    `${ws}/notifications`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        querystring: {
          type: 'object',
          properties: { all: { type: 'string', enum: ['1', '0'] } },
          additionalProperties: false,
        },
        response: { 200: json(notificationList), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'notifications.view', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        const list = await listNotifications(tx, access.workspaceId, readable, {
          includeDismissed: request.query.all === '1',
          limit: 100,
        });
        // A reply's details are read at request time, from a mailbox this person may read (the list filters
        // on it); nothing about the message is stored in the notification itself.
        const notifications = list.rows.map((n) => {
          if (!n.reply) return n;
          const who = n.reply.senderName ?? n.reply.senderAddress ?? 'Someone';
          const from = n.reply.senderName && n.reply.senderAddress ? `${who} <${n.reply.senderAddress}>` : who;
          return {
            ...n,
            title: n.title === 'New reply from a lead' ? `New reply from ${who} (lead)` : `New reply from ${who}`,
            body: `${from} wrote to ${n.reply.mailbox}: “${n.reply.subject}”.`,
            createdAt: n.reply.receivedAt || n.createdAt,
          };
        });
        return { notifications, open: list.open, urgent: list.urgent };
      }),
  );

  app.post<{ Params: { workspaceId: string; notificationId: string } }>(
    `${ws}/notifications/:notificationId/dismiss`,
    {
      preHandler: tools.requireSession,
      schema: { params: idParams('workspaceId', 'notificationId'), response: { 204: { type: 'null' }, ...errors } },
    },
    async (request, reply) => {
      await tools.inWorkspace(request, request.params.workspaceId, 'notifications.view', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        await dismissNotifications(tx, access.workspaceId, readable, access.userId, request.params.notificationId);
      });
      return reply.status(204).send();
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/notifications/dismiss-all`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 204: { type: 'null' }, ...errors } },
    },
    async (request, reply) => {
      await tools.inWorkspace(request, request.params.workspaceId, 'notifications.view', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        await dismissNotifications(tx, access.workspaceId, readable, access.userId, null);
      });
      return reply.status(204).send();
    },
  );

  // ----- Inbox: manual replies and interested handoff ------------------------

  const conversationParams = idParams('workspaceId', 'conversationId');
  type ConversationParams = { workspaceId: string; conversationId: string };
  const conversationNotFound = () =>
    new AppError('conversation_not_found', 'This conversation does not exist, or you cannot read its mailbox.', 404);

  const outboundView = async (
    tx: Transaction,
    access: WorkspaceAccess,
    conversationId: string,
  ): Promise<ConversationOutbound> => {
    const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
    const target = await replyTarget(tx, access.workspaceId, conversationId);
    if (!target || !readable.includes(target.mailboxId)) throw conversationNotFound();
    const mailbox = await mailboxForSending(tx, access.workspaceId, target.mailboxId);
    const full = await findMailbox(tx, access.workspaceId, target.mailboxId);
    const state = await getSendingState(tx, access.workspaceId);
    const recipient = await recipientFor(tx, access.workspaceId, target);
    const blockers: string[] = [];
    if (!can(access.role, 'inbox.reply')) blockers.push('Your role cannot send replies.');
    if (outbound === 'off') blockers.push(sendingExplanation(outbound));
    if (state.stoppedAt) blockers.push('The emergency stop is on for this workspace.');
    if (!mailbox || mailbox.status !== 'connected') blockers.push('The mailbox is not connected.');
    else {
      if (!mailbox.canSend)
        blockers.push('The mailbox was connected without send permission. An owner can allow sending.');
      if (mailbox.held) blockers.push('The mailbox is on hold.');
      if (mailbox.simulated !== (outbound === 'simulated') && outbound !== 'off')
        blockers.push(
          mailbox.simulated
            ? 'This mailbox was made by the local test simulator. Remove it and connect a real mailbox.'
            : 'The mailbox does not match this server’s sending mode.',
        );
      if (outbound === 'live' && full && !(await hasChosenLimit(tx, access.workspaceId, full.email, full.domain)))
        blockers.push(limitNotChosenText([full.email]));
    }
    if (!recipient) blockers.push('There is no one to reply to in this conversation.');
    else {
      const hash = emailHash(access.workspaceId, recipient);
      const hold = await replyHold(tx, access.workspaceId, hash, recipient);
      if (await isSuppressed(tx, access.workspaceId, hash)) blockers.push('The address is on the do-not-contact list.');
      else if (hold) blockers.push(DISPATCH_REASON_TEXT[hold]);
    }
    const replies = await listIntents(tx, access.workspaceId, {
      kind: 'reply',
      conversationId,
      limit: 20,
      offset: 0,
    });
    const handoff = await latestHandoff(tx, access.workspaceId, conversationId);
    const simulated = full?.simulated ?? true;
    const provider = full?.provider ?? 'google';
    const providerLink = simulated
      ? null
      : provider === 'google'
        ? `https://mail.google.com/mail/u/${encodeURIComponent(full?.email ?? '')}/#all/${encodeURIComponent(target.providerThreadId)}`
        : target.lastMessage
          ? `https://outlook.office.com/mail/deeplink/read/${encodeURIComponent(target.lastMessage.providerMessageId)}`
          : null;
    return {
      canReply: blockers.length === 0,
      blockers,
      sender: full?.email ?? null,
      recipient,
      subject: replySubject(target.subject),
      replies: replies.rows.map((r) => ({
        id: r.id,
        status: r.status,
        statusLabel: INTENT_STATUS_TEXT[r.status],
        reasonText: reasonText(r.reason),
        preview: r.body.replace(/\s+/g, ' ').slice(0, 160),
        createdAt: r.createdAt,
        sentAt: r.sentAt,
      })),
      handoff: handoff
        ? { markedAt: handoff.markedAt, markedBy: handoff.markedByName, messageCount: handoff.messageCount }
        : null,
      canHandoff: can(access.role, 'inbox.reply'),
      providerLink,
      provider,
      simulated,
      messageCount: target.messageCount,
    };
  };

  app.get<{ Params: ConversationParams }>(
    `${ws}/inbox/conversations/:conversationId/outbound`,
    {
      preHandler: tools.requireSession,
      schema: { params: conversationParams, response: { 200: json(conversationOutbound), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', (tx, access) =>
        outboundView(tx, access, request.params.conversationId),
      ),
  );

  // A manually written reply, confirmed by a person, handed to the worker. Same checks as every other send.
  app.post<{ Params: ConversationParams }>(
    `${ws}/inbox/conversations/:conversationId/reply`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: conversationParams,
        body: jsonInput(replyRequest),
        response: { 202: json(queuedIntent), ...errors },
      },
    },
    async (request, reply) => {
      const input = replyRequest.parse(request.body);
      const body = input.body.replace(/\r\n?/g, '\n');
      if (!body.trim()) throw new AppError('body_required', 'Write the reply first.', 422);
      const result = await tools.inWorkspace(request, request.params.workspaceId, 'inbox.reply', async (tx, access) => {
        const existing = await intentByOperation(tx, access.workspaceId, input.operationKey);
        if (existing) {
          if (existing.conversationId !== request.params.conversationId || existing.body !== body)
            throw new AppError('operation_conflict', 'This request key was already used for a different reply.', 409);
          return { intentId: existing.id, status: existing.status, repeated: true };
        }
        const view = await outboundView(tx, access, request.params.conversationId);
        if (!view.canReply) throw new AppError('cannot_reply', view.blockers[0] ?? 'This reply cannot be sent.', 409);
        const target = await replyTarget(tx, access.workspaceId, request.params.conversationId);
        const mailbox = target ? await mailboxForSending(tx, access.workspaceId, target.mailboxId) : null;
        if (!target || !mailbox || !view.recipient) throw conversationNotFound();
        const last = target.lastMessage;
        const [id] = await insertIntents(tx, access.workspaceId, [
          {
            kind: 'reply',
            operationKey: input.operationKey,
            requestedBy: access.userId,
            mailboxId: mailbox.id,
            senderEmail: mailbox.email,
            senderDomain: mailbox.domain,
            recipientEmail: view.recipient,
            emailHash: emailHash(access.workspaceId, view.recipient),
            subject: view.subject,
            body,
            conversationId: request.params.conversationId,
            providerThreadId: target.providerThreadId,
            inReplyTo: last?.internetMessageId ?? null,
            referenceIds: [...(last?.references ?? []), ...(last?.internetMessageId ? [last.internetMessageId] : [])],
            replyToProviderMessageId: last?.providerMessageId ?? null,
            status: 'scheduled',
            dueAt: new Date(),
            simulated: mailbox.simulated,
          },
        ]);
        if (!id) throw new AppError('operation_conflict', 'This reply was already requested.', 409);
        await armIntent(tx, access.workspaceId, id, new Date());
        // A person took over the conversation: automatic follow-ups to its leads stop.
        for (const leadId of target.leadIds)
          await cancelOpenSteps(tx, { workspaceId: access.workspaceId, leadId, reason: 'manual_reply' });
        await activity(tx, request, access, 'reply.requested', activityReason.replyRequested(), {
          type: 'conversation',
          id: request.params.conversationId,
          label: 'Manual reply',
        });
        return { intentId: id, status: 'scheduled' as const, repeated: false };
      });
      return reply.status(202).send(result);
    },
  );

  // Interested: a person moves exactly this conversation to their own mail by hand. Nothing is forwarded here.
  app.post<{ Params: ConversationParams }>(
    `${ws}/inbox/conversations/:conversationId/interested`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: conversationParams,
        body: jsonInput(interestedRequest),
        response: { 200: json(conversationOutbound), ...errors },
      },
    },
    async (request) => {
      interestedRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'inbox.reply', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        const target = await replyTarget(tx, access.workspaceId, request.params.conversationId);
        if (!target || !readable.includes(target.mailboxId)) throw conversationNotFound();
        await recordHandoff(tx, {
          workspaceId: access.workspaceId,
          conversationId: request.params.conversationId,
          mailboxId: target.mailboxId,
          leadId: target.leadIds[0] ?? null,
          messageCount: target.messageCount,
          userId: access.userId,
        });
        for (const leadId of target.leadIds)
          await cancelOpenSteps(tx, { workspaceId: access.workspaceId, leadId, reason: 'interested' });
        await activity(tx, request, access, 'conversation.interested', activityReason.interested(target.messageCount), {
          type: 'conversation',
          id: request.params.conversationId,
          label: 'Interested',
        });
        return outboundView(tx, access, request.params.conversationId);
      });
    },
  );

  // ----- Manual placement tests (2.04) ----------------------------------------

  const placementView = async (tx: Transaction, access: WorkspaceAccess) => {
    const mailboxes = await listMailboxOverview(tx, access.workspaceId);
    const facts = await Promise.all(mailboxes.map((m) => mailboxForSending(tx, access.workspaceId, m.id)));
    const tests = await listPlacementTests(tx, access.workspaceId);
    const addresses = await listTestAddresses(tx, access.workspaceId);
    return {
      addresses: addresses.map((a) => ({ id: a.id, address: a.address, addedAt: a.addedAt, addedBy: a.addedByName })),
      tests: tests.map((t) => ({
        id: t.id,
        sender: t.senderEmail,
        senderDomain: t.senderDomain,
        address: t.address,
        status: t.status,
        statusLabel: INTENT_STATUS_TEXT[t.status],
        reasonText: reasonText(t.reason),
        acceptedAt: t.acceptedAt,
        observed:
          t.observedFolder && t.observedOn
            ? {
                folder: t.observedFolder as PlacementFolder,
                folderLabel: PLACEMENT_FOLDER_TEXT[t.observedFolder as PlacementFolder],
                testProvider:
                  (TEST_PROVIDER_TEXT as Record<string, string | undefined>)[t.testProvider ?? ''] ?? 'Other provider',
                observedOn: t.observedOn,
                spf: (t.spf ?? 'not_checked') as AuthResult,
                dkim: (t.dkim ?? 'not_checked') as AuthResult,
                dmarc: (t.dmarc ?? 'not_checked') as AuthResult,
                note: t.note,
                observedBy: t.observedByName,
              }
            : null,
        createdAt: t.createdAt,
        createdBy: t.createdByName,
      })),
      mailboxes: facts
        .filter((m): m is NonNullable<typeof m> => m !== null)
        .map((m) => ({
          id: m.id,
          email: m.email,
          canSend: m.canSend,
          connected: m.status === 'connected',
          simulated: m.simulated,
        })),
      outbound,
      can: {
        manageAddresses: can(access.role, 'deliverability.manage'),
        send: can(access.role, 'placement.test') && outbound !== 'off',
      },
    };
  };

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/placement-tests`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(placementOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'deliverability.view', (tx, access) =>
        placementView(tx, access),
      ),
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/placement-tests/addresses`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(testAddressRequest),
        response: { 200: json(placementOverview), ...errors },
      },
    },
    async (request) => {
      const input = testAddressRequest.parse(request.body);
      const address = addressKey(input.address);
      if (!address) throw new AppError('invalid_address', 'Enter one email address.', 422);
      if (isPersonalGoogleAddress(address))
        throw new AppError('personal_address', 'Personal Gmail addresses are never used for tests.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        if (await leadAddressExists(tx, access.workspaceId, address))
          throw new AppError(
            'lead_address',
            'This address belongs to a lead. A campaign audience is never used as a test audience.',
            422,
          );
        if (await addTestAddress(tx, access.workspaceId, address, access.userId))
          await activity(tx, request, access, 'placement.address_added', activityReason.placementAddressAdded(), {
            type: 'workspace',
            id: access.workspaceId,
            label: 'Placement test addresses',
          });
        return placementView(tx, access);
      });
    },
  );

  app.delete<{ Params: { workspaceId: string; addressId: string } }>(
    `${ws}/placement-tests/addresses/:addressId`,
    {
      preHandler: tools.requireSession,
      schema: { params: idParams('workspaceId', 'addressId'), response: { 200: json(placementOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        if (await removeTestAddress(tx, access.workspaceId, request.params.addressId, access.userId))
          await activity(tx, request, access, 'placement.address_removed', activityReason.placementAddressRemoved(), {
            type: 'workspace',
            id: access.workspaceId,
            label: 'Placement test addresses',
          });
        return placementView(tx, access);
      }),
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/placement-tests`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 32768,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(placementRequest),
        response: { 202: json(queuedIntent), ...errors },
      },
    },
    async (request, reply) => {
      const input = placementRequest.parse(request.body);
      if (outbound === 'off') throw sendingOff();
      const address = addressKey(input.address);
      if (!address) throw new AppError('invalid_address', 'Enter one email address.', 422);
      const result = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'placement.test',
        async (tx, access) => {
          const existing = await intentByOperation(tx, access.workspaceId, input.operationKey);
          if (existing) return { intentId: existing.id, status: existing.status, repeated: true };
          const state = await getSendingState(tx, access.workspaceId);
          if (state.stoppedAt) throw stopped();
          if (!(await isTestAddress(tx, access.workspaceId, address)) || isPersonalGoogleAddress(address))
            throw new AppError(
              'test_address_not_allowed',
              'Tests go only to addresses an owner authorized for placement tests.',
              422,
            );
          const mailbox = await mailboxForSending(tx, access.workspaceId, input.mailboxId);
          if (!mailbox || mailbox.status !== 'connected')
            throw new AppError('mailbox_not_connected', 'Choose a connected mailbox.', 409);
          if (!mailbox.canSend)
            throw new AppError('no_send_permission', 'This mailbox was connected without send permission.', 409);
          if (mailbox.held) throw new AppError('mailbox_held', 'This mailbox is on hold.', 409);
          const [id] = await insertIntents(tx, access.workspaceId, [
            {
              kind: 'placement_test',
              operationKey: input.operationKey,
              requestedBy: access.userId,
              mailboxId: mailbox.id,
              senderEmail: mailbox.email,
              senderDomain: mailbox.domain,
              recipientEmail: address,
              emailHash: emailHash(access.workspaceId, address),
              subject: input.subject.replace(/[\r\n]+/g, ' ').trim(),
              body: input.body.replace(/\r\n?/g, '\n'),
              status: 'scheduled',
              dueAt: new Date(),
              simulated: mailbox.simulated,
            },
          ]);
          if (!id) throw new AppError('operation_conflict', 'This test was already requested.', 409);
          await insertPlacementTest(tx, {
            workspaceId: access.workspaceId,
            intentId: id,
            mailboxId: mailbox.id,
            senderDomain: domainOf(mailbox.email),
            address,
            userId: access.userId,
          });
          await armIntent(tx, access.workspaceId, id, new Date());
          await activity(tx, request, access, 'placement.requested', activityReason.placementRequested(), {
            type: 'mailbox',
            id: mailbox.id,
            label: mailbox.domain,
          });
          return { intentId: id, status: 'scheduled' as const, repeated: false };
        },
      );
      return reply.status(202).send(result);
    },
  );

  app.post<{ Params: { workspaceId: string; testId: string } }>(
    `${ws}/placement-tests/:testId/observation`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: idParams('workspaceId', 'testId'),
        body: jsonInput(observationRequest),
        response: { 200: json(placementOverview), ...errors },
      },
    },
    async (request) => {
      const input = observationRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'placement.test', async (tx, access) => {
        const ok = await recordObservation(tx, {
          workspaceId: access.workspaceId,
          testId: request.params.testId,
          folder: input.folder,
          testProvider: input.testProvider,
          observedOn: input.observedOn,
          spf: input.spf,
          dkim: input.dkim,
          dmarc: input.dmarc,
          note: cleanNote(input.note) ?? null,
          userId: access.userId,
        });
        if (!ok) throw new AppError('test_not_found', 'This placement test does not exist in this workspace.', 404);
        await activity(
          tx,
          request,
          access,
          'placement.observed',
          activityReason.placementObserved(PLACEMENT_FOLDER_TEXT[input.folder]),
          {
            type: 'workspace',
            id: access.workspaceId,
            label: 'Placement test',
          },
        );
        return placementView(tx, access);
      });
    },
  );

  // ----- Public one-click opt-out (RFC 8058) ----------------------------------
  //
  // A GET only shows a confirmation page; it never unsubscribes by itself. A
  // POST with the token (from that page or from a mail client's one-click
  // button) adds the address to the do-not-contact list. No login, no
  // scripts, no redirects; the token is never logged (logger scrubs the path).

  void app.register((scope, _options, ready) => {
    scope.addContentTypeParser(
      ['application/x-www-form-urlencoded', 'multipart/form-data'],
      { parseAs: 'string', bodyLimit: 2048 },
      (_request, body, done) => {
        done(null, String(body));
      },
    );
    const tokenParams = {
      type: 'object',
      properties: { token: { type: 'string', maxLength: 64 } },
      required: ['token'],
    } as const;

    scope.get<{ Params: { token: string } }>(
      `${API_PREFIX}/opt-out/:token`,
      { config: { rateLimit: { max: 30, timeWindow: 60_000 } }, schema: { params: tokenParams } },
      async (request, reply) => {
        reply
          .header('referrer-policy', 'no-referrer')
          .header('cache-control', 'no-store')
          .type('text/html; charset=utf-8');
        const token = request.params.token;
        const found = TOKEN.test(token) ? await lookup(token) : null;
        if (!found)
          return reply
            .status(404)
            .send(
              page(
                'This link is not valid',
                '<p>The link may be incomplete. You can also reply to the message and ask not to be contacted again.</p>',
              ),
            );
        if (found.usedAt)
          return page(
            'You will not hear from us again',
            '<p>Your request was already recorded. Nothing more will be sent to this address.</p>',
          );
        return page(
          'Stop receiving these messages?',
          `<p>Confirm, and this address will not be contacted again from this workspace.</p><form method="post"><input type="hidden" name="confirm" value="1"><button type="submit">Yes, stop contacting me</button></form>`,
        );
      },
    );

    scope.post<{ Params: { token: string }; Body: unknown }>(
      `${API_PREFIX}/opt-out/:token`,
      { config: { rateLimit: { max: 30, timeWindow: 60_000 } }, schema: { params: tokenParams } },
      async (request, reply) => {
        reply
          .header('referrer-policy', 'no-referrer')
          .header('cache-control', 'no-store')
          .type('text/html; charset=utf-8');
        const token = request.params.token;
        const body = typeof request.body === 'string' ? request.body : '';
        if (!TOKEN.test(token) || !asksToStop(request.headers['content-type'], body))
          return reply.status(400).send(page('Nothing was changed', '<p>Open the link again and confirm.</p>'));
        const tokenHash = createHash('sha256').update(token).digest('hex');
        const done = await withDbContext(db, { optOutTokenHash: tokenHash }, async (tx) => {
          const found = await findOptOutToken(tx, tokenHash);
          if (!found) return false;
          await useOptOutToken(tx, tokenHash);
          await withWorkspace(tx, found.workspaceId, async () => {
            const added = await addRecipientOptOut(tx, found.workspaceId, found.emailHash);
            await stopPendingOutreach(tx, found.workspaceId, found.emailHash);
            if (added)
              await recordActivity(tx, {
                workspaceId: found.workspaceId,
                actorUserId: null,
                actorName: 'Recipient',
                action: 'lead.opted_out',
                reason: activityReason.optedOut(),
                subjectType: 'workspace',
                subjectId: found.workspaceId,
                subjectLabel: 'Opt-out',
                correlationId: request.id,
              });
          });
          return true;
        });
        if (!done) return reply.status(404).send(page('This link is not valid', '<p>Nothing was changed.</p>'));
        return page(
          'You will not hear from us again',
          '<p>Your request is recorded. Nothing more will be sent to this address.</p>',
        );
      },
    );
    ready();
  });

  async function lookup(token: string) {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    return withDbContext(db, { optOutTokenHash: tokenHash }, (tx) => findOptOutToken(tx, tokenHash));
  }

  async function withWorkspace(tx: Transaction, workspaceId: string, fn: () => Promise<void>) {
    // The token named its workspace; only now is that workspace's context set.
    await setDbContext(tx, { workspaceId });
    await fn();
  }
}

const reservedLastDay = (tx: Transaction, workspaceId: string) => reservationTotal(tx, workspaceId);

/** "Sent today" for the header: confirmed sends since midnight in the workspace's reporting time zone. */
async function sentTodayFigures(tx: Transaction, workspaceId: string) {
  const chosen = await reportingTimeZone(tx, workspaceId);
  const zone = chosen && isValidTimeZone(chosen) ? chosen : 'UTC';
  const day = reportingDay(zone, Date.now());
  return {
    sentToday: await sentCount(tx, workspaceId, day.from, day.to),
    reportingDate: day.date,
    reportingTimeZone: zone,
    reportingTimeZoneChosen: zone === chosen,
  };
}
const listCampaignsRunning = (tx: Transaction, workspaceId: string) => runningCampaignIds(tx, workspaceId);

/** The address a reply goes to: the last person who wrote, or the conversation's lead. */
async function recipientFor(
  tx: Transaction,
  workspaceId: string,
  target: NonNullable<Awaited<ReturnType<typeof replyTarget>>>,
): Promise<string | null> {
  if (target.lastInbound?.from) return target.lastInbound.from;
  const first = target.leadIds[0];
  return first ? leadEmailKey(tx, workspaceId, first) : null;
}
