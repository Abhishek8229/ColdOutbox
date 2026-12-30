import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  DISPATCH_REASON_TEXT,
  OPT_OUT_FOOTER,
  PRE_SUBMIT_RETRY_SECONDS,
  RATE_LIMIT_RETRY_SECONDS,
  SAFETY_RULE,
  SUBMITTING_STALE_SECONDS,
  activityReason,
  can,
  classifySendFailure,
  externalEffectsPaused,
  followUpDueAt,
  gradualDailyLimit,
  insideWindow,
  isPersonalGoogleAddress,
  MIN_GAP_MS,
  isRole,
  limitReached,
  campaignGapMs,
  normalizeSettings,
  sharedGapMs,
  nextSendTime,
  safetyVerdict,
  stepBlockingReasons,
  scopeLimit,
  sealingContext,
  spacingMinutes,
  withOptOutFooter,
  websiteLinkHold,
  type EligibilityReason,
  type LimitPolicy,
  type SequenceStep,
  needsContactBasis,
  type ActivityAction,
} from '@coldoutbox/core';
import {
  addSentIdentifiers,
  armIntent,
  attemptStillOpen,
  cancelOpenSteps,
  leadRemovedBeforeSubmit,
  RECOVERY_LATE_MS,
  claimDueIntentToken,
  claimStillHeld,
  completeIfDone,
  deferDueMailboxMessages,
  dueIntents,
  getInstallationHold,
  getOperationState,
  enqueueMailboxSync,
  evaluate,
  freezeGradual,
  getCampaign,
  getIntent,
  getSendingState,
  globalLimitsFor,
  hasChosenLimit,
  gradualWarning,
  hasReplySince,
  holdLaterSteps,
  holdMailboxForRestriction,
  insertOptOutToken,
  isSuppressed,
  isTestAddress,
  leadAddressExists,
  leadIntents,
  limitFreesAt,
  linkManualConversations,
  loadContext,
  loadCredential,
  lockCampaignForDispatch,
  lockReservations,
  mailboxForSending,
  manualAttribution,
  type ManualAttribution,
  manualFingerprint,
  recipientRestriction,
  manualContactBasis,
  replyHold,
  renderManual,
  followUpSyncProblem,
  mailboxSyncFreshness,
  markIntentSent,
  markSubmitting,
  markUncertain,
  memberMaySend,
  newLeadReplies,
  notify,
  parkIntent,
  placeMessage,
  recordAccepted,
  recordActivity,
  recordNotAccepted,
  recoverMailboxSchedule,
  releaseClaims,
  releaseFinishedClaims,
  repliedOpenSteps,
  rescheduleIntent,
  reservationCounts,
  revertSubmitting,
  runningCampaignIds,
  safetySample,
  saveCredential,
  sentEvidence,
  setIntentMessageId,
  setIntentState,
  setRunState,
  staleSubmissions,
  stopMailbox,
  suppressedOpenSteps,
  withDbContext,
  type Database,
  type IntentRow,
  type PgBoss,
  type Transaction,
} from '@coldoutbox/db';
import { isMailSendError, type MailProviders, type MailSender, type OutboundMessage } from '@coldoutbox/providers';
import type { Logger, MailboxSettings } from '@coldoutbox/runtime';
import { absenceEnd, absenceWait } from './absence-wait.ts';
import { runMailboxSync, type MailboxSyncDeps } from './mailbox-sync.ts';
import { senderAuthentication, senderUnauthenticated } from './sender-authentication.ts';

/**
 * S06 dispatch. The worker is the only code that submits mail: campaign
 * steps, manual replies and placement tests all come through here and meet
 * the same checks (ARCHITECTURE.md, "What the worker does").
 *
 * 1. Refresh the mailbox before a follow-up, so a reply that arrived is seen.
 * 2. In one short transaction, with the workspace's reservations serialized,
 *    the stop row share-locked and the intent row locked: repeat every check
 *    (stop, campaign state, mailbox, send permission, holds, do-not-contact,
 *    eligibility, the exact approved version, previous step evidence, replies,
 *    the sending window, every limit, spacing) and either change nothing or
 *    commit "submitting" with the reservation and an open attempt.
 * 3. Re-read the stop just before the call; if it moved, nothing was sent and
 *    the intent goes back.
 * 4. Submit once. Library retries are off. Record accepted, refused or
 *    uncertain. An uncertain outcome is held and never retried; a crash leaves
 *    "submitting", which a watchdog turns into uncertain.
 * 5. Follow-ups are scheduled only after mailbox sync shows the previous step
 *    in the Sent folder, in its conversation.
 */

export interface DispatchDeps {
  db: Database;
  boss: PgBoss;
  providers: MailProviders;
  settings: MailboxSettings;
  logger: Logger;
  workerId: string;
  /** https origin for one-click opt-out links, or null (the reply-to-stop line is always there). */
  publicOrigin: string | null;
  sync: MailboxSyncDeps;
  /** Whether this server runs DNS checks, so old domain evidence can be refreshed before a campaign message. */
  domainChecks?: boolean;
  /** Tests replace the clock. */
  now?: () => number;
}

export type DispatchOutcome =
  | 'skipped'
  | 'parked'
  | 'held'
  | 'cancelled'
  | 'rescheduled'
  | 'accepted'
  | 'refused'
  | 'uncertain'
  | 'not_submitted'
  | 'confirmed';

const minutes = (n: number) => n * 60_000;
const reasonOf = (code: string) => code.slice(0, 60);

const HOLD_FOR: Partial<Record<EligibilityReason, string>> = {
  recipient_hold: 'recipient_hold',
  company_hold: 'recipient_hold',
  sender_hold: 'sender_hold',
  sender_domain_hold: 'sender_domain_hold',
  sender_unavailable: 'sender_unavailable',
};

type Decision =
  | { kind: 'done'; outcome: DispatchOutcome }
  | {
      kind: 'submit';
      intent: IntentRow;
      attemptId: string;
      stopVersion: number;
      provider: 'google' | 'microsoft';
      fromName: string | null;
      replyToProviderMessageId: string | null;
      threadId: string | null;
      inReplyTo: string | null;
      references: string[];
      /** Compose only: website attribution of the confirmed manual email, or null. */
      attribution: ManualAttribution | null;
    };

async function activity(
  tx: Transaction,
  workspaceId: string,
  action: ActivityAction,
  reason: string,
  subject: { type: 'campaign' | 'mailbox' | 'conversation' | 'workspace'; id: string; label: string },
  correlation: string,
) {
  await recordActivity(tx, {
    workspaceId,
    actorUserId: null,
    actorName: 'ColdOutbox',
    action,
    reason,
    subjectType: subject.type,
    subjectId: subject.id,
    subjectLabel: subject.label.slice(0, 200),
    correlationId: correlation.slice(0, 64),
  });
}

/** Hold, cancel or reschedule the intent and report it. */
async function settle(
  tx: Transaction,
  intent: IntentRow,
  how:
    | { kind: 'hold'; reason: string }
    | { kind: 'cancel'; reason: string; allSteps?: boolean }
    | { kind: 'later'; at: Date; reason?: string },
): Promise<DispatchOutcome> {
  if (how.kind === 'later') {
    await rescheduleIntent(tx, intent.workspaceId, intent.id, how.at, how.reason ?? null);
    return 'rescheduled';
  }
  if (how.kind === 'hold') {
    await setIntentState(tx, intent.workspaceId, intent.id, { status: 'held', reason: reasonOf(how.reason) });
    if (intent.kind === 'campaign' && intent.campaignId && intent.leadId)
      await holdLaterSteps(tx, {
        workspaceId: intent.workspaceId,
        campaignId: intent.campaignId,
        leadId: intent.leadId,
        reason: 'previous_step_unconfirmed',
      });
    return 'held';
  }
  if (how.allSteps && intent.kind === 'campaign') {
    await cancelOpenSteps(tx, {
      workspaceId: intent.workspaceId,
      emailHash: intent.emailHash,
      reason: reasonOf(how.reason),
    });
  } else if (intent.kind === 'campaign' && intent.campaignId && intent.leadId) {
    await cancelOpenSteps(tx, {
      workspaceId: intent.workspaceId,
      campaignId: intent.campaignId,
      leadId: intent.leadId,
      reason: reasonOf(how.reason),
    });
  } else {
    await setIntentState(tx, intent.workspaceId, intent.id, { status: 'cancelled', reason: reasonOf(how.reason) });
  }
  if (intent.kind === 'campaign' && intent.campaignId && intent.leadId)
    await releaseClaims(tx, {
      workspaceId: intent.workspaceId,
      campaignId: intent.campaignId,
      leadId: intent.leadId,
      reason: reasonOf(how.reason),
    });
  return 'cancelled';
}

