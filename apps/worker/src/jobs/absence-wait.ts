/**
 * A follow-up that falls due during a confirmed absence stays scheduled for after the stated return date
 * instead of being held. Nothing is approved here: when it falls due again, dispatch repeats every check, so
 * replies, opt-outs, holds, changed content and the follow-up delay still decide.
 */
import { nextSendTime, type CampaignSettings, type EligibilityReason } from '@coldoutbox/core';
import { confirmedAbsenceEnd, placeMessage, type IntentRow, type Transaction } from '@coldoutbox/db';

/**
 * When the absence that alone blocks this message ends, or null when something also needs a person: another
 * eligibility problem (a company hold included), another hold on them, or an absence without a date.
 */
export async function absenceEnd(
  tx: Transaction,
  intent: IntentRow,
  reasons: readonly EligibilityReason[],
): Promise<Date | null> {
  // Follow-ups only: a first email that meets an absence is still held for a person.
  if (intent.kind !== 'campaign' || intent.step === 'initial') return null;
  if (reasons.length === 0 || reasons.some((r) => r !== 'recipient_hold')) return null;
  return confirmedAbsenceEnd(tx, intent.workspaceId, intent.emailHash);
}

/** What to do with a message blocked only by a confirmed absence, or null to treat it like any other block. */
export async function absenceWait(
  tx: Transaction,
  input: {
    intent: IntentRow;
    reasons: readonly EligibilityReason[];
    settings: CampaignSettings;
    campaignAllowance: number;
    now: number;
  },
): Promise<{ kind: 'later'; at: Date; reason: string } | { kind: 'hold'; reason: string } | null> {
  const { intent, settings } = input;
  const end = await absenceEnd(tx, intent, input.reasons);
  if (!end || !intent.campaignId) return null;
  const next = nextSendTime(settings, Math.max(end.getTime(), input.now + 60_000));
  if (next === null) return { kind: 'hold', reason: 'schedule_ended' };
  // With a sending pattern it takes a free place, so people back on the same day do not leave together.
  const placed = settings.pacing
    ? await placeMessage(tx, {
        workspaceId: intent.workspaceId,
        campaignId: intent.campaignId,
        intentId: intent.id,
        mailboxId: intent.mailboxId,
        settings,
        notBefore: next,
        campaignAllowance: input.campaignAllowance,
      })
    : null;
  return {
    kind: 'later',
    at: new Date(placed?.at ?? next),
    reason: placed?.pending ? 'replan_pending' : 'waiting_for_return',
  };
}
