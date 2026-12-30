import { z } from 'zod';
import {
  AI_FACT_FIELDS,
  APPROVAL_MODES,
  BLOCK_REASONS,
  BUILDER_SECTIONS,
  DRAFT_APPROVAL_STATES,
  HOLD_REASONS_FOR_RECIPIENT,
  LIMITING_FACTORS,
  OUTREACH_CATEGORIES,
  OUTREACH_FLAGS,
  PACING_LIMITS,
  PERMISSION_BASES,
  RECIPIENT_WARNINGS,
  SENDING_PATTERNS,
  SEQUENCE_STEPS,
  STRUCTURE_CATEGORIES,
  WRITING_METHODS,
} from '@coldoutbox/core';

/**
 * S05 contracts: campaign drafts, audiences, exact drafts, approvals,
 * quality warnings, pre-launch checks and the forecast. Nothing here
 * schedules or sends; responses say so where it matters.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);

export const stepValue = z.enum(SEQUENCE_STEPS);
export const approvalModeValue = z.enum(APPROVAL_MODES);
const reasonCode = z.enum([...BLOCK_REASONS, ...HOLD_REASONS_FOR_RECIPIENT]);
const warningCode = z.enum(RECIPIENT_WARNINGS);

const stepTemplate = z.object({ subject: z.string().max(200), body: z.string().max(10_000) });
const followUpTemplate = stepTemplate.extend({ delayDays: z.number().int().min(1).max(60) });

const structureStepValue = z.object({ subject: z.string().max(200), body: z.string().max(4_000) });
export const emailStructureValue = z.object({
  name: z.string().max(80),
  category: z.enum(STRUCTURE_CATEGORIES),
  description: z.string().max(200),
  subject: z.string().max(200),
  body: z.string().max(4_000),
  signature: z.string().max(1_000),
  followUps: z.array(structureStepValue).max(2),
});
export const writingSettingsValue = z.object({
  method: z.enum(WRITING_METHODS),
  category: z.enum(STRUCTURE_CATEGORIES),
  structure: emailStructureValue
    .extend({
      source: z.object({ kind: z.enum(['preset', 'custom', 'blank', 'template']), id: z.string().max(80).nullable() }),
    })
    .nullable(),
  background: z.string().max(2_000),
  instructions: z.string().max(1_000),
  fields: z.array(z.enum(AI_FACT_FIELDS)).max(20),
  /** Extra Information labels shared with External AI; omitted when none. */
  extraFields: z.array(z.string().max(60)).max(100).optional(),
  batchSize: z.number().int().min(1).max(50),
});

export const campaignSettings = z.object({
  purpose: z.string().max(300),
  audience: z.object({ listIds: z.array(z.uuid()).max(50) }),
  senders: z.object({ mailboxIds: z.array(z.uuid()).max(50) }),
  sequence: z.object({
    followUps: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    initial: stepTemplate,
    followUp1: followUpTemplate,
    followUp2: followUpTemplate,
    signature: z.string().max(1_000),
  }),
  schedule: z.object({
    timeZone: z.string().min(1).max(64),
    startDate: isoDate.nullable(),
    endDate: isoDate.nullable(),
    days: z.array(z.number().int().min(1).max(7)).max(7),
    windowStart: time,
    windowEnd: time,
    excluded: z.array(z.object({ from: isoDate, to: isoDate, label: z.string().max(60) })).max(50),
  }),
  limits: z.object({
    mailboxDaily: z.number().int().min(1).max(200),
    domainDaily: z.number().int().min(1).max(600),
    campaignDaily: z.number().int().min(1).max(2000),
    companyDaily: z.number().int().min(1).max(20),
  }),
  /** S06, optional gradual sending (2.08). Omitted or null means off. */
  gradual: z
    .object({ startDaily: z.number().int().min(1).max(200), stepDaily: z.number().int().min(1).max(50) })
    .nullable()
    .optional(),
  /** Sending pattern. Omitted for campaigns saved before patterns existed: they keep the original fixed pace. */
  pacing: z
    .object({
      pattern: z.enum(SENDING_PATTERNS),
      minMinutes: z.number().int().min(PACING_LIMITS.floorMinutes).max(PACING_LIMITS.maxMinutes).optional(),
      maxMinutes: z.number().int().min(PACING_LIMITS.floorMinutes).max(PACING_LIMITS.maxMinutes).optional(),
    })
    .nullable()
    .optional(),
  /** S07, optional A/B test (2.12). Omitted or null means no test. */
  experiment: z
    .object({
      id: z.uuid(),
      name: z.string().max(80),
      variantB: z.object({ initial: stepTemplate, followUp1: stepTemplate, followUp2: stepTemplate }),
      observationDays: z.number().int().min(3).max(60),
    })
    .nullable()
    .optional(),
  /** S07, optional AI writing help (1.43, 1.44). Omitted or null means off. */
  ai: z
    .object({
      allowedFields: z.array(z.enum(AI_FACT_FIELDS)).max(20),
      extraFields: z.array(z.string().max(60)).max(100).optional(),
      sampleIds: z.array(z.uuid()).max(3),
      brief: z.string().max(1_500),
    })
    .nullable()
    .optional(),
  /** S07, optional company research (2.10). Omitted or null means off. */
  research: z
    .object({ enabled: z.literal(true) })
    .nullable()
    .optional(),
  /** Final revamp: how emails are written. Omitted for campaigns that keep one shared template. */
  writing: writingSettingsValue.nullable().optional(),
  /** Optional mailbox-specific website attribution ({{portfolio_link}}). Omitted or null means off. */
  attribution: z
    .object({ enabled: z.literal(true) })
    .nullable()
    .optional(),
});
export type CampaignSettingsView = z.infer<typeof campaignSettings>;

