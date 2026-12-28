import { z } from 'zod';
import { SEQUENCE_STEPS, STRUCTURE_CATEGORIES } from '@coldoutbox/core';
import { emailStructureValue } from './campaigns.ts';

/**
 * Final revamp, round 2: the email structure library, the writing workspace
 * (one draft per person and step), applying a structure, and External AI
 * batches with validated imports. Nothing here approves, schedules or sends.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const step = z.enum(SEQUENCE_STEPS);

export const structureView = emailStructureValue.extend({
  id: z.string(),
  kind: z.enum(['preset', 'custom']),
  updatedAt: isoDateTime.nullable(),
  updatedBy: z.string().nullable(),
});
export type StructureView = z.infer<typeof structureView>;

export const structureList = z.object({
  presets: z.array(structureView),
  custom: z.array(structureView),
  canManage: z.boolean(),
  limit: z.number().int(),
});
export type StructureList = z.infer<typeof structureList>;

export const saveStructureRequest = emailStructureValue;
export type EmailStructureInput = z.infer<typeof emailStructureValue>;

// ---------------------------------------------------------------------------
// Writing workspace
// ---------------------------------------------------------------------------

export const WORKSPACE_FILTERS = ['all', 'not_started', 'incomplete', 'completed', 'attention'] as const;
export const workspaceStepState = z.enum(['none', 'draft', 'attention', 'approved']);

export const writingRow = z.object({
  leadId: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  company: z.string().nullable(),
  title: z.string().nullable(),
  status: z.enum(['not_started', 'incomplete', 'completed', 'attention']),
  eligibility: z.enum(['eligible', 'held', 'blocked']),
  steps: z.array(
    z.object({
      step,
      state: workspaceStepState,
      origin: z.enum(['manual', 'pasted', 'ai', 'template', 'external_ai']).nullable(),
      /** The latest AI request for this step failed (Built-in AI). */
      aiFailed: z.boolean(),
      aiRunning: z.boolean(),
    }),
  ),
});
export type WritingRow = z.infer<typeof writingRow>;

export const writingPage = z.object({
  counts: z.object({
    total: z.number().int(),
    notStarted: z.number().int(),
    incomplete: z.number().int(),
    completed: z.number().int(),
    attention: z.number().int(),
  }),
  steps: z.array(step),
  rows: z.array(writingRow),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});
export type WritingPage = z.infer<typeof writingPage>;

export const applyStructureRequest = z.object({
  /** missing: people without a draft of the step; selected: these people (existing drafts kept unless replace). */
  scope: z.enum(['missing', 'selected', 'all']),
  leadIds: z.array(z.uuid()).max(1000).optional(),
  steps: z.array(step).min(1).max(3),
  /** Explicit: replace existing drafts that are not approved. Approved drafts are never replaced in bulk. */
  replace: z.boolean().optional(),
  expectedRevision: z.number().int().min(1),
});
export const applyStructureResult = z.object({
  written: z.number().int(),
  people: z.number().int(),
  keptExisting: z.number().int(),
  keptApproved: z.number().int(),
  noStructure: z.array(step),
  missingFields: z.number().int(),
});
export type ApplyStructureResult = z.infer<typeof applyStructureResult>;

// ---------------------------------------------------------------------------
// External AI
// ---------------------------------------------------------------------------

export const externalBatchStatus = z.enum(['ready', 'exported', 'partial', 'completed', 'attention', 'replaced']);

export const externalBatchView = z.object({
  id: z.uuid().nullable(),
  number: z.number().int(),
  label: z.string(),
  status: externalBatchStatus,
  steps: z.array(step),
  size: z.number().int(),
  done: z.number().int(),
  createdAt: isoDateTime.nullable(),
  importedAt: isoDateTime.nullable(),
  /** The structure, follow-ups or delays changed after this batch was exported. */
  stale: z.boolean(),
  lastImport: z.object({ valid: z.number().int(), invalid: z.number().int(), missing: z.number().int() }).nullable(),
});
export type ExternalBatchView = z.infer<typeof externalBatchView>;

export const externalOverview = z.object({
  steps: z.array(step),
  total: z.number().int(),
  completed: z.number().int(),
  remaining: z.number().int(),
  /** People in no open batch who still need a draft: the next batches are planned from them. */
  unassigned: z.number().int(),
  batchSize: z.number().int(),
  batches: z.array(externalBatchView),
  planned: z.array(externalBatchView),
  structureChosen: z.boolean(),
});
export type ExternalOverview = z.infer<typeof externalOverview>;

export const createBatchRequest = z.object({
  batchSize: z.number().int().min(1).max(50),
  /** Which steps to ask for: initial (with or without follow-ups) or follow-ups only. */
  include: z.enum(['all', 'initial', 'follow_ups']),
  /** Retry: the people of this batch who still need a draft. That batch is closed. */
  retryOf: z.uuid().optional(),
  /** Follow-up-only batches: also share each first email, with details not selected removed. Off by default. */
  includeEarlierEmail: z.boolean().optional(),
  expectedRevision: z.number().int().min(1),
});

export const exportField = z.object({ key: z.string(), label: z.string(), extra: z.boolean().optional() });

/** Approximate size of a prompt and its answer. No model is asked; always shown as approximate. */
export const promptEstimate = z.object({
  recipients: z.number().int(),
  fields: z.number().int(),
  chars: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  /** Large enough that an AI chat may cut its answer short. */
  large: z.boolean(),
  /** The largest batch that stays under that, when smaller than the current one. */
  recommendedBatchSize: z.number().int(),
});
export type PromptEstimate = z.infer<typeof promptEstimate>;