/**
 * A wait that belongs to the mailbox, not the person: the campaign's other due messages from it wait with this
 * one, so a backlog does not take up the dispatcher while other mail could go.
 */
async function waitWithMailbox(
  tx: Transaction,
  intent: IntentRow,
  wait: { at: Date; reason: string; now: number; pacing: boolean },
): Promise<DispatchOutcome> {
  const outcome = await settle(tx, intent, { kind: 'later', at: wait.at, reason: wait.reason });
  if (intent.kind === 'campaign' && intent.campaignId)
    await deferDueMailboxMessages(tx, {
      workspaceId: intent.workspaceId,
      campaignId: intent.campaignId,
      mailboxId: intent.mailboxId,
      simulated: intent.simulated,
      now: new Date(wait.now),
      until: wait.at,
      reason: wait.reason,
      replanBefore: wait.pacing ? new Date(wait.now - RECOVERY_LATE_MS) : null,
    });
  return outcome;
}

/** Step 2: every check, then either nothing or a committed "submitting". */
async function decide(deps: DispatchDeps, workspaceId: string, intentId: string, claim?: string): Promise<Decision> {
  const now = deps.now?.() ?? Date.now();
  const outbound = deps.settings.outbound;
  return withDbContext(deps.db, { workspaceId }, async (tx) => {
    await lockReservations(tx, workspaceId);
    const state = await getSendingState(tx, workspaceId, 'share');
    const intent = await getIntent(tx, workspaceId, intentId, { lock: true });
    if (!intent) return { kind: 'done', outcome: 'skipped' };
    // A claim is only good while it is still the intent's schedule entry. If another worker re-planned the
    // mailbox, a resume re-armed it, or the lease expired and someone else claimed it, this decision is stale:
    // change nothing and let the current entry decide at its own time. Checked under the reservation lock
    // with the entry locked, so it cannot move again before this transaction commits.
    if (claim !== undefined && !(await claimStillHeld(tx, workspaceId, intent.id, claim)))
      return { kind: 'done', outcome: 'skipped' };

    // Watchdogs: an in-flight submission without an outcome, or an accepted message awaiting the Sent folder.
    if (intent.status === 'submitting') {
      const age = now - Date.parse(intent.submittedAt ?? intent.updatedAt);
      if (age < SUBMITTING_STALE_SECONDS * 1000) {
        await armIntent(tx, workspaceId, intent.id, new Date(now + SUBMITTING_STALE_SECONDS * 1000 - age + 1000));
        return { kind: 'done', outcome: 'rescheduled' };
      }
      await markUncertain(tx, workspaceId, intent.id);
      await uncertainEffects(tx, intent, 'no_outcome_recorded');
      return { kind: 'done', outcome: 'uncertain' };
    }
    if (intent.status === 'accepted') {
      // A placement test goes to an address that is not a lead: sync never confirms it, so nothing watches it.
      if (intent.kind === 'placement_test') {
        await parkIntent(tx, workspaceId, intent.id);
        return { kind: 'done', outcome: 'skipped' };
      }
      await enqueueMailboxSync(tx, deps.boss, workspaceId, intent.mailboxId, { startAfterSeconds: 1 });
      const age = now - Date.parse(intent.acceptedAt ?? intent.updatedAt);
      if (age < 86_400_000) await armIntent(tx, workspaceId, intent.id, new Date(now + minutes(15)));
      // A manual email to someone who is not a lead is not kept by mailbox sync: it stays "accepted", honestly.
      else if (intent.kind === 'manual') await parkIntent(tx, workspaceId, intent.id);
      else {
        await parkIntent(tx, workspaceId, intent.id);
        await notify(tx, workspaceId, {
          kind: 'send_uncertain',
          severity: 'warning',
          title: 'A sent message is not in the Sent folder yet',
          body: 'The provider accepted a message a day ago, but mailbox sync has not shown it in the Sent folder. Its follow-ups wait. Check the mailbox.',
          link: intent.campaignId ? `/w/${workspaceId}/campaigns/${intent.campaignId}/sending` : null,
          dedupeKey: `accepted-unseen:${intent.id}`,
        });
      }
      return { kind: 'done', outcome: 'rescheduled' };
    }
    if (intent.status !== 'scheduled') {
      await parkIntent(tx, workspaceId, intent.id);
      return { kind: 'done', outcome: 'skipped' };
    }
    // The workspace stop parks everything; resuming re-arms it. A quarantine always comes with the stop.
    if (state.stoppedAt) {
      await parkIntent(tx, workspaceId, intent.id);
      return { kind: 'done', outcome: 'parked' };
    }
    // S09: nothing goes during an installation hold or while sending is off. Ending either re-arms nothing, so the
    // message stays on the schedule and is looked at again shortly.
    if (outbound === 'off' || externalEffectsPaused(await getOperationState(tx, workspaceId))) {
      const at = Math.max(now + minutes(1), intent.dueAt ? Date.parse(intent.dueAt) : 0);
      await armIntent(tx, workspaceId, intent.id, new Date(at));
      return { kind: 'done', outcome: 'parked' };
    }
    if (intent.simulated !== (outbound === 'simulated'))
      return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'mailbox_mode_mismatch' }) };
    const mailbox = await mailboxForSending(tx, workspaceId, intent.mailboxId);
    if (!mailbox || mailbox.status !== 'connected')
      return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'sender_unavailable' }) };
    if (mailbox.simulated !== (outbound === 'simulated'))
      return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'mailbox_mode_mismatch' }) };
    if (!mailbox.canSend)
      return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'sender_no_send_permission' }) };
    if (mailbox.held)
      return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'sender_hold' }) };
    if (mailbox.domainHeld)
      return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'sender_domain_hold' }) };
    // Real sending only under a daily limit someone chose for this mailbox or its domain.
    if (outbound === 'live' && !(await hasChosenLimit(tx, workspaceId, intent.senderEmail, intent.senderDomain)))
      return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'limits_not_set' }) };
    if (await isSuppressed(tx, workspaceId, intent.emailHash))
      return {
        kind: 'done',
        outcome:
          intent.kind === 'campaign'
            ? await settle(tx, intent, { kind: 'cancel', reason: 'do_not_contact', allSteps: true })
            : await settle(tx, intent, { kind: 'hold', reason: 'do_not_contact' }),
      };

    // Global limits, read fresh under the reservation lock (a change to them takes the same lock), for
    // every kind of message: campaign steps, manual replies and inbox tests alike.
    const global = await globalLimitsFor(tx, workspaceId, intent.senderEmail, intent.senderDomain);
    let policy: LimitPolicy = {
      workspaceDaily: state.dailyLimit,
      mailboxDaily: global.mailbox,
      domainDaily: global.domain,
      campaign: null,
    };
    let spacing = 0;
    let ownSpacing = 0;
    let threadId: string | null = intent.providerThreadId;
    let inReplyTo: string | null = intent.inReplyTo;
    let references: string[] = intent.referenceIds;
    let replyTo: string | null = intent.replyToProviderMessageId;
    let calendar: ReturnType<typeof normalizeSettings> | null = null;
    let attribution: ManualAttribution | null = null;

    if (intent.kind === 'campaign' && intent.campaignId && intent.leadId && intent.step) {
      const runState = await lockCampaignForDispatch(tx, workspaceId, intent.campaignId);
      if (runState === 'cancelled')
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'cancel', reason: 'campaign_cancelled' }) };
      if (runState !== 'running') {
        await parkIntent(tx, workspaceId, intent.id);
        return { kind: 'done', outcome: 'parked' };
      }
      const campaign = await getCampaign(tx, workspaceId, intent.campaignId);
      if (!campaign) return { kind: 'done', outcome: 'skipped' };
      const ctx = await loadContext(tx, campaign);
      calendar = ctx.settings;
      const allowanceToday = gradualDailyLimit(
        ctx.settings,
        campaign.launchedAt ? Date.parse(campaign.launchedAt) : null,
        campaign.gradualFrozenAt ? Date.parse(campaign.gradualFrozenAt) : null,
        now,
      );
      // Sending patterns: a message found well past its planned time means the worker, the server or the
      // campaign was stopped for a while. Re-plan the rest of this mailbox's schedule once, by the pattern,
      // instead of releasing the backlog together. Under the reservation lock, so it never runs twice at once;
      // afterwards nothing is overdue, so it does not repeat on the next tick.
      // A message carried past an earlier re-plan's chunk ('replan_pending') continues the re-plan here, at
      // the opening it was parked at, so a long backlog keeps moving one bounded chunk at a time.
      const late = intent.dueAt !== null && now - Date.parse(intent.dueAt) > RECOVERY_LATE_MS;
      const continues = intent.reason === 'replan_pending' && intent.dueAt !== null && Date.parse(intent.dueAt) <= now;
      if (ctx.settings.pacing && (late || continues)) {
        const result = await recoverMailboxSchedule(tx, {
          workspaceId,
          campaignId: intent.campaignId,
          mailboxId: intent.mailboxId,
          settings: ctx.settings,
          now,
          campaignAllowance: allowanceToday,
          armed: true,
        });
        const fresh = result.moved + result.ended > 0 ? await getIntent(tx, workspaceId, intent.id) : null;
        if (result.moved + result.ended > 0)
          deps.logger.info({ campaignId: intent.campaignId, ...result }, 'sending schedule re-planned after a delay');
        if (fresh?.status === 'held') return { kind: 'done', outcome: 'held' };
        if (fresh?.status === 'scheduled' && fresh.dueAt && Date.parse(fresh.dueAt) > now)
          return { kind: 'done', outcome: 'rescheduled' };
      }
      // A direct call for a message a re-plan has moved later (the dispatcher's claim check covers its own
      // workers): keep the new time.
      if (
        ctx.settings.pacing &&
        (intent.reason === 'replanned' || intent.reason === 'replan_pending') &&
        intent.dueAt &&
        Date.parse(intent.dueAt) > now + 1000
      ) {
        await armIntent(tx, workspaceId, intent.id, new Date(intent.dueAt));
        return { kind: 'done', outcome: 'rescheduled' };
      }
      const [r] = await evaluate(tx, ctx, { leadIds: [intent.leadId], only: true });
      if (!r)
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'cancel', reason: 'removed_from_campaign' }) };
      if (r.eligibility.status === 'blocked')
        return {
          kind: 'done',
          outcome: await settle(tx, intent, { kind: 'cancel', reason: 'blocked', allSteps: true }),
        };
      const left = stepBlockingReasons(r.eligibility.reasons, intent.step);
      if (left.length > 0) {
        // A dated absence ends by itself: the message waits for the return date instead of needing a person.
        const wait = await absenceWait(tx, {
          intent,
          reasons: left,
          settings: ctx.settings,
          campaignAllowance: allowanceToday,
          now,
        });
        if (wait) return { kind: 'done', outcome: await settle(tx, intent, wait) };
        const first = left[0];
        const reason = (first ? HOLD_FOR[first] : undefined) ?? 'not_eligible';
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason }) };
      }
      // Never switch mailboxes for a message, even when the assignment changed.
      if (r.sender?.id !== intent.mailboxId)
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'sender_changed' }) };
      const step = r.steps.find((s) => s.step === intent.step);
      if (step && step.attribution.problems.length > 0)
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'website_link_changed' }) };
      if (!step || step.state !== 'approved' || step.fingerprint !== intent.fingerprint)
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'approval_changed' }) };
      // Mailbox website attribution: the approved text is sent as written (plain text, no rewriting). The
      // fingerprint covers the resolved link; this checks it once more against the mailbox that actually
      // sends: no placeholder left, its own link at most once, no other mailbox's link. Never swapped.
      const ownLink = ctx.attribution.links.get(intent.mailboxId) ?? null;
      const linkHold = websiteLinkHold(intent.body, ownLink, ctx.attribution.hosts);
      if (linkHold)
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'website_link_changed' }) };

      const all = await leadIntents(tx, workspaceId, intent.campaignId, intent.leadId);
      const first = all.find((i) => i.step === 'initial');
      let previousSentAt: number | null = null;
      if (intent.step !== 'initial') {
        const previous = all.find((i) => i.step === (intent.step === 'follow_up_2' ? 'follow_up_1' : 'initial'));
        if (!previous || previous.status === 'cancelled')
          return {
            kind: 'done',
            outcome: await settle(tx, intent, { kind: 'cancel', reason: 'previous_step_cancelled' }),
          };
        if (previous.status === 'accepted')
          return {
            kind: 'done',
            outcome: await settle(tx, intent, {
              kind: 'later',
              at: new Date(now + minutes(15)),
              reason: 'waiting_for_sent_folder',
            }),
          };
        if (previous.status === 'failed')
          return {
            kind: 'done',
            outcome: await settle(tx, intent, { kind: 'cancel', reason: 'previous_step_failed' }),
          };
        // Without a sent time the delay cannot be measured.
        if (previous.status !== 'sent' || !previous.sentAt)
          return {
            kind: 'done',
            outcome: await settle(tx, intent, { kind: 'hold', reason: 'previous_step_unconfirmed' }),
          };
        previousSentAt = Date.parse(previous.sentAt);
        if (!previous.providerThreadId || !previous.internetMessageId || !previous.conversationId)
          return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'no_thread' }) };
        // A failed or unfinished refresh may still hold a reply or refusal.
        const unread = followUpSyncProblem(await mailboxSyncFreshness(tx, workspaceId, intent.mailboxId), now);
        if (unread?.kind === 'wait')
          return {
            kind: 'done',
            outcome: await settle(tx, intent, {
              kind: 'later',
              at: new Date(unread.until),
              reason: 'waiting_for_sync',
            }),
          };
        if (unread)
          return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'sync_incomplete' }) };
        // Same thread: Gmail thread ID and reply headers; Graph createReply on the previous message.
        threadId = previous.providerThreadId;
        inReplyTo = previous.internetMessageId;
        references = [...previous.referenceIds, ...(previous.internetMessageId ? [previous.internetMessageId] : [])];
        replyTo = mailbox.provider === 'microsoft' ? previous.providerMessageId : null;
      }
      if (first?.submittedAt) {
        const replied = await hasReplySince(tx, {
          workspaceId,
          leadId: intent.leadId,
          since: first.submittedAt,
          conversationId: first.conversationId,
        });
        if (replied) return { kind: 'done', outcome: await settle(tx, intent, { kind: 'cancel', reason: 'replied' }) };
      }
      // The safety rule, checked here too, not only after sync.
      const sample = await safetySample(tx, workspaceId, intent.campaignId, SAFETY_RULE.window);
      const verdict = safetyVerdict(sample.hashes, sample.failures, sample.reviewed);
      if (verdict.verdict === 'pause') {
        await safetyPause(tx, workspaceId, intent.campaignId, campaign.name, verdict, sample.reviewed);
        return { kind: 'done', outcome: 'parked' };
      }
      // A follow-up also waits out its delay after the previous step's sent time, whatever armed it (a resume, a
      // release or a direct call). Null: the calendar ends before the delay does.
      const earliest = previousSentAt === null ? now : followUpDueAt(ctx.settings, intent.step, previousSentAt);
      const early = earliest !== null && earliest > now;
      if (earliest === null || early || !insideWindow(ctx.settings, now)) {
        const next = earliest === null || early ? earliest : nextSendTime(ctx.settings, now);
        if (next === null)
          return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'schedule_ended' }) };
        // A time already planned at or after the delay stands: the delay never moves a message earlier.
        const planned = intent.dueAt ? Date.parse(intent.dueAt) : 0;
        if (early && planned >= next) {
          await armIntent(tx, workspaceId, intent.id, new Date(planned));
          return { kind: 'done', outcome: 'rescheduled' };
        }
        // With a sending pattern, a message outside the hours (the hours were changed, or it was deferred)
        // takes a free place in the next period instead of everyone waiting for the same opening minute.
        const placed = ctx.settings.pacing
          ? await placeMessage(tx, {
              workspaceId,
              campaignId: intent.campaignId,
              intentId: intent.id,
              mailboxId: intent.mailboxId,
              settings: ctx.settings,
              notBefore: next,
              campaignAllowance: allowanceToday,
            })
          : null;
        return {
          kind: 'done',
          outcome: await settle(tx, intent, {
            kind: 'later',
            at: new Date(placed?.at ?? next),
            ...(placed?.pending ? { reason: 'replan_pending' } : {}),
          }),
        };
      }
      // The launch gate on the current DNS evidence: it may have changed since this was scheduled. The message
      // stays scheduled (its follow-ups wait with it) and is looked at again.
      if (outbound === 'live') {
        const auth = await senderAuthentication(tx, {
          workspaceId,
          domain: intent.senderDomain,
          now,
          boss: deps.boss,
          refresh: deps.domainChecks === true,
        });
        if (auth)
          return {
            kind: 'done',
            outcome: await waitWithMailbox(tx, intent, {
              at: new Date(nextSendTime(ctx.settings, auth.retryAt) ?? auth.retryAt),
              reason: auth.reason,
              now,
              pacing: Boolean(ctx.settings.pacing),
            }),
          };
      }
      policy = {
        workspaceDaily: state.dailyLimit,
        mailboxDaily: global.mailbox,
        domainDaily: global.domain,
        campaign: {
          mailboxDaily: ctx.settings.limits.mailboxDaily,
          domainDaily: ctx.settings.limits.domainDaily,
          campaignDaily: allowanceToday,
          companyDaily: intent.companyKey ? ctx.settings.limits.companyDaily : null,
        },
      };
      // A sending pattern plans its own times. Here the mailbox keeps the shared two-minute gap after any
      // campaign's message, and a custom interval also keeps its own minimum after this campaign's previous
      // message from the mailbox (not after other campaigns'). Campaigns saved before patterns keep the
      // original fixed pace, measured after any campaign's message as before.
      spacing = ctx.settings.pacing ? sharedGapMs(ctx.settings) / 60_000 : spacingMinutes(ctx.settings);
      ownSpacing = campaignGapMs(ctx.settings) / 60_000;
    } else if (intent.kind === 'reply' || intent.kind === 'placement_test') {
      // The person who confirmed it must still be allowed to send it now.
      const member = intent.requestedBy
        ? await memberMaySend(tx, workspaceId, intent.requestedBy, intent.mailboxId)
        : null;
      const permission = intent.kind === 'reply' ? 'inbox.reply' : 'placement.test';
      const allowed = member && isRole(member.role) && can(member.role, permission);
      if (!allowed && intent.kind === 'reply')
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'not_authorized' }) };
      if (intent.kind === 'reply') {
        const hold = await replyHold(tx, workspaceId, intent.emailHash, intent.recipientEmail);
        if (hold) return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: hold }) };
      }
      if (intent.kind === 'placement_test') {
        const ok =
          (await isTestAddress(tx, workspaceId, intent.recipientEmail)) &&
          !(await leadAddressExists(tx, workspaceId, intent.recipientEmail)) &&
          !isPersonalGoogleAddress(intent.recipientEmail);
        if (!ok)
          return {
            kind: 'done',
            outcome: await settle(tx, intent, { kind: 'hold', reason: 'test_address_not_allowed' }),
          };
        if (!member || !isRole(member.role) || !can(member.role, 'placement.test'))
          return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'not_authorized' }) };
      }
    } else if (intent.kind === 'manual') {
      // Never earlier than the time the person chose, whatever armed it (a resume, recovery or a direct call).
      if (intent.dueAt && Date.parse(intent.dueAt) > now + 1000) {
        await armIntent(tx, workspaceId, intent.id, new Date(intent.dueAt));
        return { kind: 'done', outcome: 'rescheduled' };
      }
      // The person who confirmed it must still be allowed to send from this mailbox now.
      const member = intent.requestedBy
        ? await memberMaySend(tx, workspaceId, intent.requestedBy, intent.mailboxId)
        : null;
      if (!member || !isRole(member.role) || !can(member.role, 'compose.send'))
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'not_authorized' }) };
      // Bounce protection and holds on the person (do-not-contact was checked above).
      const restriction = await recipientRestriction(tx, workspaceId, intent.emailHash, intent.recipientEmail);
      if (restriction)
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: restriction }) };
      const missing = await manualBasisProblem(tx, intent);
      if (missing) return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: missing }) };
      // Exactly what was confirmed: the sender, its display name, the text and the website links as previewed.
      const attr = await manualAttribution(tx, workspaceId, intent.mailboxId);
      const rendered = renderManual(intent.body, attr);
      const fingerprint = manualFingerprint({
        senderEmail: intent.senderEmail,
        fromName: mailbox.displayName,
        recipient: intent.recipientEmail,
        subject: intent.subject,
        rendered,
      });
      if (fingerprint !== intent.fingerprint)
        return { kind: 'done', outcome: await settle(tx, intent, { kind: 'hold', reason: 'confirmation_changed' }) };
      attribution = attr && rendered.links.length > 0 ? attr : null;
      // Global limits, plus one message per person per rolling day and the shared mailbox gap, as campaigns keep.
      policy = { ...policy, contactLimit: true };
      spacing = MIN_GAP_MS / 60_000;
    } else {
      return { kind: 'done', outcome: 'skipped' };
    }

    const counts = await reservationCounts(tx, {
      workspaceId,
      intentId: intent.id,
      mailboxId: intent.mailboxId,
      senderEmail: intent.senderEmail,
      senderDomain: intent.senderDomain,
      campaignId: intent.campaignId,
      companyKey: intent.companyKey,
      emailHash: intent.emailHash,
    });
    const limited = limitReached(counts, policy);
    if (limited) {
      // Delay to a later allowed time; never move it to another mailbox. With a sending pattern, wait exactly
      // until the rolling 24-hour window has room again (not a fixed half hour), so deferred messages keep
      // their place in the day instead of bunching up.
      let later = now + minutes(30);
      if (calendar?.pacing || intent.kind === 'manual') {
        const frees = await limitFreesAt(tx, {
          workspaceId,
          intentId: intent.id,
          scope: limited,
          limit: scopeLimit(limited, policy),
          mailboxId: intent.mailboxId,
          senderEmail: intent.senderEmail,
          senderDomain: intent.senderDomain,
          campaignId: intent.campaignId,
          companyKey: intent.companyKey,
          emailHash: intent.emailHash,
        });
        if (frees !== null) later = Math.max(now + 1000, frees + 1000);
      }
      const at = calendar ? (nextSendTime(calendar, later) ?? later) : later;
      const wait = { at: new Date(at), reason: `limit_${limited}`, now, pacing: Boolean(calendar?.pacing) };
      return {
        kind: 'done',
        // A company's or a person's limit holds only that recipient back.
        outcome:
          limited === 'company' || limited === 'contact'
            ? await settle(tx, intent, { kind: 'later', at: wait.at, reason: wait.reason })
            : await waitWithMailbox(tx, intent, wait),
      };
    }
    const sharedFree = spacing > 0 && counts.lastMailboxAt ? counts.lastMailboxAt.getTime() + minutes(spacing) : 0;
    const ownFree =
      ownSpacing > 0 && counts.lastCampaignMailboxAt ? counts.lastCampaignMailboxAt.getTime() + minutes(ownSpacing) : 0;
    if (now < sharedFree || now < ownFree) {
      const at = Math.max(sharedFree, ownFree);
      return {
        kind: 'done',
        outcome: await waitWithMailbox(tx, intent, {
          at: new Date(at),
          reason: 'spacing',
          now,
          pacing: Boolean(calendar?.pacing),
        }),
      };
    }

    const attemptId = await markSubmitting(tx, {
      workspaceId,
      intentId: intent.id,
      attemptNo: intent.attempts + 1,
      stopVersion: state.stopVersion,
      workerId: deps.workerId,
      watchdogSeconds: SUBMITTING_STALE_SECONDS,
    });
    return {
      kind: 'submit',
      intent,
      attemptId,
      stopVersion: state.stopVersion,
      provider: mailbox.provider,
      fromName: mailbox.displayName,
      replyToProviderMessageId: replyTo,
      threadId,
      inReplyTo,
      references,
      attribution,
    };
  });
}

