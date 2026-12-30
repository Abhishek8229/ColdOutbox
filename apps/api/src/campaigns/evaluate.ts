/**
 * The campaign evaluator moved to @coldoutbox/db in S06, so the worker runs
 * the same eligibility and approval checks immediately before dispatch that
 * the API shows on screen. Re-exported here for the S05 routes.
 */
export {
  approvalCheck,
  evaluate,
  findingText,
  fullyApproved,
  isCurrent,
  isPlanning,
  issueText,
  loadContext,
  planFingerprintOf,
  sha256,
  templateFingerprint,
  type CampaignContext,
  type EvaluateOptions,
  type EvaluatedRecipient,
  type EvaluatedStep,
  type TemplateState,
} from '@coldoutbox/db';