export const createCampaignRequest = z.object({
  name: z.string().min(1).max(120),
  timeZone: z.string().min(1).max(64).optional(),
  /** Final revamp: chosen in the creation dialog (defaults there: individual, External AI). Omitted: individual and one shared template, as before. */
  approvalMode: approvalModeValue.optional(),
  writingMethod: z.enum(WRITING_METHODS).optional(),
});
export const saveCampaignRequest = z.object({
  expectedRevision: z.number().int().min(1),
  name: z.string().max(120),
  settings: campaignSettings,
});
export type SaveCampaignRequest = z.infer<typeof saveCampaignRequest>;
export const modeRequest = z.object({ expectedRevision: z.number().int().min(1), mode: approvalModeValue });
export const revisionRequest = z.object({ expectedRevision: z.number().int().min(1) });
/** Deleting needs the word typed by the person, checked again on the server. */
export const deleteCampaignRequest = z.object({
  expectedRevision: z.number().int().min(1),
  confirm: z.literal('delete'),
});

const problem = z.object({ section: z.enum(BUILDER_SECTIONS), field: z.string(), message: z.string() });

export const campaignSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  status: z.enum(['draft', 'archived']),
  approvalMode: approvalModeValue,
  revision: z.number().int(),
  audienceCount: z.number().int(),
  followUps: z.number().int(),
  senders: z.number().int(),
  startDate: isoDate.nullable(),
  problems: z.number().int(),
  updatedAt: isoDateTime,
  updatedBy: z.string().nullable(),
  runState: z.enum(['not_launched', 'running', 'paused', 'cancelled', 'completed']),
});
export type CampaignSummary = z.infer<typeof campaignSummary>;
export const campaignList = z.object({
  campaigns: z.array(campaignSummary),
  archived: z.array(campaignSummary),
  canCreate: z.boolean(),
});

export const qualityFindingView = z.object({
  code: z.string(),
  blocking: z.boolean(),
  field: z.enum(['subject', 'body']),
  sample: z.string().nullable(),
  label: z.string(),
  explanation: z.string(),
  acknowledged: z.boolean(),
});
export type QualityFindingView = z.infer<typeof qualityFindingView>;

/** Final revamp: one specific problem of a draft, where it is and what fixes it. */
export const draftProblemView = z.object({
  code: z.string(),
  step: stepValue,
  field: z.enum(['subject', 'body', 'signature', 'sender', 'draft']),
  token: z.string().nullable(),
  location: z.string(),
  message: z.string(),
  fix: z.enum(['edit', 'signature', 'senders', 'write']),
});
export type DraftProblemView = z.infer<typeof draftProblemView>;

export const templateIssueView = z.object({
  code: z.string(),
  field: z.enum(['subject', 'body', 'signature']),
  text: z.string(),
  message: z.string(),
});

export const stepTemplateView = z.object({
  step: stepValue,
  planned: z.boolean(),
  fingerprint,
  issues: z.array(templateIssueView),
  findings: z.array(qualityFindingView),
});
export type StepTemplateView = z.infer<typeof stepTemplateView>;