type LateProblem =
  | { kind: 'wait'; reason: string; until?: number }
  | { kind: 'hold'; reason: string }
  | { kind: 'cancel'; reason: string; allSteps?: boolean };

/** A manual email goes only with recorded permission or after the person wrote first. */
async function manualBasisProblem(tx: Transaction, intent: IntentRow): Promise<string | null> {
  const state = await manualContactBasis(tx, intent.workspaceId, intent.emailHash, intent.recipientEmail);
  if (!needsContactBasis(state)) return null;
  return state === 'expired' ? 'permission_expired' : 'no_permission';
}

/** What changed about this message since it was reserved, or null when it may still be submitted. */
async function changedSinceDecision(
  tx: Transaction,
  intent: IntentRow,
  decision: Extract<Decision, { kind: 'submit' }>,
  outbound: MailboxSettings['outbound'],
  now: number,
): Promise<LateProblem | null> {
  const { workspaceId } = intent;
  const state = await getSendingState(tx, workspaceId);
  if (state.stoppedAt || state.stopVersion !== decision.stopVersion)
    return { kind: 'wait', reason: 'stopped_before_submit' };
  // An installation hold (maintenance or recovery) or a quarantine does not move the stop version.
  if (externalEffectsPaused(await getOperationState(tx, workspaceId)))
    return { kind: 'wait', reason: 'stopped_before_submit' };
  const runState =
    intent.kind === 'campaign' && intent.campaignId
      ? await lockCampaignForDispatch(tx, workspaceId, intent.campaignId)
      : 'running';
  if (runState === 'cancelled') return { kind: 'cancel', reason: 'campaign_cancelled' };
  if (runState !== 'running') return { kind: 'wait', reason: 'stopped_before_submit' };
  if (await isSuppressed(tx, workspaceId, intent.emailHash))
    return intent.kind === 'campaign'
      ? { kind: 'cancel', reason: 'do_not_contact', allSteps: true }
      : { kind: 'hold', reason: 'do_not_contact' };
  // A lead deleted or archived during preparation, with the same outcome as the check before it.
  if (await leadRemovedBeforeSubmit(tx, intent))
    return intent.kind === 'campaign'
      ? { kind: 'cancel', reason: 'lead_deleted' }
      : { kind: 'hold', reason: 'lead_deleted' };
  const mailbox = await mailboxForSending(tx, workspaceId, intent.mailboxId);
  if (!mailbox || mailbox.status !== 'connected' || !mailbox.canSend)
    return { kind: 'hold', reason: 'sender_unavailable' };
  if (mailbox.held) return { kind: 'hold', reason: 'sender_hold' };
  if (mailbox.domainHeld) return { kind: 'hold', reason: 'sender_domain_hold' };
  if (outbound === 'live' && !(await hasChosenLimit(tx, workspaceId, intent.senderEmail, intent.senderDomain)))
    return { kind: 'hold', reason: 'limits_not_set' };

  // The person who confirmed a message must still be allowed to send it.
  if (intent.kind !== 'campaign') {
    const member = intent.requestedBy
      ? await memberMaySend(tx, workspaceId, intent.requestedBy, intent.mailboxId)
      : null;
    const permission =
      intent.kind === 'manual' ? 'compose.send' : intent.kind === 'reply' ? 'inbox.reply' : 'placement.test';
    if (!member || !isRole(member.role) || !can(member.role, permission))
      return { kind: 'hold', reason: 'not_authorized' };
  }
  if (intent.kind === 'placement_test') {
    const ok =
      (await isTestAddress(tx, workspaceId, intent.recipientEmail)) &&
      !(await leadAddressExists(tx, workspaceId, intent.recipientEmail)) &&
      !isPersonalGoogleAddress(intent.recipientEmail);
    return ok ? null : { kind: 'hold', reason: 'test_address_not_allowed' };
  }
  if (intent.kind === 'reply') {
    const hold = await replyHold(tx, workspaceId, intent.emailHash, intent.recipientEmail);
    return hold ? { kind: 'hold', reason: hold } : null;
  }
  if (intent.kind === 'manual') {
    const restriction = await recipientRestriction(tx, workspaceId, intent.emailHash, intent.recipientEmail);
    const problem = restriction ?? (await manualBasisProblem(tx, intent));
    return problem ? { kind: 'hold', reason: problem } : null;
  }
  if (!intent.campaignId || !intent.leadId || !intent.step) return null;

  const first = (await leadIntents(tx, workspaceId, intent.campaignId, intent.leadId)).find(
    (i) => i.step === 'initial',
  );
  if (
    first?.submittedAt &&
    intent.step !== 'initial' &&
    (await hasReplySince(tx, {
      workspaceId,
      leadId: intent.leadId,
      since: first.submittedAt,
      conversationId: first.conversationId,
    }))
  )
    return { kind: 'cancel', reason: 'replied' };
  const campaign = await getCampaign(tx, workspaceId, intent.campaignId);
  if (!campaign) return { kind: 'cancel', reason: 'removed_from_campaign' };
  const [r] = await evaluate(tx, await loadContext(tx, campaign), { leadIds: [intent.leadId], only: true });
  if (!r) return { kind: 'cancel', reason: 'removed_from_campaign' };
  if (r.eligibility.status === 'blocked') return { kind: 'cancel', reason: 'blocked', allSteps: true };
  const blocking = stepBlockingReasons(r.eligibility.reasons, intent.step);
  const [reason] = blocking;
  // A dated absence that arrived meanwhile: put it back; the next decision plans it after the return date.
  if (reason && (await absenceEnd(tx, intent, blocking)))
    return { kind: 'wait', reason: 'waiting_for_return', until: now + 1000 };
  if (reason) return { kind: 'hold', reason: HOLD_FOR[reason] ?? 'not_eligible' };
  const step = r.steps.find((s) => s.step === intent.step);
  if (r.sender?.id !== intent.mailboxId) return { kind: 'hold', reason: 'sender_changed' };
  if (!step || step.state !== 'approved' || step.fingerprint !== intent.fingerprint)
    return { kind: 'hold', reason: 'approval_changed' };
  // A check that failed while this was being prepared: put it back; the next decision records the wait.
  if (outbound === 'live' && (await senderUnauthenticated(tx, workspaceId, intent.senderDomain, now)))
    return { kind: 'wait', reason: 'domain_unauthenticated', until: now + 1000 };
  if (intent.step === 'initial') return null;
  // A refresh that failed or stayed unfinished while this follow-up was being prepared.
  const unread = followUpSyncProblem(await mailboxSyncFreshness(tx, workspaceId, intent.mailboxId), now);
  if (!unread) return null;
  return unread.kind === 'wait'
    ? { kind: 'wait', reason: 'waiting_for_sync', until: unread.until }
    : { kind: 'hold', reason: 'sync_incomplete' };
}

