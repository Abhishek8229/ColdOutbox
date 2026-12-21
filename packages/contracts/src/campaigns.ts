import { z } from 'zod';
import {
  AI_FACT_FIELDS,
  APPROVAL_MODES,
  BLOCK_REASONS,
  BUILDER_SECTIONS,
  DRAFT_APPROVAL_STATES,
  HOLD_REASONS_FOR_RECIPIENT,
  LIMITING_FACTORS,
  PERMISSION_BASES,
  RECIPIENT_WARNINGS,
  SEQUENCE_STEPS,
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
});
export type CampaignSettingsView = z.infer<typeof campaignSettings>;

export const createCampaignRequest = z.object({
  name: z.string().min(1).max(120),
  timeZone: z.string().min(1).max(64).optional(),
});
export const saveCampaignRequest = z.object({
  expectedRevision: z.number().int().min(1),
  name: z.string().max(120),
  settings: campaignSettings,
});
export type SaveCampaignRequest = z.infer<typeof saveCampaignRequest>;
export const modeRequest = z.object({ expectedRevision: z.number().int().min(1), mode: approvalModeValue });
export const revisionRequest = z.object({ expectedRevision: z.number().int().min(1) });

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
  lists: z.array(z.object({ id: z.uuid(), name: z.string(), members: z.number().int() })),
  pendingListMembers: z.number().int(),
  mailboxes: z.array(senderOption),
  templates: z.array(stepTemplateView),
  /** S07: variant B's own templates, for steps where B has its own text. */
  variantTemplates: z.array(stepTemplateView).optional(),
  revisions: z.array(revisionView),
  can: z.object({ edit: z.boolean(), approve: z.boolean(), recordPermission: z.boolean() }),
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

export const audienceRow = z.object({
  leadId: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  company: z.string().nullable(),
  source: z.enum(['list', 'manual']),
  flags: z.array(z.string()),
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
  }),
  rows: z.array(audienceRow),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});
export type AudiencePage = z.infer<typeof audiencePage>;

export const audienceUpdateRequest = z.object({
  expectedRevision: z.number().int().min(1),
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
    z.object({ leadId: z.uuid(), email: z.string(), step: stepValue, fields: z.array(z.string()) }),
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
  origin: z.enum(['manual', 'pasted', 'ai', 'reverted']),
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
  origin: z.enum(['template', 'manual', 'pasted', 'ai']).optional(),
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
    schedule: z.string(),
  }),
});
export type PlanView = z.infer<typeof planView>;
export const planApprovalRequest = z.object({ fingerprint, revision: z.number().int().min(1) });

export const recordPermissionRequest = z.object({
  leadIds: z.array(z.uuid()).max(1000).optional(),
  allMissing: z.boolean().optional(),
  basis: z.enum(PERMISSION_BASES),
  reference: z.string().min(3).max(300),
});
export const recordPermissionResult = z.object({ recorded: z.number().int(), alreadyRecorded: z.number().int() });
export const withdrawPermissionRequest = z.object({ note: z.string().min(1).max(300) });

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

export const simulateRequest = z.object({ scope: z.enum(['eligible', 'approved']).optional() });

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
  effects: z.object({
    emailsSent: z.literal(0),
    jobsCreated: z.literal(0),
    capacityReserved: z.literal(0),
    aiUnitsUsed: z.literal(0),
    countersChanged: z.literal(0),
  }),
});
export type SimulationResult = z.infer<typeof simulationResult>;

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
