import { stableHash } from './assign.ts';
import type { CampaignSettings, Variant } from './settings.ts';

/**
 * A/B assignment (2.12). Each person is allocated once per experiment, to A
 * or B, by a stable hash of the experiment ID and the person. The same inputs
 * give the same answer after a retry, a restart or on another machine, and
 * the whole sequence (initial email and follow-ups) uses that one variant, so
 * nobody receives both. At launch the assignment is also written down
 * (campaign_variant_assignments), and the database refuses an intent whose
 * variant differs from it.
 */
export function assignVariant(experimentId: string, leadId: string): Variant {
  return stableHash(`ab-v1:${experimentId.toLowerCase()}:${leadId.toLowerCase()}`) % 2 === 0 ? 'a' : 'b';
}

/** The person's variant, or null when the campaign runs no test. */
export function variantFor(settings: CampaignSettings, leadId: string): Variant | null {
  return settings.experiment ? assignVariant(settings.experiment.id, leadId) : null;
}

export const VARIANT_LABELS: Record<Variant, string> = { a: 'Variant A', b: 'Variant B' };

/**
 * Comparing reply rates without overclaiming. Both variants are counted over
 * the same observation period after each person's initial email, and only
 * people whose period has ended (a closed cohort) are compared. With fewer
 * than `minPerVariant` people in either group, or fewer than `minReplies`
 * replies in total, the answer is "not enough data". Otherwise a two-sided
 * two-proportion z-test at the 5% level decides whether the difference is
 * clear; it never says which text is "better" beyond that.
 */
export interface VariantSample {
  people: number;
  replies: number;
}

export type VariantVerdict = 'not_enough_data' | 'no_clear_difference' | 'a_higher' | 'b_higher';

export const VARIANT_VERDICT_TEXT: Record<VariantVerdict, string> = {
  not_enough_data:
    'Not enough data to compare yet. Wait until more people have finished the observation period; small differences now are likely chance.',
  no_clear_difference:
    'No clear difference. The reply rates differ by less than chance would explain at this sample size.',
  a_higher: 'Variant A has a clearly higher reply rate at this sample size (95% confidence).',
  b_higher: 'Variant B has a clearly higher reply rate at this sample size (95% confidence).',
};

export const COMPARISON_MINIMUMS = { perVariant: 30, replies: 10 } as const;

export function compareVariants(
  a: VariantSample,
  b: VariantSample,
  minimums: { perVariant: number; replies: number } = COMPARISON_MINIMUMS,
): { verdict: VariantVerdict; z: number | null } {
  if (a.people < minimums.perVariant || b.people < minimums.perVariant || a.replies + b.replies < minimums.replies)
    return { verdict: 'not_enough_data', z: null };
  const pa = a.replies / a.people;
  const pb = b.replies / b.people;
  const pooled = (a.replies + b.replies) / (a.people + b.people);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.people + 1 / b.people));
  if (se === 0) return { verdict: 'no_clear_difference', z: 0 };
  const z = (pa - pb) / se;
  const rounded = Math.round(z * 100) / 100;
  if (Math.abs(z) < 1.96) return { verdict: 'no_clear_difference', z: rounded };
  return { verdict: z > 0 ? 'a_higher' : 'b_higher', z: rounded };
}

/** A rate as a fraction, or null for "No data" when nobody is in the denominator. */
export function rate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}