/** Stop a reserved message that may no longer go: nothing was submitted, and its reservation is returned. */
async function lastLook(
  deps: DispatchDeps,
  intent: IntentRow,
  decision: Extract<Decision, { kind: 'submit' }>,
): Promise<DispatchOutcome | null> {
  const { workspaceId, id: intentId } = intent;
  const { attemptId } = decision;
  return withDbContext(deps.db, { workspaceId }, async (tx) => {
    if (!(await attemptStillOpen(tx, { workspaceId, intentId, attemptId }))) {
      deps.logger.warn({ intentId }, 'the attempt was closed before submission; nothing was sent');
      return 'skipped';
    }
    const now = deps.now?.() ?? Date.now();
    const problem = await changedSinceDecision(tx, intent, decision, deps.settings.outbound, now);
    if (!problem) return null;
    deps.logger.info({ intentId, reason: problem.reason }, 'changed before submission; nothing was sent');
    if (problem.kind === 'wait') {
      await revertSubmitting(tx, {
        workspaceId,
        intentId,
        attemptId,
        errorKind: problem.reason,
        next: { status: 'scheduled', dueAt: problem.until === undefined ? null : new Date(problem.until) },
      });
      return problem.until === undefined ? 'parked' : 'rescheduled';
    }
    const reverted = await revertSubmitting(tx, {
      workspaceId,
      intentId,
      attemptId,
      errorKind: problem.reason,
      next: { status: 'held', reason: reasonOf(problem.reason) },
    });
    return reverted ? settle(tx, intent, problem) : 'skipped';
  });
}