export const senderOption = z.object({
  id: z.uuid(),
  email: z.string(),
  domain: z.string(),
  displayName: z.string().nullable(),
  provider: z.enum(['google', 'microsoft']),
  status: z.string(),
  simulated: z.boolean(),
  canSend: z.boolean(),
  held: z.boolean(),
  domainHeld: z.boolean(),
  coverage: z.string(),
  selected: z.boolean(),
  /** True when the address is also a workspace member's sign-in account. Shown, never chosen automatically. */
  signInAccount: z.boolean(),
  /** The mailbox's own website attribution link when it is set up and turned on under Mailboxes, else null. */
  websiteLink: z.string().nullable(),
});
export type SenderOption = z.infer<typeof senderOption>;

export const revisionView = z.object({
  revision: z.number().int(),
  name: z.string(),
  approvalMode: approvalModeValue,
  audienceCount: z.number().int(),
  changed: z.array(z.string()),
  createdAt: isoDateTime,
  createdBy: z.string().nullable(),
});

export const campaignDetail = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  name: z.string(),
  status: z.enum(['draft', 'archived']),
  approvalMode: approvalModeValue,
  revision: z.number().int(),
  settings: campaignSettings,
  audienceCount: z.number().int(),
  createdAt: isoDateTime,
  createdBy: z.string().nullable(),
  updatedAt: isoDateTime,
  updatedBy: z.string().nullable(),
  problems: z.array(problem),
  /** No mailbox is connected yet: the campaign can be prepared, approved and simulated, but not sent. */
  planning: z.boolean(),
  lists: z.array(z.object({ id: z.uuid(), name: z.string(), members: z.number().int() })),
  pendingListMembers: z.number().int(),
  mailboxes: z.array(senderOption),
  templates: z.array(stepTemplateView),
  /** S07: variant B's own templates, for steps where B has its own text. */
  variantTemplates: z.array(stepTemplateView).optional(),
  revisions: z.array(revisionView),
  can: z.object({ edit: z.boolean(), approve: z.boolean(), recordPermission: z.boolean() }),
  /**
   * Final revamp: with a writing method, how many eligible people have every planned email written without
   * problems, and where the rest are (open External AI batches, the next unfinished draft).
   */
  writingProgress: z
    .object({
      total: z.number().int(),
      completed: z.number().int(),
      remaining: z.number().int(),
      attention: z.number().int(),
      notExported: z.number().int(),
      batches: z.array(
        z.object({ id: z.uuid(), number: z.number().int(), label: z.string(), pending: z.number().int() }),
      ),
      next: z.object({ leadId: z.uuid(), step: stepValue }).nullable(),
      text: z.string(),
    })
    .nullable()
    .optional(),
  /** S06: whether this server can send at all, and the campaign's sending state. */
  sending: z.object({
    available: z.boolean(),
    explanation: z.string(),
    runState: z.enum(['not_launched', 'running', 'paused', 'cancelled', 'completed']),
  }),
});
export type CampaignDetail = z.infer<typeof campaignDetail>;

// ---------------------------------------------------------------------------
// Audience
// ---------------------------------------------------------------------------

/** Workspace-wide outreach history of one person (final revamp). Membership and sending are separate facts. */
export const outreachRow = z.object({
  leadId: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  company: z.string().nullable(),
  category: z.enum(OUTREACH_CATEGORIES),
  flags: z.array(z.enum(OUTREACH_FLAGS)),
  campaigns: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      status: z.enum(['draft', 'archived']),
      runState: z.string(),
      sent: z.number().int(),
    }),
  ),
  sentCount: z.number().int(),
  lastContact: z
    .object({
      at: isoDateTime,
      campaignId: z.uuid().nullable(),
      campaignName: z.string().nullable(),
      mailboxEmail: z.string(),
      status: z.string(),
    })
    .nullable(),
  priorLastContactOn: isoDate.nullable(),
});
export type OutreachRowView = z.infer<typeof outreachRow>;

export const audienceRow = z.object({
  leadId: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  company: z.string().nullable(),
  source: z.enum(['list', 'manual']),
  flags: z.array(z.string()),
  /** Other campaigns and earlier sending, for the details. */
  history: outreachRow.pick({ campaigns: true, sentCount: true, lastContact: true }).nullable(),
});

