/** The recipient facts a campaign may share with AI. A leaf module, so sharing rules need no campaign settings. */

/** Lead fields the AI writer may be given. Nothing else about a person ever leaves the app. */
export const AI_FACT_FIELDS = [
  'first_name',
  'last_name',
  'title',
  'company',
  'company_domain',
  'website',
  'city',
  'country',
  'industry',
  // Added with Extra Information sharing. Order matters only for display; saved selections keep working.
  'full_name',
  'category',
  'company_size',
  'region',
  'location',
  /** A person's own LinkedIn profile: never a default, selected only explicitly with a notice. */
  'linkedin',
] as const;
export type AiFactField = (typeof AI_FACT_FIELDS)[number];
