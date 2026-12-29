/**
 * Pre-launch checks (1.16, 1.50): who in a campaign's audience is eligible,
 * held or blocked, and why. Eligibility, approval and sending readiness are
 * separate decisions (PRD.md, "What approval means"); this module decides the
 * first only. An imported, validated or "VALID" address is never permission
 * to write to someone: permission needs its own recorded evidence.
 */

import type { SequenceStep } from '../leads/followups.ts';

export const BLOCK_REASONS = [
  'do_not_contact',
  'archived',
  'prior_refusal',
  'prior_bounce',
  'domain_cannot_receive',
  'disposable',
] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

export const HOLD_REASONS_FOR_RECIPIENT = [
  'recipient_hold',
  'company_hold',
  'sender_hold',
  'sender_domain_hold',
  'sender_unavailable',
  'no_sender',
  'prior_outreach',
  'existing_conversation',
  'other_campaign',
  'possible_duplicate',
  'no_permission',
  'permission_expired',
] as const;
export type RecipientHoldReason = (typeof HOLD_REASONS_FOR_RECIPIENT)[number];

export const RECIPIENT_WARNINGS = [
  'shared_address',
  'previous_failure',
  'domain_unchecked',
  'public_mail',
  'address_check_old',
  'address_age_unknown',
] as const;

/** A list older than this gets a freshness warning. */
export const LIST_FRESHNESS_DAYS = 90;
export type RecipientWarning = (typeof RECIPIENT_WARNINGS)[number];

export type EligibilityReason = BlockReason | RecipientHoldReason;

export const ELIGIBILITY_TEXT: Record<EligibilityReason | RecipientWarning, { label: string; explanation: string }> = {
  do_not_contact: {
    label: 'Do not contact',
    explanation:
      'The address is on the workspace do-not-contact list (an opt-out, an imported refusal, a permanent delivery failure or a person’s decision). No approval can override it.',
  },
  archived: {
    label: 'Archived or deleted lead',
    explanation: 'The lead is archived or in the Recycle Bin. Restore it to include it; nothing restarts on its own.',
  },
  prior_refusal: {
    label: 'Refused before',
    explanation: 'The imported history says this person was not interested. Earlier refusals stay excluded.',
  },
  prior_bounce: {
    label: 'Bounced before',
    explanation: 'The imported history records a bounce for this address.',
  },
  domain_cannot_receive: {
    label: 'Domain cannot receive mail',
    explanation: 'The email domain does not exist, refuses mail (null MX) or has no mail route.',
  },
  disposable: { label: 'Temporary inbox', explanation: 'The address belongs to a temporary-inbox service.' },
  recipient_hold: {
    label: 'Person on hold',
    explanation:
      'An active hold on this person: a delayed or unclear delivery, an out-of-office reply, a possible stop request or a hold by hand.',
  },
  company_hold: { label: 'Company on hold', explanation: 'The person’s company is on hold.' },
  sender_hold: {
    label: 'Sending mailbox on hold',
    explanation:
      'The mailbox assigned to this person is on hold (for example a provider restriction). Work is never moved to another mailbox to get around it.',
  },
  sender_domain_hold: {
    label: 'Sending domain on hold',
    explanation:
      'The domain of the assigned mailbox is on hold (authentication, spam refusals or a blocklist listing).',
  },
  sender_unavailable: {
    label: 'Sending mailbox not connected',
    explanation: 'The assigned mailbox is disconnected, needs reconnecting or was removed.',
  },
  no_sender: { label: 'No sending mailbox', explanation: 'The campaign has no sending mailbox selected yet.' },
  prior_outreach: {
    label: 'Contacted before',
    explanation:
      'The imported history records earlier outreach or a reply. Review it before writing again; history never schedules a step.',
  },
  existing_conversation: {
    label: 'Existing conversation',
    explanation: 'A conversation with this person is already in a connected mailbox. Handle it there first.',
  },
  other_campaign: {
    label: 'In another campaign',
    explanation:
      'The person is also in another active campaign draft. Two campaigns cannot both write to the same person; remove them from one.',
  },
  possible_duplicate: {
    label: 'Possible duplicate',
    explanation:
      'Another person in this audience has the same LinkedIn profile, or the same name at the same company, with a different address.',
  },
  no_permission: {
    label: 'No permission evidence',
    explanation:
      'No dated evidence is recorded that this person may be contacted for this purpose. An imported or checked address is not permission.',
  },
  permission_expired: {
    label: 'Permission evidence expired',
    explanation: 'The recorded evidence has passed its review date. Record it again if it still applies.',
  },
  shared_address: {
    label: 'Shared mailbox',
    explanation: 'An address such as careers@ that a team reads. Not invalid, but write accordingly.',
  },
  previous_failure: {
    label: 'Earlier delivery report',
    explanation: 'A connected mailbox received a delivery report about this address before.',
  },
  domain_unchecked: {
    label: 'Domain not checked',
    explanation: 'No domain result yet. Run the lead checks to confirm the domain receives mail.',
  },
  public_mail: {
    label: 'Public mail service',
    explanation: 'An address at a service such as Gmail. It says nothing about the employer.',
  },
  address_check_old: {
    label: 'Address checked long ago',
    explanation:
      'The last recorded check of this address is more than 90 days old. People change jobs; check it again.',
  },
  address_age_unknown: {
    label: 'Old address, never checked',
    explanation:
      'Added more than 90 days ago with no recorded check, so how current it is is unknown. An older list bounces more.',
  },
};

