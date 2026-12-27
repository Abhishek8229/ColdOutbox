/**
 * Workspace-wide outreach history for people about to join a campaign, so the
 * same person is not written to twice through different campaigns or
 * mailboxes. Campaign membership and actual sending are kept apart: being in
 * another draft is not "contacted", and an imported lead that was never sent
 * anything is "new".
 *
 * Each person gets one primary category, most serious first, so a summary
 * adds up to the number of people. Every other fact that applies is kept as a
 * flag for the details. Warnings never lift a block: a do-not-contact entry,
 * an archived lead or an imported refusal or bounce stays blocked whatever a
 * person acknowledges, and the server's own eligibility checks still run
 * before every send.
 */

export const OUTREACH_CATEGORIES = [
  'blocked',
  'in_audience',
  'replied',
  'contacted',
  'active_campaign',
  'draft_campaign',
  'past_campaign',
  'new',
] as const;
export type OutreachCategory = (typeof OUTREACH_CATEGORIES)[number];

export const OUTREACH_FLAGS = [
  'unsubscribed',
  'bounced',
  'do_not_contact',
  'archived',
  'refused_before',
  'in_audience',
  'existing_conversation',
  'replied_before',
  'contacted_here',
  'contacted_before_import',
  'active_campaign',
  'draft_campaign',
  'past_campaign',
  'delivery_report',
] as const;
export type OutreachFlag = (typeof OUTREACH_FLAGS)[number];

export const OUTREACH_TEXT: Record<OutreachCategory, { label: string; explanation: string }> = {
  blocked: {
    label: 'Cannot be contacted',
    explanation:
      'Unsubscribed, bounced, on the do-not-contact list, archived or refused before. These people are never added, and no acknowledgment changes that.',
  },
  in_audience: { label: 'Already in this audience', explanation: 'Already in this campaign. Nobody is added twice.' },
  replied: {
    label: 'Existing conversation',
    explanation: 'A conversation with this person exists, or the imported history records a reply. Handle it first.',
  },
  contacted: {
    label: 'Contacted before',
    explanation:
      'ColdOutbox sent this person an email before, or the imported history records earlier outreach. Check when and from which mailbox.',
  },
  active_campaign: {
    label: 'In another active campaign',
    explanation:
      'In a campaign that is sending or paused. Two campaigns never both write to one person; the second one holds them.',
  },
  draft_campaign: {
    label: 'In another draft campaign',
    explanation:
      'In a campaign that has not been launched. Nothing was sent to them from it. If both campaigns launch, the second one holds them.',
  },
  past_campaign: {
    label: 'In an earlier campaign',
    explanation:
      'In a campaign that finished, was cancelled or archived, without an email sent to them. If that campaign is not archived, it still holds them.',
  },
  new: { label: 'New', explanation: 'Never contacted and in no other campaign.' },
};

export const OUTREACH_FLAG_TEXT: Record<OutreachFlag, string> = {
  unsubscribed: 'Unsubscribed',
  bounced: 'Bounced',
  do_not_contact: 'Do not contact',
  archived: 'Archived',
  refused_before: 'Refused before',
  in_audience: 'Already in this audience',
  existing_conversation: 'Existing conversation',
  replied_before: 'Replied before (imported)',
  contacted_here: 'Emailed by ColdOutbox',
  contacted_before_import: 'Contacted before (imported)',
  active_campaign: 'In an active campaign',
  draft_campaign: 'In a draft campaign',
  past_campaign: 'In an earlier campaign',
  delivery_report: 'Earlier delivery report',
};

export interface OtherCampaignFact {
  id: string;
  name: string;
  status: 'draft' | 'archived';
  runState: string;
  /** Messages ColdOutbox handed over to this person from that campaign. */
  sent: number;
}

export interface OutreachFacts {
  suppression: 'manual' | 'imported_refusal' | 'recipient_request' | 'delivery_failure' | null;
  archived: boolean;
  priorState: string;
  existingConversation: boolean;
  deliveryReport: boolean;
  inCurrentAudience: boolean;
  /** Other campaigns the person is in now (removed memberships are not counted). */
  campaigns: OtherCampaignFact[];
  /** Messages ColdOutbox handed over to this address, any campaign or reply. */
  sentCount: number;
}

export interface OutreachDecision {
  category: OutreachCategory;
  flags: OutreachFlag[];
}

const ACTIVE_RUN = new Set(['running', 'paused']);

export function classifyOutreach(f: OutreachFacts): OutreachDecision {
  const flags: OutreachFlag[] = [];
  if (f.suppression === 'recipient_request') flags.push('unsubscribed');
  if (f.suppression === 'delivery_failure' || f.priorState === 'bounced') flags.push('bounced');
  if (f.suppression === 'manual' || f.suppression === 'imported_refusal') flags.push('do_not_contact');
  if (f.archived) flags.push('archived');
  if (f.priorState === 'not_interested') flags.push('refused_before');
  if (f.inCurrentAudience) flags.push('in_audience');
  if (f.existingConversation) flags.push('existing_conversation');
  if (f.priorState === 'replied' || f.priorState === 'interested') flags.push('replied_before');
  if (f.sentCount > 0) flags.push('contacted_here');
  if (f.priorState === 'contacted' || f.priorState === 'unclear') flags.push('contacted_before_import');
  const others = f.campaigns;
  const isActive = (c: OtherCampaignFact) => c.status === 'draft' && ACTIVE_RUN.has(c.runState);
  const isDraft = (c: OtherCampaignFact) => c.status === 'draft' && c.runState === 'not_launched';
  if (others.some(isActive)) flags.push('active_campaign');
  if (others.some(isDraft)) flags.push('draft_campaign');
  if (others.some((c) => !isActive(c) && !isDraft(c))) flags.push('past_campaign');
  if (f.deliveryReport) flags.push('delivery_report');

  const has = (...k: OutreachFlag[]) => k.some((x) => flags.includes(x));
  const category: OutreachCategory = has('unsubscribed', 'bounced', 'do_not_contact', 'archived', 'refused_before')
    ? 'blocked'
    : has('in_audience')
      ? 'in_audience'
      : has('existing_conversation', 'replied_before')
        ? 'replied'
        : has('contacted_here', 'contacted_before_import')
          ? 'contacted'
          : has('active_campaign')
            ? 'active_campaign'
            : has('draft_campaign')
              ? 'draft_campaign'
              : has('past_campaign')
                ? 'past_campaign'
                : 'new';
  return { category, flags };
}