export const shareFieldView = z.object({
  /** Standard key, or the Extra Information label. */
  key: z.string(),
  label: z.string(),
  extra: z.boolean(),
  group: z.enum(['essential', 'professional', 'company', 'location', 'extra']),
  privacy: z.enum(['ok', 'personal', 'blocked', 'stale']),
  reason: z.string().nullable(),
  available: z.number().int(),
  averageLength: z.number().int(),
});
export type ShareFieldView = z.infer<typeof shareFieldView>;

/** The field picker for one campaign and writer: coverage over the eligible audience, computed on the server. */
export const shareFieldsView = z.object({
  writer: z.enum(['external', 'builtin']),
  /** Eligible people coverage is counted over. */
  total: z.number().int(),
  /** People the next batch is prepared from (External AI) or who can get a draft (built-in). */
  candidates: z.number().int(),
  fields: z.array(shareFieldView),
  selected: z.object({ fields: z.array(z.string()), extraFields: z.array(z.string()) }),
  /** The prompt without recipients, in characters, for the live estimate. */
  fixedChars: z.number().int(),
  steps: z.object({ initial: z.boolean(), followUps: z.number().int() }),
  batchSize: z.number().int(),
  estimate: promptEstimate,
  /** One eligible person exactly as the current selection would share them. Null without anyone. */
  sample: z.record(z.string(), z.unknown()).nullable(),
  /**
   * The same person's values for every eligible field, after privacy checks, so the picker can show
   * the preview for any selection without asking again. Never includes blocked fields.
   */
  sampleValues: z.array(z.object({ key: z.string(), label: z.string(), value: z.string(), extra: z.boolean() })),
  /** Placeholders in the structure that the current selection gives no value for. */
  missingPlaceholders: z.array(z.string()),
});
export type ShareFieldsView = z.infer<typeof shareFieldsView>;

export const externalBatchDetail = z.object({
  batch: externalBatchView,
  prompt: z.string(),
  /** Exactly what Copy and Download export: the prompt's UTF-8 size and SHA-256, to check before exporting. */
  export: z.object({ bytes: z.number().int(), sha256: z.string() }),
  /** Fields the prompt shares (a field the privacy rules now block is listed in snapshot.withheldFields instead). */
  fields: z.array(exportField),
  /** How the recipient data was made: frozen when the batch was prepared, or rebuilt (older batches). */
  snapshot: z.object({
    frozen: z.boolean(),
    preparedAt: isoDateTime.nullable(),
    /** People whose current details differ from what this batch shared. */
    changed: z.number().int(),
    /** Values with an email, phone or similar detail removed, and values shortened for the prompt. */
    redacted: z.number().int(),
    shortened: z.number().int(),
    /** People in the batch left out of the prompt: deleted, removed from the audience or blocked since. */
    omittedPeople: z.number().int(),
    /** Labels of selected Extra Information the privacy rules now block. Their values are never shared or shown. */
    withheldFields: z.array(z.string()),
    /** Selected values left out because that person has nothing in the field. */
    missingValues: z.number().int(),
  }),
  estimate: promptEstimate,
  /** The first person exactly as the prompt shares them. */
  sample: z.record(z.string(), z.unknown()).nullable(),
  recipients: z.array(
    z.object({
      ref: z.string(),
      leadId: z.uuid(),
      name: z.string().nullable(),
      company: z.string().nullable(),
      done: z.boolean(),
    }),
  ),
});
export type ExternalBatchDetail = z.infer<typeof externalBatchDetail>;

export const importRequest = z.object({
  raw: z.string().min(1).max(1_000_000),
  /** Explicit: replace existing drafts that are not approved. Without it they are kept. */
  replace: z.boolean().optional(),
  /** Explicit: also write entries marked for checking, after seeing why. */
  includeFlagged: z.boolean().optional(),
});

export const importEntryView = z.object({
  ref: z.string().nullable(),
  leadId: z.uuid().nullable(),
  name: z.string().nullable(),
  status: z.enum([
    'valid',
    'invalid',
    'missing',
    'unchanged',
    'conflict',
    'approved',
    'removed',
    'blocked',
    /** Held back until a person asks for it: changed details, another name or an unknown link. */
    'needs_check',
  ]),
  problems: z.array(z.string()),
  steps: z.array(z.object({ step, subject: z.string(), body: z.string() })),
});
export type ImportEntryView = z.infer<typeof importEntryView>;

export const importReport = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  expected: z.number().int(),
  valid: z.number().int(),
  invalid: z.number().int(),
  missing: z.number().int(),
  unchanged: z.number().int(),
  conflicts: z.number().int(),
  skipped: z.number().int(),
  needsCheck: z.number().int(),
  stale: z.boolean(),
  entries: z.array(importEntryView),
  /** Set after a confirmed import: draft versions written. Zero for a validation. */
  written: z.number().int(),
  imported: z.boolean(),
});
export type ImportReport = z.infer<typeof importReport>;

// ---------------------------------------------------------------------------
// Built-in AI progress
// ---------------------------------------------------------------------------

export const aiProgressRequest = z.object({ taskIds: z.array(z.uuid()).min(1).max(100) });
export const aiProgress = z.object({
  total: z.number().int(),
  completed: z.number().int(),
  pending: z.number().int(),
  failed: z.number().int(),
});
export type AiProgress = z.infer<typeof aiProgress>;

export const structureCategoryValue = z.enum(STRUCTURE_CATEGORIES);