/** Facts about one person in the audience, read in one query. */
export interface RecipientFlags {
  archived: boolean;
  suppressed: boolean;
  priorState: string;
  domainProblem: boolean;
  domainChecked: boolean;
  disposable: boolean;
  shared: boolean;
  personal: boolean;
  recipientHold: boolean;
  companyHold: boolean;
  existingConversation: boolean;
  otherCampaign: boolean;
  possibleDuplicate: boolean;
  previousFailure: boolean;
  permission: 'valid' | 'expired' | 'none';
  /** 'stale': the latest recorded check is old. 'unknown': never checked and added long ago. */
  freshness?: 'stale' | 'unknown' | null;
}

export interface SenderState {
  connected: boolean;
  held: boolean;
  domainHeld: boolean;
}

export type EligibilityStatus = 'eligible' | 'held' | 'blocked';

export interface EligibilityDecision {
  status: EligibilityStatus;
  /** Every reason that applies, most serious first. The first one is the primary reason. */
  reasons: EligibilityReason[];
  warnings: RecipientWarning[];
}

export function decideEligibility(f: RecipientFlags, sender: SenderState | null): EligibilityDecision {
  const blocked: BlockReason[] = [];
  const held: RecipientHoldReason[] = [];
  const warnings: RecipientWarning[] = [];
  if (f.suppressed) blocked.push('do_not_contact');
  if (f.archived) blocked.push('archived');
  if (f.priorState === 'not_interested') blocked.push('prior_refusal');
  if (f.priorState === 'bounced') blocked.push('prior_bounce');
  if (f.domainProblem) blocked.push('domain_cannot_receive');
  if (f.disposable) blocked.push('disposable');
  if (f.recipientHold) held.push('recipient_hold');
  if (f.companyHold) held.push('company_hold');
  if (!sender) held.push('no_sender');
  else {
    if (!sender.connected) held.push('sender_unavailable');
    if (sender.held) held.push('sender_hold');
    if (sender.domainHeld) held.push('sender_domain_hold');
  }
  if (['unclear', 'contacted', 'replied', 'interested'].includes(f.priorState)) held.push('prior_outreach');
  if (f.existingConversation) held.push('existing_conversation');
  if (f.otherCampaign) held.push('other_campaign');
  if (f.possibleDuplicate) held.push('possible_duplicate');
  if (f.permission === 'none') held.push('no_permission');
  if (f.permission === 'expired') held.push('permission_expired');
  if (f.shared) warnings.push('shared_address');
  if (f.previousFailure) warnings.push('previous_failure');
  if (!f.domainChecked && !f.domainProblem) warnings.push('domain_unchecked');
  if (f.personal) warnings.push('public_mail');
  if (f.freshness === 'stale') warnings.push('address_check_old');
  if (f.freshness === 'unknown') warnings.push('address_age_unknown');
  const reasons: EligibilityReason[] = [...blocked, ...held];
  return { status: blocked.length > 0 ? 'blocked' : held.length > 0 ? 'held' : 'eligible', reasons, warnings };
}

/**
 * The reasons that still stop one step of a sequence that is already under way. The outreach claim already covers
 * other campaigns, and a follow-up's own conversation is expected. Dispatch, plan approval and Apply approvals
 * share this rule.
 */
export function stepBlockingReasons(reasons: EligibilityReason[], step: SequenceStep): EligibilityReason[] {
  return reasons.filter(
    (r) =>
      r !== 'other_campaign' && r !== 'possible_duplicate' && !(step !== 'initial' && r === 'existing_conversation'),
  );
}

/** The recorded basis for writing to someone. A person attests it, with a reference; it is never inferred. */
export const PERMISSION_BASES = ['requested', 'relationship', 'referral', 'assessed'] as const;
export type PermissionBasis = (typeof PERMISSION_BASES)[number];

export const PERMISSION_BASIS_TEXT: Record<PermissionBasis, { label: string; explanation: string }> = {
  requested: {
    label: 'They asked to be contacted',
    explanation: 'The person asked you to write to this address, for example in a reply or at an event.',
  },
  relationship: {
    label: 'Existing relationship',
    explanation: 'You already work with or know this person professionally.',
  },
  referral: { label: 'Referral', explanation: 'Someone the person knows introduced you or suggested you write.' },
  assessed: {
    label: 'Assessed as expected and lawful',
    explanation:
      'You assessed, under the rules that apply to you, that a message about this purpose is expected and lawful, and recorded where that assessment is kept.',
  },
};

/** Evidence older than this needs a fresh review. */
export const PERMISSION_REVIEW_DAYS = 365;

/**
 * Why a manual (Compose) email may be written to an address: recorded permission, or a message the person sent
 * first. Without either, the sender records a basis when they confirm.
 */
export const CONTACT_BASIS_STATES = ['recorded', 'conversation', 'missing', 'expired', 'withdrawn'] as const;
export type ContactBasisState = (typeof CONTACT_BASIS_STATES)[number];

export const needsContactBasis = (state: ContactBasisState): boolean =>
  state === 'missing' || state === 'expired' || state === 'withdrawn';
