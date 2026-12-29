import { z } from 'zod';
import {
  AI_FACT_FIELDS,
  AI_PAYERS,
  AI_TASK_STATES,
  OUTCOME_KINDS,
  REPLY_LABELS,
  SEQUENCE_STEPS,
} from '@coldoutbox/core';

/**
 * S07 contracts: optional AI writing, writing samples, the workspace's own
 * provider key, company research, reply labels, recorded outcomes and the
 * contact timeline. Responses never contain a key, a prompt or message text
 * that the reader may not see.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const operationKey = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const aiModeValue = z.enum(['off', 'simulated', 'live']);

export const payerOption = z.object({
  payer: z.enum(AI_PAYERS),
  label: z.string(),
  explanation: z.string(),
  available: z.boolean(),
  /** Why it cannot be used now, in plain words. */
  reason: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  /** True when the request leaves this server. */
  external: z.boolean(),
  /** S08: drafting units one request uses from this payer (0 or 1). */
  units: z.number().int(),
  /** S08: spendable units left with this payer, or null when it does not use units. */
  balance: z.number().int().nullable(),
  /** Who pays, in plain words, including the cost of one request. */
  costText: z.string(),
  /** What information leaves ColdOutbox with this payer. */
  dataText: z.string(),
});
export type PayerOption = z.infer<typeof payerOption>;

export const aiOverview = z.object({
  mode: aiModeValue,
  research: aiModeValue,
  explanation: z.string(),
  payers: z.array(payerOption),
  credential: z
    .object({
      provider: z.literal('wiro'),
      hint: z.string(),
      configuredAt: isoDateTime,
      configuredBy: z.string().nullable(),
      lastStatus: z.string().nullable(),
      lastUsedAt: isoDateTime.nullable(),
    })
    .nullable(),
  credentialAllowed: z.boolean(),
  replySuggestions: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    reason: z.string().nullable(),
  }),
  samples: z.number().int(),
  can: z.object({ manage: z.boolean(), generate: z.boolean(), samples: z.boolean() }),
});
export type AiOverview = z.infer<typeof aiOverview>;

export const saveCredentialRequest = z.object({
  provider: z.literal('wiro'),
  apiKey: z.string().min(8).max(200),
  apiSecret: z.string().min(8).max(200).optional(),
});
export const aiSettingsRequest = z.object({ replySuggestions: z.boolean() });

export const sampleView = z.object({
  id: z.uuid(),
  title: z.string(),
  body: z.string(),
  createdAt: isoDateTime,
  createdBy: z.string().nullable(),
});
export type SampleView = z.infer<typeof sampleView>;
export const sampleList = z.object({ samples: z.array(sampleView), limit: z.number().int() });
export const sampleRequest = z.object({ title: z.string().min(1).max(80), body: z.string().min(20).max(6_000) });

