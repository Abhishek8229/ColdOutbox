/** Which text a step uses. Apart from settings.ts, so rendering needs only the settings types. */

import type { SequenceStep } from '../leads/followups.ts';
import type { CampaignSettings, StepTemplate, Variant } from './settings.ts';

export const variantKey = (step: SequenceStep): 'initial' | 'followUp1' | 'followUp2' =>
  step === 'initial' ? 'initial' : step === 'follow_up_1' ? 'followUp1' : 'followUp2';

/** The template of one step. */
export function stepTemplate(settings: CampaignSettings, step: SequenceStep): StepTemplate {
  return step === 'initial'
    ? settings.sequence.initial
    : step === 'follow_up_1'
      ? settings.sequence.followUp1
      : settings.sequence.followUp2;
}

/**
 * The template one person receives for one step. Variant B replaces A's text
 * only for steps where B has its own message; the delay always stays A's,
 * so both variants follow the same schedule and observation period.
 */
export function stepTemplateFor(settings: CampaignSettings, step: SequenceStep, variant: Variant): StepTemplate {
  const a = stepTemplate(settings, step);
  if (variant !== 'b' || !settings.experiment) return a;
  const b = settings.experiment.variantB[variantKey(step)];
  if (!b.body.trim()) return a;
  return { subject: b.subject, body: b.body };
}