/** An uncertain outcome holds the person's remaining steps and tells the team. */
async function uncertainEffects(tx: Transaction, intent: IntentRow, kind: string) {
  if (intent.kind === 'campaign' && intent.campaignId && intent.leadId)
    await holdLaterSteps(tx, {
      workspaceId: intent.workspaceId,
      campaignId: intent.campaignId,
      leadId: intent.leadId,
      reason: 'previous_step_unconfirmed',
    });
  await notify(tx, intent.workspaceId, {
    kind: 'send_uncertain',
    severity: 'urgent',
    title: 'A message may or may not have been sent',
    body: 'The provider did not answer clearly. ColdOutbox will not send it again. Check the mailbox’s Sent folder and record what you find.',
    link: intent.campaignId
      ? `/w/${intent.workspaceId}/campaigns/${intent.campaignId}/sending?status=unknown`
      : intent.kind === 'manual'
        ? `/w/${intent.workspaceId}/compose?tab=scheduled`
        : `/w/${intent.workspaceId}/notifications`,
    dedupeKey: `uncertain:${intent.id}`,
  });
  await activity(
    tx,
    intent.workspaceId,
    'send.uncertain',
    activityReason.sendUncertain(),
    intent.campaignId
      ? { type: 'campaign', id: intent.campaignId, label: 'Campaign message' }
      : { type: 'mailbox', id: intent.mailboxId, label: intent.senderDomain },
    `send-${intent.id.slice(0, 8)}-${kind}`,
  );
}