const summaryFact = z.object({ id: z.uuid(), text: z.string(), sourceUrl: z.string(), retrievedAt: isoDateTime });
export const inputSummaryView = z.object({
  step: z.enum(SEQUENCE_STEPS).nullable(),
  purpose: z.string().nullable(),
  brief: z.boolean(),
  recipient: z.array(z.object({ key: z.string(), label: z.string(), value: z.string() })),
  facts: z.array(summaryFact),
  samples: z.array(z.object({ id: z.uuid(), title: z.string() })),
  /** For a follow-up: the earlier email as the writer receives it, unshared details removed. */
  earlierEmail: z.object({ subject: z.string(), body: z.string() }).nullable().optional(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
});
export type InputSummaryView = z.infer<typeof inputSummaryView>;

export const aiTaskView = z.object({
  id: z.uuid(),
  kind: z.enum(['draft', 'reply_label']),
  payer: z.enum(AI_PAYERS),
  provider: z.string(),
  model: z.string().nullable(),
  status: z.enum(AI_TASK_STATES),
  statusText: z.string(),
  errorCode: z.string().nullable(),
  errorText: z.string().nullable(),
  step: z.enum(SEQUENCE_STEPS).nullable(),
  createdAt: isoDateTime,
  finishedAt: isoDateTime.nullable(),
  requestedBy: z.string().nullable(),
  costUsd: z.string().nullable(),
  /** S08: drafting units this request reserved or used (0 or 1). */
  units: z.number().int(),
  regenerate: z.boolean(),
  /** S08: an owner may close it (an uncertain hosted request), returning its unit without asking again. */
  resolvable: z.boolean(),
  /** Can be asked to read the provider's result again (an unfinished or unclear provider task). */
  checkable: z.boolean(),
  inputs: inputSummaryView.nullable(),
});
export type AiTaskView = z.infer<typeof aiTaskView>;

/** What a draft request would use and who would pay, shown before a person confirms. */
export const draftAiPreview = z.object({
  available: z.boolean(),
  reason: z.string().nullable(),
  enabledForCampaign: z.boolean(),
  payers: z.array(payerOption),
  inputs: inputSummaryView.nullable(),
  /** The draft version and provider input shown here; a request sends it back unchanged. */
  fingerprint: fingerprint.nullable(),
  latest: aiTaskView.nullable(),
  /** Text pasted from another tool works without any key. */
  manualAlwaysAvailable: z.literal(true),
});
export type DraftAiPreview = z.infer<typeof draftAiPreview>;

export const generateRequest = z.object({
  payer: z.enum(AI_PAYERS),
  fingerprint,
  operationKey,
  confirm: z.literal(true),
  /** S08: the person asked to write an existing AI draft again; it uses another unit. */
  regenerate: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Company research
// ---------------------------------------------------------------------------

export const factView = z.object({
  id: z.uuid(),
  text: z.string(),
  sourceUrl: z.string(),
  retrievedAt: isoDateTime,
  status: z.enum(['pending', 'approved', 'rejected']),
  decidedAt: isoDateTime.nullable(),
  decidedBy: z.string().nullable(),
});
export type FactView = z.infer<typeof factView>;

export const researchView = z.object({
  id: z.uuid(),
  url: z.string(),
  status: z.enum(['queued', 'done', 'failed', 'unavailable']),
  errorCode: z.string().nullable(),
  errorText: z.string().nullable(),
  pageTitle: z.string().nullable(),
  simulated: z.boolean(),
  retrievedAt: isoDateTime.nullable(),
  requestedAt: isoDateTime,
  requestedBy: z.string().nullable(),
  facts: z.array(factView),
});

export const researchOverview = z.object({
  mode: aiModeValue,
  explanation: z.string(),
  enabledForCampaign: z.boolean(),
  canRun: z.boolean(),
  companies: z.array(
    z.object({
      companyKey: z.string(),
      name: z.string(),
      website: z.string().nullable(),
      people: z.number().int(),
      research: researchView.nullable(),
    }),
  ),
  truncated: z.boolean(),
});
export type ResearchOverview = z.infer<typeof researchOverview>;

export const researchRequest = z.object({ companyKey: z.string().min(1).max(300), url: z.string().min(4).max(500) });
export const factDecisionRequest = z.object({ decision: z.enum(['approved', 'rejected']) });

// ---------------------------------------------------------------------------
// Reply labels and outcomes
// ---------------------------------------------------------------------------

export const messageLabelView = z.object({
  messageId: z.uuid(),
  label: z.enum(REPLY_LABELS).nullable(),
  labelledAt: isoDateTime.nullable(),
  labelledBy: z.string().nullable(),
  suggestion: z.enum(REPLY_LABELS).nullable(),
  suggestedAt: isoDateTime.nullable(),
  corrections: z.number().int(),
  task: aiTaskView.nullable(),
});
export const conversationLabels = z.object({
  messages: z.array(messageLabelView),
  canLabel: z.boolean(),
  suggestions: z.object({ available: z.boolean(), reason: z.string().nullable(), payer: payerOption.nullable() }),
});
export type ConversationLabels = z.infer<typeof conversationLabels>;
export const labelRequest = z.object({ label: z.enum(REPLY_LABELS) });
export const suggestRequest = z.object({ operationKey, payer: z.enum(AI_PAYERS), confirm: z.literal(true) });

export const outcomeView = z.object({
  id: z.uuid(),
  outcome: z.enum(OUTCOME_KINDS),
  campaignId: z.uuid().nullable(),
  campaignName: z.string().nullable(),
  note: z.string().nullable(),
  recordedAt: isoDateTime,
  recordedBy: z.string().nullable(),
  withdrawnAt: isoDateTime.nullable(),
});
export const outcomeList = z.object({
  outcomes: z.array(outcomeView),
  campaigns: z.array(z.object({ id: z.uuid(), name: z.string() })),
  canRecord: z.boolean(),
});
export type OutcomeList = z.infer<typeof outcomeList>;
export const outcomeRequest = z.object({
  outcome: z.enum(OUTCOME_KINDS),
  campaignId: z.uuid().nullable(),
  note: z.string().max(300).optional(),
});

export const timelineEvent = z.object({
  at: isoDateTime,
  kind: z.string(),
  code: z.string(),
  text: z.string(),
  step: z.enum(SEQUENCE_STEPS).nullable(),
  campaignId: z.uuid().nullable(),
  campaignName: z.string().nullable(),
  actor: z.string().nullable(),
  detail: z.string().nullable(),
});
export type TimelineEventView = z.infer<typeof timelineEvent>;
export const leadTimelineView = z.object({
  events: z.array(timelineEvent),
  /** Some mailboxes are not readable by this person, so their mail events are left out. */
  mailLimited: z.boolean(),
});
export type LeadTimelineView = z.infer<typeof leadTimelineView>;

export const aiFactFieldValue = z.enum(AI_FACT_FIELDS);