export const audiencePage = z.object({
  total: z.number().int(),
  fromLists: z.number().int(),
  addedByHand: z.number().int(),
  pendingListMembers: z.number().int(),
  duplicates: z.number().int(),
  conflicts: z.object({
    otherCampaign: z.number().int(),
    existingConversation: z.number().int(),
    priorOutreach: z.number().int(),
    doNotContact: z.number().int(),
    /** Emailed by ColdOutbox before, from any campaign or reply. */
    contactedHere: z.number().int(),
    activeCampaign: z.number().int(),
    draftCampaign: z.number().int(),
  }),
  rows: z.array(audienceRow),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});
export type AudiencePage = z.infer<typeof audiencePage>;

/** People to check before they join: from an import, picked leads, lists or a search. */
export const audienceSource = z
  .object({
    importId: z.uuid().optional(),
    leadIds: z.array(z.uuid()).max(5000).optional(),
    listIds: z.array(z.uuid()).max(50).optional(),
    search: z.string().min(1).max(200).optional(),
  })
  .refine((s) => [s.importId, s.leadIds, s.listIds, s.search].filter((v) => v !== undefined).length === 1, {
    error: 'Name exactly one source.',
  });
export type AudienceSourceInput = z.infer<typeof audienceSource>;

export const audienceReview = z.object({
  /** Distinct people in the source. */
  total: z.number().int(),
  /** One primary category per person, so the counts add up to the total. */
  categories: z.array(z.object({ category: z.enum(OUTREACH_CATEGORIES), count: z.number().int() })),
  /** The people, most serious first; at most 2,000 are listed. */
  rows: z.array(outreachRow),
  defaultInclude: z.array(z.enum(OUTREACH_CATEGORIES)),
  /** Categories that can never be added. */
  neverAdded: z.array(z.enum(OUTREACH_CATEGORIES)),
});
export type AudienceReview = z.infer<typeof audienceReview>;

export const audienceUpdateRequest = z.object({
  expectedRevision: z.number().int().min(1),
  /** Add reviewed people: the server classifies them again now and adds only the chosen categories. */
  addFrom: z
    .object({
      source: audienceSource,
      include: z.array(z.enum(OUTREACH_CATEGORIES)).min(1).max(OUTREACH_CATEGORIES.length),
      excludeLeadIds: z.array(z.uuid()).max(5000).optional(),
    })
    .optional(),
  listIds: z.array(z.uuid()).max(50).optional(),
  refreshLists: z.boolean().optional(),
  addLeadIds: z.array(z.uuid()).max(1000).optional(),
  addSearch: z.string().min(1).max(200).optional(),
  removeLeadIds: z.array(z.uuid()).max(1000).optional(),
});
export type AudienceUpdateRequest = z.infer<typeof audienceUpdateRequest>;

export const audienceUpdateResult = z.object({
  added: z.number().int(),
  removed: z.number().int(),
  total: z.number().int(),
  revision: z.number().int(),
});

export const audienceSearch = z.object({
  rows: z.array(
    z.object({
      id: z.uuid(),
      email: z.string(),
      name: z.string().nullable(),
      company: z.string().nullable(),
      enrolled: z.boolean(),
      suppressed: z.boolean(),
      category: z.enum(OUTREACH_CATEGORIES).nullable(),
      flags: z.array(z.enum(OUTREACH_FLAGS)),
    }),
  ),
  total: z.number().int(),
});

// ---------------------------------------------------------------------------
// Pre-launch checks and recipients
// ---------------------------------------------------------------------------

const stepCounts = z.object({
  step: stepValue,
  approved: z.number().int(),
  awaiting: z.number().int(),
  rejected: z.number().int(),
  needsDetails: z.number().int(),
  notAllowed: z.number().int(),
  needsAcknowledgment: z.number().int(),
});