async function safetyPause(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  name: string,
  verdict: ReturnType<typeof safetyVerdict>,
  reviewed: ReadonlySet<string>,
) {
  await setRunState(tx, {
    workspaceId,
    campaignId,
    state: 'paused',
    userId: null,
    pauseReason: 'safety',
    safetyEvidence: {
      rule: verdict.rule,
      failures: verdict.failures,
      sample: verdict.sample,
      at: new Date().toISOString(),
      // What a review of this pause will cover, and what earlier reviews already did.
      failed: verdict.failed,
      acknowledged: [...reviewed],
    },
  });
  await freezeGradual(tx, workspaceId, campaignId);
  await notify(tx, workspaceId, {
    kind: 'safety_pause',
    severity: 'urgent',
    title: 'A campaign was paused by a safety rule',
    body: `${String(verdict.failures)} permanent address failures among the last ${String(verdict.sample)} people contacted. Review the evidence before resuming.`,
    link: `/w/${workspaceId}/campaigns/${campaignId}/sending`,
    // A new pause after a review is told again, even within the same hour.
    dedupeKey: `safety-pause:${campaignId}:${new Date().toISOString().slice(0, 13)}:${String(reviewed.size)}`,
  });
  await activity(
    tx,
    workspaceId,
    'campaign.safety_paused',
    activityReason.safetyPaused(verdict.failures, verdict.sample),
    { type: 'campaign', id: campaignId, label: name },
    `safety-${campaignId.slice(0, 8)}`,
  );
}

function optOutUrl(origin: string | null, token: string): string | null {
  if (!origin) return null;
  return `${origin.replace(/\/$/, '')}/api/v1/opt-out/${token}`;
}

