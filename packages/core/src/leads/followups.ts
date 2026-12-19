/**
 * Follow-up options (PRD.md, "Follow-up options"; owner decision of
 * 19 December 2026, replacing the earlier one-follow-up maximum).
 *
 * A campaign chooses 0, 1 or 2 follow-ups at setup. The choice belongs to the
 * campaign revision, never to a lead. Steps run strictly in order: Follow-up 2
 * can only start after Follow-up 1 was sent and observed. Campaign creation
 * (S05) and dispatch (S06) build on these rules; S02 uses them to keep
 * imported outreach history in the same three-step shape.
 */

export const FOLLOW_UP_CHOICES = [0, 1, 2] as const;
export type FollowUpChoice = (typeof FOLLOW_UP_CHOICES)[number];

export const SEQUENCE_STEPS = ['initial', 'follow_up_1', 'follow_up_2'] as const;
export type SequenceStep = (typeof SEQUENCE_STEPS)[number];

export const STEP_LABELS: Record<SequenceStep, string> = {
  initial: 'Initial email',
  follow_up_1: 'Follow-up 1',
  follow_up_2: 'Follow-up 2',
};

export const FOLLOW_UP_CHOICE_LABELS: Record<FollowUpChoice, string> = {
  0: 'No follow-ups: initial email only',
  1: 'One follow-up: at most two emails',
  2: 'Two follow-ups: at most three emails',
};

export function isFollowUpChoice(value: unknown): value is FollowUpChoice {
  return value === 0 || value === 1 || value === 2;
}

/** The steps a campaign with this choice plans, in order. */
export function stepsFor(choice: FollowUpChoice): SequenceStep[] {
  return SEQUENCE_STEPS.slice(0, choice + 1);
}

/** Most emails one contact can receive from one campaign. */
export function maxEmailsPerContact(choice: FollowUpChoice): number {
  return choice + 1;
}

/** Upper bound of planned messages before exclusions: contacts × emails per contact. */
export function plannedMessageCeiling(contacts: number, choice: FollowUpChoice): number {
  if (!Number.isInteger(contacts) || contacts < 0) throw new RangeError('contacts must be a non-negative integer');
  return contacts * maxEmailsPerContact(choice);
}

/** Step state as later stages record it. Only `sent` lets the next step start. */
export type StepState = 'not_planned' | 'planned' | 'held' | 'cancelled' | 'uncertain' | 'sent';

export type StepDecision = { ok: true } | { ok: false; reason: 'not_in_plan' | 'previous_not_sent' | 'already_done' };

/**
 * May `step` start, given the campaign's choice and each earlier step's state?
 * Follow-up 2 never precedes Follow-up 1, and a held, cancelled or uncertain
 * earlier step stops everything after it.
 */
export function canStartStep(
  step: SequenceStep,
  choice: FollowUpChoice,
  states: Partial<Record<SequenceStep, StepState>>,
): StepDecision {
  const index = SEQUENCE_STEPS.indexOf(step);
  if (index > choice) return { ok: false, reason: 'not_in_plan' };
  if (states[step] === 'sent') return { ok: false, reason: 'already_done' };
  for (const earlier of SEQUENCE_STEPS.slice(0, index)) {
    if (states[earlier] !== 'sent') return { ok: false, reason: 'previous_not_sent' };
  }
  return { ok: true };
}

/** Recorded history in step order. Returns a problem when a later step exists without an earlier one or before it. */
export function checkStepOrder(
  dates: Partial<Record<SequenceStep, string | null>>,
  sent: Partial<Record<SequenceStep, boolean>>,
): 'ok' | 'later_step_without_earlier' | 'later_step_dated_earlier' {
  const happened = (s: SequenceStep) => Boolean(sent[s]) || Boolean(dates[s]);
  if (happened('follow_up_2') && !happened('follow_up_1')) return 'later_step_without_earlier';
  if (happened('follow_up_1') && !happened('initial')) return 'later_step_without_earlier';
  const ordered = SEQUENCE_STEPS.map((s) => dates[s] ?? null);
  let last: string | null = null;
  for (const date of ordered) {
    if (date === null) continue;
    if (last !== null && date < last) return 'later_step_dated_earlier';
    last = date;
  }
  return 'ok';
}