export const campaignChecks = z.object({
  computedAt: isoDateTime,
  audience: z.number().int(),
  eligibility: z.object({ eligible: z.number().int(), held: z.number().int(), blocked: z.number().int() }),
  reasons: z.array(
    z.object({
      code: reasonCode,
      status: z.enum(['blocked', 'held']),
      label: z.string(),
      explanation: z.string(),
      count: z.number().int(),
      primary: z.number().int(),
    }),
  ),
  warnings: z.array(
    z.object({ code: warningCode, label: z.string(), explanation: z.string(), count: z.number().int() }),
  ),
  content: z.object({ complete: z.number().int(), missingDetails: z.number().int(), notAllowed: z.number().int() }),
  missing: z.array(z.object({ field: z.string(), label: z.string(), count: z.number().int() })),
  missingSamples: z.array(
    z.object({
      leadId: z.uuid(),
      email: z.string(),
      step: stepValue,
      fields: z.array(z.string()),
      /** Final revamp: the first specific problem, in words. */
      problem: z.string().optional(),
    }),
  ),
  approval: z.object({
    mode: approvalModeValue,
    fullyApproved: z.number().int(),
    awaiting: z.number().int(),
    rejected: z.number().int(),
    needsAcknowledgment: z.number().int(),
    planApproved: z.boolean().nullable(),
    byStep: z.array(stepCounts),
  }),
  readiness: z.object({
    simulatedReady: z.number().int(),
    realReady: z.number().int(),
    realReasons: z.array(z.string()),
  }),
  /**
   * The people a bulk permission confirmation would cover. The digest identifies exactly those people, so a
   * confirmation is refused when the set changed after it was shown. Withdrawn permissions are never included.
   */
  permissionTargets: z.object({
    count: z.number().int(),
    digest: z.string(),
    withdrawn: z.number().int(),
    /** Where those people came from, largest first. */
    sources: z.array(z.object({ name: z.string(), count: z.number().int(), oldestAddedOn: z.string().nullable() })),
  }),
  senders: z.array(
    z.object({
      id: z.uuid(),
      email: z.string(),
      domain: z.string(),
      recipients: z.number().int(),
      connected: z.boolean(),
      held: z.boolean(),
      domainHeld: z.boolean(),
      canSend: z.boolean(),
      simulated: z.boolean(),
      coverage: z.string(),
    }),
  ),
});
export type CampaignChecks = z.infer<typeof campaignChecks>;

/**
 * How the campaign's people are assigned to a set of sending mailboxes, by the same assignment the checks,
 * launch and worker use (never an estimated split). Read-only; the set may be the builder's unsaved choice.
 */
export const senderDistribution = z.object({
  /** Everyone in the audience, as counted in the pre-launch checks. */
  total: z.number().int(),
  /** People kept by a mailbox that is not chosen here, so no chosen mailbox writes to them. */
  unassigned: z.number().int(),
  mailboxes: z.array(
    z.object({
      id: z.string(),
      /** Null when the mailbox is no longer in this workspace. */
      email: z.string().nullable(),
      domain: z.string(),
      recipients: z.number().int(),
      /** The website link this mailbox's recipients get with campaign attribution on; null when not set up. */
      websiteLink: z.string().nullable(),
    }),
  ),
});
export type SenderDistribution = z.infer<typeof senderDistribution>;

export const recipientRow = z.object({
  leadId: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  company: z.string().nullable(),
  sender: z.object({ id: z.uuid(), email: z.string() }).nullable(),
  status: z.enum(['eligible', 'held', 'blocked']),
  reasons: z.array(reasonCode),
  warnings: z.array(warningCode),
  steps: z.array(z.object({ step: stepValue, state: z.enum(DRAFT_APPROVAL_STATES), fingerprint })),
});
export type RecipientRowView = z.infer<typeof recipientRow>;

export const recipientPage = z.object({
  rows: z.array(recipientRow),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});

// ---------------------------------------------------------------------------
// Exact drafts and decisions
// ---------------------------------------------------------------------------

export const decisionView = z.object({
  id: z.uuid(),
  scope: z.enum(['message', 'plan']),
  decision: z.enum(['approved', 'rejected']),
  mode: approvalModeValue,
  step: stepValue.nullable(),
  revision: z.number().int(),
  decidedAt: isoDateTime,
  decidedBy: z.string().nullable(),
  note: z.string().nullable(),
  subject: z.string().nullable(),
  batch: z.boolean(),
  /** False when a later change means this decision no longer counts. Kept in the history either way. */
  current: z.boolean(),
});
export type DecisionView = z.infer<typeof decisionView>;

export const permissionView = z.object({
  id: z.uuid(),
  basis: z.enum(PERMISSION_BASES),
  reference: z.string(),
  reviewOn: isoDate,
  recordedAt: isoDateTime,
  recordedBy: z.string().nullable(),
  withdrawnAt: isoDateTime.nullable(),
  withdrawnBy: z.string().nullable(),
  withdrawnNote: z.string().nullable(),
});