/** Steps 3 to 5 for one claimed intent. */
export async function dispatchIntent(
  deps: DispatchDeps,
  workspaceId: string,
  intentId: string,
  /** The token from claimDueIntentToken; the dispatcher always passes it. Direct calls (tests) may omit it. */
  claim?: string,
): Promise<DispatchOutcome> {
  const { db, logger } = deps;
  const log = logger.child({ intentId });
  const keyring = deps.settings.keyring;
  const now = () => deps.now?.() ?? Date.now();

  // 1. Refresh the mailbox before an automated follow-up.
  const pre = await withDbContext(db, { workspaceId }, (tx) => getIntent(tx, workspaceId, intentId));
  if (pre?.status === 'scheduled' && pre.kind === 'campaign' && pre.step !== 'initial') {
    const fresh = await withDbContext(db, { workspaceId }, (tx) =>
      mailboxSyncFreshness(tx, workspaceId, pre.mailboxId),
    );
    // A failing mailbox is retried by the scheduler with its own backoff, never once per waiting follow-up.
    if (
      !fresh?.failures &&
      (!fresh?.caughtUp || !fresh.lastSuccessAt || fresh.lastSuccessAt.getTime() < now() - minutes(2))
    ) {
      // The sync's own post-processing cancels the steps of anyone who replied. Whatever its outcome,
      // decide() holds the follow-up back until the saved state shows a complete refresh.
      await runMailboxSync(deps.sync, workspaceId, pre.mailboxId, AbortSignal.timeout(60_000));
    }
  }

  const decision = await decide(deps, workspaceId, intentId, claim);
  if (decision.kind === 'done') return decision.outcome;
  const { intent, attemptId } = decision;

  // Every later write about this message first proves the attempt is still this worker's: a watchdog, a
  // recovery or a person may have closed it, and a newer attempt must never be touched.
  const owned = (tx: Transaction) => attemptStillOpen(tx, { workspaceId, intentId, attemptId });
  const back = (errorKind: string, next: Parameters<typeof revertSubmitting>[1]['next'], failures?: number) =>
    withDbContext(db, { workspaceId }, async (tx) => {
      if (!(await owned(tx))) return false;
      return revertSubmitting(tx, {
        workspaceId,
        intentId,
        attemptId,
        errorKind,
        next,
        ...(failures === undefined ? {} : { preSubmitFailures: failures }),
      });
    });

  // 3. The stop, re-read immediately before the call. Load the credential and an opt-out token.
  const token = intent.kind === 'campaign' || intent.kind === 'manual' ? randomBytes(24).toString('base64url') : null;
  // A standard, random Message-ID for this message (kept across a retry before submission).
  const messageId = intent.internetMessageId ?? `<${randomUUID()}@${intent.senderDomain}>`;
  const ready = await withDbContext(db, { workspaceId }, async (tx) => {
    if (!(await owned(tx))) return 'attempt_closed' as const;
    const state = await getSendingState(tx, workspaceId);
    const runState = intent.campaignId ? await lockCampaignForDispatch(tx, workspaceId, intent.campaignId) : 'running';
    if (state.stoppedAt || state.stopVersion !== decision.stopVersion || runState !== 'running')
      return 'stopped' as const;
    if (externalEffectsPaused(await getOperationState(tx, workspaceId))) return 'stopped' as const;
    // A lead moved to the Recycle Bin (or archived) since the decision: nothing is handed over.
    if (await leadRemovedBeforeSubmit(tx, intent)) return 'lead_removed' as const;
    await setIntentMessageId(tx, workspaceId, intentId, messageId);
    if (token)
      await insertOptOutToken(tx, {
        workspaceId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        emailHash: intent.emailHash,
        intentId,
      });
    return loadCredential(tx, workspaceId, intent.mailboxId);
  });
  if (ready === 'attempt_closed') {
    log.warn('the attempt was closed before submission; nothing was sent');
    return 'skipped';
  }
  if (ready === 'lead_removed') {
    await withDbContext(db, { workspaceId }, async (tx) => {
      if (!(await owned(tx))) return;
      const reverted = await revertSubmitting(tx, {
        workspaceId,
        intentId,
        attemptId,
        errorKind: 'lead_deleted',
        next: { status: 'held', reason: 'lead_deleted' },
      });
      // A campaign sequence ends here, like any blocked person's; a manual email waits on hold.
      if (reverted && intent.kind === 'campaign' && intent.campaignId && intent.leadId) {
        await cancelOpenSteps(tx, {
          workspaceId,
          campaignId: intent.campaignId,
          leadId: intent.leadId,
          reason: 'lead_deleted',
        });
        await releaseClaims(tx, {
          workspaceId,
          campaignId: intent.campaignId,
          leadId: intent.leadId,
          reason: 'lead_deleted',
        });
      }
    });
    log.info('the lead was removed before submission; nothing was sent');
    return intent.kind === 'campaign' ? 'cancelled' : 'held';
  }
  if (ready === 'stopped') {
    await back('stopped_before_submit', { status: 'scheduled', dueAt: null });
    log.info('stop or pause arrived before submission; nothing was sent');
    return 'parked';
  }
  // Held, not re-armed: without a credential it would be tried again at once, forever.
  if (!ready || !keyring) {
    await back('credentials_unreadable', { status: 'held', reason: 'sender_unavailable' });
    return 'held';
  }

  let sender: MailSender;
  try {
    const credential = keyring.openText(ready.sealed, sealingContext.credential(workspaceId, intent.mailboxId));
    sender = deps.providers.openSender(decision.provider, credential);
  } catch {
    await back('credentials_unreadable', { status: 'held', reason: 'sender_unavailable' });
    return 'held';
  }

  const persistCredential = async (tx: Transaction) => {
    const updated = sender.updatedCredential();
    if (updated)
      await saveCredential(
        tx,
        workspaceId,
        intent.mailboxId,
        keyring.currentId,
        keyring.seal(updated, sealingContext.credential(workspaceId, intent.mailboxId)),
      );
  };

  const beforeSubmit = async (kind: string, retryAfter: number | null): Promise<DispatchOutcome> => {
    const cls = classifySendFailure(kind, 'before_submit');
    if (cls === 'authorization_lost') {
      return withDbContext(db, { workspaceId }, async (tx) => {
        if (!(await owned(tx))) return 'skipped';
        await revertSubmitting(tx, {
          workspaceId,
          intentId,
          attemptId,
          errorKind: kind,
          next: { status: 'held', reason: 'sender_unavailable' },
        });
        const reason =
          kind === 'permission_missing' ? 'permission_missing' : kind === 'admin_policy' ? 'admin_policy' : 'revoked';
        await stopMailbox(tx, workspaceId, intent.mailboxId, 'reconnect_required', reason);
        await notify(tx, workspaceId, {
          kind: 'mailbox_disconnected',
          severity: 'urgent',
          title: 'A mailbox needs reconnecting',
          body: 'The provider no longer accepts ColdOutbox’s authorization for a sending mailbox. Its work is on hold until an owner reconnects it.',
          link: `/w/${workspaceId}/mailboxes`,
          dedupeKey: `disconnected:${intent.mailboxId}:${new Date().toISOString().slice(0, 10)}`,
        });
        return 'held';
      });
    }
    const failures = intent.preSubmitFailures + 1;
    const delay = PRE_SUBMIT_RETRY_SECONDS[failures - 1];
    if (delay === undefined)
      return (await back(kind, { status: 'held', reason: 'send_unavailable' }, failures)) ? 'held' : 'skipped';
    const reverted = await back(
      kind,
      { status: 'scheduled', dueAt: new Date(now() + Math.max(delay, retryAfter ?? 0) * 1000) },
      failures,
    );
    return reverted ? 'not_submitted' : 'skipped';
  };

  try {
    await sender.prepare();
  } catch (error) {
    const kind = isMailSendError(error) ? error.kind : 'unexpected';
    log.warn({ kind }, 'could not prepare to send; nothing was submitted');
    return beforeSubmit(kind, isMailSendError(error) ? error.retryAfterSeconds : null);
  }

  // A last look, immediately before the irreversible call: preparing took time, and a stop, reply, opt-out,
  // hold, pause or change committed meanwhile must win. Only what arrives during the submission itself is late.
  const late = await lastLook(deps, intent, decision);
  if (late) return late;

  const listUnsubscribe = token ? optOutUrl(deps.publicOrigin, token) : null;
  const plain = intent.kind === 'campaign' ? withOptOutFooter(intent.body) : intent.body;
  // A campaign message is the approved plain text exactly (with any mailbox website link already in it).
  // A manual email: the text confirmed in its preview (checked against its fingerprint in the decision).
  const manual = intent.kind === 'manual' ? renderManual(intent.body, decision.attribution) : null;
  const message: OutboundMessage = {
    from: { address: intent.senderEmail, name: decision.fromName },
    to: intent.recipientEmail,
    subject: intent.subject,
    body: manual?.text ?? plain,
    html: manual ? manual.html : null,
    threadId: decision.threadId,
    inReplyTo: decision.inReplyTo,
    references: decision.references,
    messageId,
    listUnsubscribe,
  };

  // 4. Submit once.
  let result;
  try {
    result = await sender.send(message);
  } catch (error) {
    if (isMailSendError(error) && error.phase === 'before_submit') {
      log.warn({ kind: error.kind }, 'drafting failed before submission; nothing was sent');
      return beforeSubmit(error.kind, error.retryAfterSeconds);
    }
    const kind = isMailSendError(error) ? error.kind : 'unexpected';
    const cls = isMailSendError(error) ? classifySendFailure(kind, 'submit') : 'unknown';
    log.warn({ kind, outcome: cls }, 'submission did not succeed');
    // An explicit temporary limit: the provider took nothing, so the same message is tried again later.
    if (isMailSendError(error) && kind === 'rate_limited') {
      const failures = intent.preSubmitFailures + 1;
      const delay = RATE_LIMIT_RETRY_SECONDS[failures - 1];
      if (delay !== undefined) {
        const wait = Math.max(delay, error.retryAfterSeconds ?? 0) * 1000;
        await back(kind, { status: 'scheduled', dueAt: new Date(now() + wait) }, failures);
        return 'not_submitted';
      }
      // Still limited after every wait: hold this message (nothing is cancelled) and the mailbox.
      await back(kind, { status: 'held', reason: 'send_unavailable' }, failures);
      await withDbContext(db, { workspaceId }, async (tx) => {
        await holdMailboxForRestriction(tx, workspaceId, intent.senderEmail, kind);
        await notify(tx, workspaceId, {
          kind: 'send_refused',
          severity: 'warning',
          title: 'The provider keeps limiting a mailbox',
          body: 'Nothing was sent. The mailbox is on hold; release it in Protection once the provider’s limit has passed.',
          link: `/w/${workspaceId}/protection`,
          dedupeKey: `limited:${intentId}`,
        });
      });
      return 'held';
    }
    await withDbContext(db, { workspaceId }, async (tx) => {
      const mine = await owned(tx);
      await persistCredential(tx);
      if (!mine) {
        // Closed while the provider was answering: the record stays as it was left. A refusal still protects
        // the mailbox.
        if (kind === 'refused' || kind === 'permission_missing')
          await holdMailboxForRestriction(tx, workspaceId, intent.senderEmail, kind);
      } else if (cls === 'refused') {
        await recordNotAccepted(tx, { workspaceId, intentId, attemptId, outcome: 'refused', errorKind: kind });
        if (kind === 'refused' || kind === 'permission_missing')
          await holdMailboxForRestriction(tx, workspaceId, intent.senderEmail, kind);
        if (intent.campaignId && intent.leadId)
          await cancelOpenSteps(tx, {
            workspaceId,
            campaignId: intent.campaignId,
            leadId: intent.leadId,
            reason: 'previous_step_failed',
          });
        await notify(tx, workspaceId, {
          kind: 'send_refused',
          severity: 'warning',
          title: 'The provider refused a message',
          body: `Nothing was sent (${kind.replace(/_/g, ' ')}). Check the recipient and the mailbox.`,
          link: intent.campaignId
            ? `/w/${workspaceId}/campaigns/${intent.campaignId}/sending?status=failed`
            : intent.kind === 'manual'
              ? `/w/${workspaceId}/compose?tab=scheduled`
              : null,
          dedupeKey: `refused:${intentId}`,
        });
        await activity(
          tx,
          workspaceId,
          'send.refused',
          activityReason.sendRefused(kind.replace(/_/g, ' ')),
          intent.campaignId
            ? { type: 'campaign', id: intent.campaignId, label: 'Campaign message' }
            : { type: 'mailbox', id: intent.mailboxId, label: intent.senderDomain },
          `send-${intentId.slice(0, 8)}`,
        );
      } else {
        await recordNotAccepted(tx, { workspaceId, intentId, attemptId, outcome: 'unknown', errorKind: kind });
        await uncertainEffects(tx, intent, kind);
      }
    });
    return cls === 'refused' ? 'refused' : 'uncertain';
  }

  // Accepted. Record at once, then read it back from the mailbox for the thread and Message-ID.
  await withDbContext(db, { workspaceId }, async (tx) => {
    await recordAccepted(tx, {
      workspaceId,
      intentId,
      attemptId,
      providerMessageId: result.providerMessageId,
      providerThreadId: result.providerThreadId,
      internetMessageId: result.internetMessageId,
    });
    await persistCredential(tx);
    // Campaign steps and replies are confirmed from the Sent folder by mailbox sync; a watchdog keeps asking.
    // A placement test is never confirmed that way, so its submission watchdog is removed.
    if (intent.kind === 'placement_test') await parkIntent(tx, workspaceId, intentId);
    else await armIntent(tx, workspaceId, intentId, new Date(now() + minutes(15)));
  });
  try {
    const seen = await sender.check({ providerMessageId: result.providerMessageId, internetMessageId: messageId });
    if (seen?.inSent && seen.to.includes(intent.recipientEmail.toLowerCase())) {
      await withDbContext(db, { workspaceId }, async (tx) => {
        await addSentIdentifiers(tx, {
          workspaceId,
          intentId,
          providerMessageId: seen.providerMessageId,
          providerThreadId: seen.providerThreadId,
          internetMessageId: seen.internetMessageId,
        });
        // A manual email has no follow-ups waiting for its conversation: the mailbox's own Sent folder,
        // read back by its Message-ID, confirms it. (Mailbox sync keeps only conversations with leads.)
        if (intent.kind === 'manual')
          await markIntentSent(tx, {
            workspaceId,
            intentId,
            conversationId: null,
            providerThreadId: seen.providerThreadId,
            providerMessageId: seen.providerMessageId,
            internetMessageId: seen.internetMessageId,
            sentAt: new Date(now()),
          });
      });
    }
  } catch {
    // Reading back is evidence gathering only; mailbox sync confirms it later.
  }
  await withDbContext(db, { workspaceId }, (tx) =>
    enqueueMailboxSync(tx, deps.boss, workspaceId, intent.mailboxId, { startAfterSeconds: 2 }),
  );
  log.info({ kind: intent.kind }, 'message accepted by the provider');
  return 'accepted';
}

/**
 * After a mailbox sync: confirm accepted messages from the Sent folder and
 * schedule the next step, cancel remaining steps of people who replied or
 * opted out, notify new replies, apply the safety rule and freeze gradual
 * sending on warnings. One transaction per workspace.
 */
