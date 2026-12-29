import type { SequenceStep } from '../leads/followups.ts';
import type { ApprovalMode } from './settings.ts';

/**
 * Approval decisions (1.45–1.48; PRD.md, "What approval means").
 *
 * Every campaign has a change counter. Each change that can alter a message
 * (a template, the signature, a delay, a hand edit, adding a person, changing
 * the mode) records the counter value at which it happened; each decision
 * records the counter value it was made at. A decision counts only when
 * nothing it covers changed after it, so a change that is later undone still
 * needs a fresh review, and nothing is approved retroactively.
 *
 * - individual / batch: one exact message (step, delay, sender, recipient,
 *   subject and body, by fingerprint) approved by a person.
 * - campaign: the frozen plan (by fingerprint) approved by a person, for the
 *   exact message versions it covered. A draft edited by hand, or changed since
 *   (a person's details, a mailbox's link), needs its own approval.
 * - Changing the mode starts approvals again; earlier decisions stay in the
 *   history but no longer count.
 * - Approval never overrides eligibility or a safety rule.
 */

export interface DecisionRecord {
  decision: 'approved' | 'rejected';
  fingerprint: string;
  seq: number;
  mode: ApprovalMode;
}

export interface DraftState {
  step: SequenceStep;
  fingerprint: string;
  /** Counter value of the latest change to this draft's inputs (template, edit, enrollment). */
  changedSeq: number;
  edited: boolean;
  complete: boolean;
  blocked: boolean;
  /** Advisory warnings for this version that nobody acknowledged yet. */
  openWarnings: number;
  /** campaign mode: the plan is approved, but not for this version of the message. */
  outsidePlan?: boolean;
}

export const DRAFT_APPROVAL_STATES = [
  'approved',
  'awaiting',
  'rejected',
  'needs_details',
  'not_allowed',
  'needs_acknowledgment',
] as const;
export type DraftApprovalState = (typeof DRAFT_APPROVAL_STATES)[number];

export const DRAFT_APPROVAL_TEXT: Record<DraftApprovalState, string> = {
  approved: 'Approved',
  awaiting: 'Awaiting approval',
  rejected: 'Rejected',
  needs_details: 'Missing details',
  not_allowed: 'Not allowed',
  needs_acknowledgment: 'Review warnings',
};

export interface ApprovalContext {
  mode: ApprovalMode;
  /** Counter value of the last mode change; decisions before it never count. */
  resetSeq: number;
  /** campaign mode: whether the current plan fingerprint is approved after its last change. */
  planApproved: boolean;
}

/** Does a decision still apply to a draft? Same version, made after its last change and after the last reset. */
export function decisionApplies(d: DecisionRecord, draft: DraftState, ctx: ApprovalContext): boolean {
  return (
    d.fingerprint === draft.fingerprint && d.seq >= draft.changedSeq && d.seq >= ctx.resetSeq && d.mode === ctx.mode
  );
}

export function draftApprovalState(
  draft: DraftState,
  latest: DecisionRecord | null,
  ctx: ApprovalContext,
): DraftApprovalState {
  if (!draft.complete) return 'needs_details';
  if (draft.blocked) return 'not_allowed';
  const applies = latest !== null && decisionApplies(latest, draft, ctx);
  if (applies && latest.decision === 'rejected') return 'rejected';
  if (applies && latest.decision === 'approved') return 'approved';
  const byPlan = ctx.mode === 'campaign' && ctx.planApproved && !draft.edited && !draft.outsidePlan;
  if (byPlan && draft.openWarnings === 0) return 'approved';
  if (draft.openWarnings > 0) return 'needs_acknowledgment';
  return 'awaiting';
}

/** Why a draft cannot be approved right now, or null when it can. */
export function approvalBlocker(state: DraftApprovalState): string | null {
  if (state === 'needs_details') return 'Fill in the missing details first. An incomplete message cannot be approved.';
  if (state === 'not_allowed')
    return 'The message breaks a plain-text rule (tracking, shortened links, images or hidden characters). Fix it first.';
  if (state === 'needs_acknowledgment') return 'Review and acknowledge the warnings for this version first.';
  return null;
}

/** Which approval actions a campaign's mode accepts. */
export function modeAccepts(mode: ApprovalMode, action: 'single' | 'batch' | 'plan', outsidePlan: boolean): boolean {
  if (mode === 'individual') return action === 'single';
  if (mode === 'batch') return action === 'single' || action === 'batch';
  // Campaign approval covers drafts inside the plan; edited or changed drafts are approved one by one.
  return action === 'plan' || (action === 'single' && outsidePlan);
}