/** Categories that may be added to an audience. Blocked people never are; people already in it are not added again. */
export const ADDABLE_CATEGORIES: readonly OutreachCategory[] = [
  'replied',
  'contacted',
  'active_campaign',
  'draft_campaign',
  'past_campaign',
  'new',
];

/** Added unless a person unticks them: nothing in their history needs a second look. */
export const DEFAULT_INCLUDED: readonly OutreachCategory[] = ['new', 'past_campaign'];

// ---------------------------------------------------------------------------
// Mailbox and domain performance notes (advisory only)
// ---------------------------------------------------------------------------

/** Below this many accepted emails in a period, rates are not judged. */
export const MIN_SENT_FOR_RATES = 30;

export interface PerformanceFacts {
  sent: number;
  replies: number;
  bounces: number;
  /** Website visits with this mailbox's code; null when analytics are not connected or not available. */
  visits: number | null;
  previous: { sent: number; replies: number; bounces: number; visits: number | null };
  /** The other mailboxes together, for comparison. */
  peers: { sent: number; replies: number; bounces: number };
}

export const PERFORMANCE_NOTES = [
  'insufficient_data',
  'high_bounce_rate',
  'bounce_increase',
  'reply_decline',
  'replies_below_peers',
  'visits_decline',
  'no_recorded_visits',
] as const;
export type PerformanceNote = (typeof PERFORMANCE_NOTES)[number];

export const PERFORMANCE_NOTE_TEXT: Record<PerformanceNote, { tone: 'info' | 'warn'; text: string }> = {
  insufficient_data: {
    tone: 'info',
    text: `Fewer than ${String(MIN_SENT_FOR_RATES)} emails in this period: too few to judge rates.`,
  },
  high_bounce_rate: {
    tone: 'warn',
    text: 'At least 5% of emails bounced. Check the lead list and the domain before sending more.',
  },
  bounce_increase: {
    tone: 'warn',
    text: 'Bounces are at least twice the previous period’s rate. Check recent imports and the domain.',
  },
  reply_decline: {
    tone: 'warn',
    text: 'Replies fell to less than half of the previous period’s rate. A placement test can show where mail lands.',
  },
  replies_below_peers: {
    tone: 'info',
    text: 'Replies are well below the other mailboxes’ rate. Worth a placement test; low replies alone prove nothing.',
  },
  visits_decline: {
    tone: 'info',
    text: 'Recorded website visits fell to less than half of the previous period’s rate per email.',
  },
  no_recorded_visits: {
    tone: 'info',
    text: 'No recorded website visits. Not proof of spam placement: scanners, privacy blockers and plain-text readers all affect counts.',
  },
};

const rate = (n: number, d: number) => (d > 0 ? n / d : 0);

/**
 * Advisory notes for one mailbox or domain over one period. Never a score and
 * never a stop: real protection (bounce pauses, holds, limits) runs elsewhere.
 */
export function performanceNotes(f: PerformanceFacts): PerformanceNote[] {
  if (f.sent < MIN_SENT_FOR_RATES) return f.sent > 0 ? ['insufficient_data'] : [];
  const out: PerformanceNote[] = [];
  const bounceRate = rate(f.bounces, f.sent);
  const prevEnough = f.previous.sent >= MIN_SENT_FOR_RATES;
  if (f.bounces >= 3 && bounceRate >= 0.05) out.push('high_bounce_rate');
  else if (prevEnough && f.bounces >= 3 && bounceRate >= 2 * rate(f.previous.bounces, f.previous.sent))
    out.push('bounce_increase');
  if (
    prevEnough &&
    f.previous.replies >= 3 &&
    rate(f.replies, f.sent) < 0.5 * rate(f.previous.replies, f.previous.sent)
  )
    out.push('reply_decline');
  else if (
    f.peers.sent >= 2 * MIN_SENT_FOR_RATES &&
    rate(f.peers.replies, f.peers.sent) >= 0.02 &&
    rate(f.replies, f.sent) < rate(f.peers.replies, f.peers.sent) / 3
  )
    out.push('replies_below_peers');
  if (f.visits !== null) {
    if (f.visits === 0) out.push('no_recorded_visits');
    else if (
      prevEnough &&
      f.previous.visits !== null &&
      f.previous.visits >= 5 &&
      rate(f.visits, f.sent) < 0.5 * rate(f.previous.visits, f.previous.sent)
    )
      out.push('visits_decline');
  }
  return out;
}