export const draftVersionView = z.object({
  id: z.uuid(),
  origin: z.enum(['manual', 'pasted', 'ai', 'template', 'external_ai', 'reverted']),
  subject: z.string(),
  body: z.string(),
  createdAt: isoDateTime,
  createdBy: z.string().nullable(),
  current: z.boolean(),
  /** For an AI version: what it was written from. */
  aiTaskId: z.uuid().nullable(),
});
export type DraftVersionView = z.infer<typeof draftVersionView>;

export const draftStepView = z.object({
  step: stepValue,
  delayDays: z.number().int(),
  fingerprint,
  subject: z.string(),
  body: z.string(),
  links: z.array(z.string()),
  /**
   * Mailbox website attribution of this draft, when the campaign uses it: the website link of the
   * mailbox that actually sends it ({{portfolio_link}} resolved; null when that mailbox has none),
   * whether the message contains it, and link problems. The link is part of the approved body.
   */
  attribution: z
    .object({
      url: z.string().nullable(),
      used: z.boolean(),
      problems: z.array(z.string()),
    })
    .nullable()
    .optional(),
  missing: z.array(z.object({ field: z.string(), label: z.string() })),
  edited: z.boolean(),
  editedAt: isoDateTime.nullable(),
  editedBy: z.string().nullable(),
  /** The text the editor starts from, with its placeholders: the hand edit when there is one, else the template and signature. */
  editSource: z.object({ subject: z.string(), body: z.string() }),
  findings: z.array(qualityFindingView),
  /** Where an acknowledgment of this draft's warnings is recorded: the step's template, or this edited draft. */
  ackTarget: z.object({ leadId: z.uuid().nullable(), fingerprint }),
  state: z.enum(DRAFT_APPROVAL_STATES),
  blocker: z.string().nullable(),
  canApprove: z.boolean(),
  latest: decisionView.nullable(),
  previousApproved: z
    .object({ subject: z.string(), body: z.string(), decidedAt: isoDateTime, decidedBy: z.string().nullable() })
    .nullable(),
  /** S07: how the current version was written. */
  origin: z.enum(['template', 'manual', 'pasted', 'ai', 'external_ai']).optional(),
  /** Final revamp: the campaign structure filled for this person, a starting point that is not saved yet. */
  structureSource: z.object({ subject: z.string(), body: z.string() }).nullable().optional(),
  /** Final revamp: each specific problem that keeps this draft from approval. */
  problems: z.array(draftProblemView).optional(),
  /** S07: every saved version of this person's draft, newest first. Nothing is lost on an edit or regeneration. */
  versions: z.array(draftVersionView).optional(),
});
export type DraftStepView = z.infer<typeof draftStepView>;

export const draftView = z.object({
  campaignId: z.uuid(),
  revision: z.number().int(),
  mode: approvalModeValue,
  lead: z.object({
    id: z.uuid(),
    email: z.string(),
    name: z.string().nullable(),
    company: z.string().nullable(),
    title: z.string().nullable(),
  }),
  sender: z.object({ id: z.uuid(), email: z.string(), name: z.string().nullable() }).nullable(),
  status: z.enum(['eligible', 'held', 'blocked']),
  reasons: z.array(reasonCode),
  warnings: z.array(warningCode),
  facts: z.array(z.object({ key: z.string(), label: z.string(), value: z.string() })),
  permission: z.array(permissionView),
  steps: z.array(draftStepView),
  history: z.array(decisionView),
  can: z.object({ approve: z.boolean(), edit: z.boolean(), recordPermission: z.boolean() }),
  /** S07: the person's A/B variant, or null without a test. */
  variant: z.enum(['a', 'b']).nullable().optional(),
  /** Final revamp: the campaign's writing method, null for one shared template. Used to link to the right editor. */
  writingMethod: z.enum(WRITING_METHODS).nullable().optional(),
});
export type DraftView = z.infer<typeof draftView>;

export const editDraftRequest = z.object({
  fingerprint,
  subject: z.string().max(200).optional(),
  body: z.string().max(12_000).optional(),
  revert: z.boolean().optional(),
  /** S07: text pasted from another tool is recorded as such. It is reviewed like any edit. */
  origin: z.enum(['manual', 'pasted']).optional(),
});
export const decisionRequest = z.object({
  decision: z.enum(['approved', 'rejected']),
  fingerprint,
  note: z.string().max(300).optional(),
});
export const acknowledgeRequest = z.object({
  step: stepValue,
  leadId: z.uuid().nullable(),
  fingerprint,
  code: z.string().min(1).max(40),
});
export const acknowledgedResponse = z.object({ acknowledged: z.boolean() });