export async function afterMailboxSync(
  deps: Pick<DispatchDeps, 'db' | 'logger' | 'now'>,
  workspaceId: string,
  mailboxId: string,
): Promise<void> {
  await withDbContext(deps.db, { workspaceId }, async (tx) => {
    const state = await getSendingState(tx, workspaceId);
    // A submission left without its watchdog (a stop before watchdogs were kept) gets it back.
    for (const id of await staleSubmissions(tx, workspaceId, SUBMITTING_STALE_SECONDS))
      await armIntent(tx, workspaceId, id, new Date());
    for (const e of await sentEvidence(tx, workspaceId, mailboxId)) {
      if (
        !(await markIntentSent(tx, {
          workspaceId,
          intentId: e.intentId,
          conversationId: e.conversationId,
          providerThreadId: e.providerThreadId,
          providerMessageId: e.providerMessageId,
          internetMessageId: e.internetMessageId,
          sentAt: e.sentAt,
        }))
      )
        continue;
      const sent = await getIntent(tx, workspaceId, e.intentId);
      if (!sent || sent.kind !== 'campaign' || !sent.campaignId || !sent.leadId || !sent.step) continue;
      const nextStep: SequenceStep | null =
        sent.step === 'initial' ? 'follow_up_1' : sent.step === 'follow_up_1' ? 'follow_up_2' : null;
      if (!nextStep) continue;
      // A step held by a restore from a backup may already have gone out: confirming this one never releases it.
      const next = (await leadIntents(tx, workspaceId, sent.campaignId, sent.leadId)).find(
        (i) =>
          i.step === nextStep &&
          (i.status === 'waiting' || (i.status === 'held' && i.reason !== 'restored_from_backup')),
      );
      if (!next) continue;
      const campaign = await getCampaign(tx, workspaceId, sent.campaignId);
      if (!campaign) continue;
      const settings = normalizeSettings(campaign.settings);
      let due = followUpDueAt(settings, nextStep, e.sentAt.getTime());
      if (due === null) {
        await setIntentState(tx, workspaceId, next.id, { status: 'held', reason: 'schedule_ended' });
        continue;
      }
      // With a sending pattern the follow-up joins its mailbox's day in a free place at or after the time it
      // becomes eligible (never earlier), within the day's share and counted with the initial emails.
      let reason: string | null = null;
      if (settings.pacing) {
        const now = deps.now?.() ?? Date.now();
        const placed = await placeMessage(tx, {
          workspaceId,
          campaignId: sent.campaignId,
          intentId: next.id,
          mailboxId: next.mailboxId,
          settings,
          notBefore: due,
          campaignAllowance: gradualDailyLimit(
            settings,
            campaign.launchedAt ? Date.parse(campaign.launchedAt) : null,
            campaign.gradualFrozenAt ? Date.parse(campaign.gradualFrozenAt) : null,
            Math.max(now, due),
          ),
        });
        if (placed) {
          due = placed.at;
          // Every day for a month ahead was full: it waits at the next opening and is re-planned there.
          if (placed.pending) reason = 'replan_pending';
        }
      }
      await setIntentState(tx, workspaceId, next.id, { status: 'scheduled', reason, dueAt: new Date(due) });
      if (!state.stoppedAt && campaign.runState === 'running') await armIntent(tx, workspaceId, next.id, new Date(due));
    }

    // Compose: a manual email confirmed by read-back is linked to the conversation its sent copy was kept in.
    await linkManualConversations(tx, workspaceId, mailboxId);

    // A reply observed before handoff cancels every remaining automatic step (1.13).
    const replied = await repliedOpenSteps(tx, workspaceId);
    for (const r of replied) {
      await cancelOpenSteps(tx, { workspaceId, campaignId: r.campaignId, leadId: r.leadId, reason: 'replied' });
      await releaseClaims(tx, { workspaceId, campaignId: r.campaignId, leadId: r.leadId, reason: 'replied' });
    }
    for (const hash of await suppressedOpenSteps(tx, workspaceId))
      await cancelOpenSteps(tx, { workspaceId, emailHash: hash, reason: 'do_not_contact' });

    for (const reply of await newLeadReplies(tx, workspaceId, mailboxId)) {
      await notify(tx, workspaceId, {
        kind: 'reply',
        severity: 'info',
        title: reply.fromLead ? 'New reply from a lead' : 'New reply to your email',
        body: reply.fromLead
          ? 'A lead answered in a conversation. Remaining automatic follow-ups to them are cancelled.'
          : 'Someone you emailed from Compose replied. Open the conversation to read it and answer.',
        link: `/w/${workspaceId}/inbox?c=${reply.conversationId}`,
        mailboxId,
        dedupeKey: `reply:${reply.messageId}`,
      });
    }

    for (const campaignId of await runningCampaignIds(tx, workspaceId)) {
      const sample = await safetySample(tx, workspaceId, campaignId, SAFETY_RULE.window);
      const verdict = safetyVerdict(sample.hashes, sample.failures, sample.reviewed);
      const campaign = await getCampaign(tx, workspaceId, campaignId);
      if (!campaign) continue;
      if (verdict.verdict === 'pause')
        await safetyPause(tx, workspaceId, campaignId, campaign.name, verdict, sample.reviewed);
      else if (verdict.verdict === 'warn') {
        await freezeGradual(tx, workspaceId, campaignId);
        await notify(tx, workspaceId, {
          kind: 'safety_warning',
          severity: 'warning',
          title: 'A permanent address failure in a running campaign',
          body: `One permanent address failure among the last ${String(verdict.sample)} people contacted. A second one pauses the campaign. Gradual sending stops growing.`,
          link: `/w/${workspaceId}/campaigns/${campaignId}/sending`,
          dedupeKey: `safety-warn:${campaignId}`,
        });
      } else if (await gradualWarning(tx, workspaceId, campaignId)) await freezeGradual(tx, workspaceId, campaignId);
      await releaseFinishedClaims(tx, workspaceId, campaignId);
      await completeIfDone(tx, workspaceId, campaignId);
    }
  });
}

/** The most decisions one dispatcher pass makes, and the most due rows it reads at a time. */
const PASS_DECISIONS = 25;

/**
 * One dispatcher pass: claim due intents across workspaces (IDs and times only, scheduler context) and
 * dispatch each inside its own workspace. A claim moves the due time out, so another worker skips it.
 * One decision can move a whole backlog off the rows just read, so a full read is topped up until the pass
 * has made its decisions; otherwise each blocked backlog would cost everyone behind it a pass.
 */
export async function dispatchPass(deps: DispatchDeps, running: () => boolean = () => true) {
  const outcomes: Partial<Record<DispatchOutcome, number>> = {};
  let fetched = 0;
  // S09: during an upgrade or after a restore nothing is handed over; due messages wait on the schedule.
  // Watchdogs of messages already handed over still run, so a lost send is still reported as uncertain.
  const hold = await withDbContext(deps.db, {}, (tx) => getInstallationHold(tx));
  const seen = new Set<string>();
  let claimed = 0;
  let more = true;
  while (more && running()) {
    const due = await withDbContext(deps.db, { scheduler: 'on' }, (tx) => dueIntents(tx, PASS_DECISIONS));
    fetched += due.length;
    const before = claimed;
    for (const d of due) {
      if (!running() || claimed === PASS_DECISIONS) break;
      if (seen.has(d.intentId)) continue;
      seen.add(d.intentId);
      const claim = await withDbContext(deps.db, { workspaceId: d.workspaceId }, (tx) =>
        claimDueIntentToken(tx, d.workspaceId, d.intentId, 120),
      );
      if (claim === null) continue;
      claimed += 1;
      if (hold.kind !== null) {
        const held = await withDbContext(deps.db, { workspaceId: d.workspaceId }, (tx) =>
          getIntent(tx, d.workspaceId, d.intentId),
        );
        if (held?.status !== 'submitting' && held?.status !== 'accepted') continue;
      }
      try {
        const outcome = await dispatchIntent(deps, d.workspaceId, d.intentId, claim);
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        deps.logger.debug({ intentId: d.intentId, outcome }, 'dispatch decision');
      } catch (err) {
        // A database failure before submission: the claim expires and the intent is tried again;
        // an intent already "submitting" is never resent (its watchdog makes it uncertain).
        deps.logger.error({ err, intentId: d.intentId }, 'dispatch failed');
      }
    }
    // A hold is never topped up: what it leaves on the schedule would only be claimed to be skipped.
    more = hold.kind === null && due.length === PASS_DECISIONS && claimed > before && claimed < PASS_DECISIONS;
  }
  return { outcomes, fetched };
}

/** The dispatcher: a pass every few seconds, one at a time. */
export function startDispatcher(deps: DispatchDeps, intervalSeconds: number) {
  let running = true;
  let inFlight: Promise<void> = Promise.resolve();
  const tick = async () => {
    try {
      await dispatchPass(deps, () => running);
    } catch (err) {
      deps.logger.error({ err }, 'dispatcher pass failed');
    }
  };
  const timer = setInterval(() => {
    if (running) inFlight = inFlight.then(tick);
  }, intervalSeconds * 1000);
  timer.unref();
  inFlight = inFlight.then(tick);
  return {
    async stop() {
      running = false;
      clearInterval(timer);
      await inFlight;
    },
  };
}

export const DISPATCH_TEXT = { footer: OPT_OUT_FOOTER, reasons: DISPATCH_REASON_TEXT };