export const queueRow = z.object({
  leadId: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  step: stepValue,
  fingerprint,
  subject: z.string(),
  preview: z.string(),
  senderEmail: z.string().nullable(),
  state: z.enum(DRAFT_APPROVAL_STATES),
  edited: z.boolean(),
});
export type QueueRow = z.infer<typeof queueRow>;

export const approvalQueue = z.object({
  mode: approvalModeValue,
  revision: z.number().int(),
  rows: z.array(queueRow),
  counts: z.object({
    awaiting: z.number().int(),
    needsAcknowledgment: z.number().int(),
    approved: z.number().int(),
    rejected: z.number().int(),
    needsDetails: z.number().int(),
    notAllowed: z.number().int(),
  }),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});
export type ApprovalQueue = z.infer<typeof approvalQueue>;

export const batchApprovalRequest = z.object({
  items: z
    .array(z.object({ leadId: z.uuid(), step: stepValue, fingerprint }))
    .min(1)
    .max(500),
});
export const batchApprovalResult = z.object({
  approved: z.number().int(),
  excluded: z.number().int(),
  remaining: z.number().int(),
  batchId: z.uuid(),
});

export const planView = z.object({
  revision: z.number().int(),
  mode: approvalModeValue,
  fingerprint,
  approvable: z.boolean(),
  blockers: z.array(z.string()),
  approved: z
    .object({ decidedAt: isoDateTime, decidedBy: z.string().nullable(), revision: z.number().int() })
    .nullable(),
  /** A plan approval exists but a later change means it no longer counts. */
  staleApproval: z.boolean(),
  summary: z.object({
    audience: z.number().int(),
    eligible: z.number().int(),
    followUps: z.number().int(),
    senders: z.number().int(),
    editedDrafts: z.number().int(),
    /** Messages changed since the plan was approved and not reviewed again. */
    changedSinceApproval: z.number().int(),
    schedule: z.string(),
  }),
});
export type PlanView = z.infer<typeof planView>;
export const planApprovalRequest = z.object({ fingerprint, revision: z.number().int().min(1) });

export const recordPermissionRequest = z.object({
  leadIds: z.array(z.uuid()).max(1000).optional(),
  allMissing: z.boolean().optional(),
  /** With allMissing: permissionTargets.digest of the checks the person confirmed. */
  audienceDigest: z.string().max(64).optional(),
  /** For people chosen one by one only: record again after an earlier withdrawal, as its own decision. */
  reinstateWithdrawn: z.boolean().optional(),
  basis: z.enum(PERMISSION_BASES),
  reference: z.string().min(3).max(300),
});
export const recordPermissionResult = z.object({
  recorded: z.number().int(),
  alreadyRecorded: z.number().int(),
  skippedWithdrawn: z.number().int(),
});
export const withdrawPermissionRequest = z.object({ note: z.string().min(1).max(300) });

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

/** Assumed mailboxes for a campaign with none connected. Used by the simulation only; never stored. */
export const planningCapacity = z.object({
  mailboxes: z.number().int().min(1).max(10),
  perMailboxDaily: z.number().int().min(1).max(200),
});
export type PlanningCapacity = z.infer<typeof planningCapacity>;

export const simulateRequest = z.object({
  scope: z.enum(['eligible', 'approved']).optional(),
  planning: planningCapacity.optional(),
});

export const simulationResult = z.object({
  simulated: z.literal(true),
  generatedAt: isoDateTime,
  scope: z.enum(['eligible', 'approved']),
  timeZone: z.string(),
  audience: z.object({
    unique: z.number().int(),
    eligible: z.number().int(),
    held: z.number().int(),
    blocked: z.number().int(),
    awaitingApproval: z.number().int(),
    approved: z.number().int(),
    missingDetails: z.number().int(),
    included: z.number().int(),
  }),
  forecast: z.object({
    startDate: isoDate.nullable(),
    firstSendDate: isoDate.nullable(),
    lastSendDate: isoDate.nullable(),
    nextEligibleAt: isoDateTime.nullable(),
    sendingDays: z.number().int(),
    calendarDays: z.number().int(),
    days: z.array(
      z.object({
        date: isoDate,
        initial: z.number().int(),
        followUp1: z.number().int(),
        followUp2: z.number().int(),
      }),
    ),
    totals: z.object({
      initial: z.number().int(),
      followUp1: z.number().int(),
      followUp2: z.number().int(),
      total: z.number().int(),
      maxPossible: z.number().int(),
    }),
    peakDay: z.number().int(),
    averagePerSendingDay: z.number(),
    perMailbox: z.array(
      z.object({
        id: z.string(),
        email: z.string(),
        domain: z.string(),
        initial: z.number().int(),
        followUps: z.number().int(),
        total: z.number().int(),
        peak: z.number().int(),
      }),
    ),
    perDomain: z.array(
      z.object({ domain: z.string(), mailboxes: z.number().int(), total: z.number().int(), peak: z.number().int() }),
    ),
    unfinished: z.object({
      contacts: z.number().int(),
      messages: z.number().int(),
      initial: z.number().int(),
      followUp1: z.number().int(),
      followUp2: z.number().int(),
    }),
    unfitted: z.array(z.object({ leadId: z.uuid(), email: z.string() })),
    limiting: z.array(z.object({ factor: z.enum(LIMITING_FACTORS), days: z.number().int(), text: z.string() })),
    clockChanges: z.array(z.object({ date: isoDate, from: z.string(), to: z.string() })),
    windowNotes: z.array(z.string()),
    spacingMinutes: z.number().int().nullable(),
    problems: z.array(z.string()),
  }),
  realReadiness: z.object({ ready: z.boolean(), reasons: z.array(z.string()) }),
  /** The hypothetical capacity used when no mailbox is connected; null when real mailboxes were used. */
  planning: planningCapacity.nullable(),
  effects: z.object({
    emailsSent: z.literal(0),
    jobsCreated: z.literal(0),
    capacityReserved: z.literal(0),
    aiUnitsUsed: z.literal(0),
    countersChanged: z.literal(0),
  }),
});
export type SimulationResult = z.infer<typeof simulationResult>;

const dayCount = z.object({ date: isoDate, n: z.number().int() });
const workLoad = z.object({
  mailboxes: z.array(
    z.object({
      id: z.uuid(),
      days: z.array(dayCount),
      campaigns: z.array(z.object({ id: z.uuid(), name: z.string() })),
    }),
  ),
  domains: z.array(z.object({ domain: z.string(), days: z.array(dayCount) })),
  workspace: z.array(dayCount),
});

/**
 * What the schedule preview needs, read once per sender choice; the browser then plans locally with
 * the same scheduling functions the launch and the worker use, so typing never waits for the server.
 * Recipients are the people currently eligible, as compact columns: the index of their assigned
 * mailbox and of their company group (null for public mail services).
 */
export const scheduleLoad = z.object({
  generatedAt: isoDateTime,
  /** The zone the per-date counts below are in. */
  timeZone: z.string(),
  mailboxes: z.array(z.object({ id: z.uuid(), email: z.string(), domain: z.string() })),
  recipients: z.object({
    mailbox: z.array(z.number().int()),
    company: z.array(z.number().int().nullable()),
  }),
  /** People in the audience who are not currently eligible (held, blocked or missing details). */
  notEligible: z.number().int(),
  workspaceDaily: z.number().int(),
  /** Global limits shared by every campaign: mailbox ID → limit, sending domain → limit. */
  globalLimits: z.object({
    mailbox: z.record(z.string(), z.number().int()),
    domain: z.record(z.string(), z.number().int()),
  }),
  launchedAt: isoDateTime.nullable(),
  /** Other campaigns' (and replies' or tests') planned and reserved work in the shared ceilings. */
  shared: workLoad,
  /** This campaign's own planned and reserved work, once it is running. */
  own: workLoad,
});
export type ScheduleLoad = z.infer<typeof scheduleLoad>;

export const approvalsOverview = z.object({
  campaigns: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      approvalMode: approvalModeValue,
      revision: z.number().int(),
      audienceCount: z.number().int(),
      awaiting: z.number().int(),
      needsAcknowledgment: z.number().int(),
      approved: z.number().int(),
      planApproved: z.boolean().nullable(),
    }),
  ),
});
export type ApprovalsOverview = z.infer<typeof approvalsOverview>;
