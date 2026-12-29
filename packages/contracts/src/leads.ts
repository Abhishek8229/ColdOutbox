import { z } from 'zod';
import { holdView, recipientEventView } from './protection.ts';
import {
  DOMAIN_STATES,
  IMPORT_TARGETS,
  MAIL_ROUTES,
  LEAD_TEXT_FIELDS,
  MAX_CUSTOM_VALUE,
  MAX_TAG_LENGTH,
  PRIOR_STATES,
  ROW_FLAGS,
  ROW_OUTCOMES,
  SUPPLIER_CLASSES,
} from '@coldoutbox/core';

/**
 * S02 contracts: imports, leads, sources and tags. Lead text is returned
 * exactly as stored; the web app renders it as text, never as HTML.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();

export const ATTENTION = [
  'do_not_contact',
  'prior_contact',
  'shared',
  'disposable',
  'company_mismatch',
  'personal_address',
  'possible_duplicate',
  'supplier_invalid',
  'supplier_unverified',
  'no_name',
  'no_company',
  'domain_problem',
  'domain_unchecked',
  'on_hold',
] as const;
export type Attention = (typeof ATTENTION)[number];

export const SORTS = [
  'created',
  'updated',
  'name',
  'email',
  'company',
  'title',
  'priority',
  'country',
  'domain',
  'stage',
] as const;
export type LeadSortKey = (typeof SORTS)[number];

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

export const columnTarget = z.enum(['ignore', 'custom', ...IMPORT_TARGETS]);
export const columnMapping = z.object({
  target: columnTarget,
  customLabel: z.string().max(200).optional(),
});
export type ColumnMappingInput = z.infer<typeof columnMapping>;

export const importStatus = z.enum(['uploaded', 'queued', 'running', 'completed', 'failed', 'cancelled']);
export type ImportStatusValue = z.infer<typeof importStatus>;

export const planCounts = z.object({
  rows: z.number().int(),
  created: z.number().int(),
  updated: z.number().int(),
  unchanged: z.number().int(),
  repeat: z.number().int(),
  invalid_email: z.number().int(),
  missing_email: z.number().int(),
  unreadable: z.number().int(),
  leads: z.number().int(),
  flags: z.record(z.enum(ROW_FLAGS), z.number().int()),
});
export type PlanCountsView = z.infer<typeof planCounts>;

export const importSummary = planCounts.extend({
  tagLinks: z.number().int(),
  suppressionsAdded: z.number().int(),
  sourceRows: z.number().int(),
  durationMs: z.number().int(),
  /** The list the import added its leads to, when one was chosen. */
  list: z
    .object({
      listId: z.uuid(),
      name: z.string(),
      added: z.number().int(),
      alreadyMembers: z.number().int(),
      /** The list was removed while the import waited; no membership was added. */
      missing: z.boolean(),
    })
    .optional(),
});
export type ImportSummaryView = z.infer<typeof importSummary>;

/**
 * Where an import was started from. A list gets every imported lead as a
 * member. A campaign is only remembered: its audience changes only when a
 * person reviews the imported people and confirms who joins.
 */
export const importDestination = z.object({
  listId: z.uuid().optional(),
  campaignId: z.uuid().optional(),
});
export type ImportDestinationInput = z.infer<typeof importDestination>;

export const conflictPolicy = z.record(z.string(), z.enum(['keep', 'replace']));

export const importOptions = z.object({
  sourceName: z.string(),
  tags: z.array(z.string()),
  policy: conflictPolicy,
  /** The set of import targets this mapping was made with (2: stage and lists exist). */
  mappingTargets: z.number().int().optional(),
  /** Names are kept as they were at confirmation, so the original source stays readable after a rename. */
  destination: z
    .object({
      listId: z.uuid().nullable(),
      listName: z.string().nullable(),
      campaignId: z.uuid().nullable(),
      campaignName: z.string().nullable(),
    })
    .optional(),
});

export const importDetail = z.object({
  id: z.uuid(),
  fileName: z.string(),
  fileKind: z.enum(['csv', 'xlsx']),
  fileBytes: z.number().int(),
  encoding: z.string().nullable(),
  delimiter: z.string().nullable(),
  sheetName: z.string().nullable(),
  sheetNames: z.array(z.string()),
  notes: z.array(z.string()),
  headers: z.array(z.string()),
  rowCount: z.number().int(),
  blankRows: z.number().int(),
  status: importStatus,
  mapping: z.array(columnMapping),
  suggestions: z.array(
    z.object({
      target: columnTarget,
      customLabel: z.string().optional(),
      confidence: z.enum(['exact', 'likely', 'extra', 'none']),
      reason: z.string(),
    }),
  ),
  /** Columns of a remembered mapping from before unmatched columns were kept, left out then: a person decides. */
  reviewColumns: z.array(z.number().int()),
  mappingVersion: z.number().int(),
  retainUnmapped: z.boolean(),
  rememberedMapping: z.boolean(),
  /** The first rows, for checking the mapping. */
  sample: z.array(z.array(z.string())),
  sameFile: z.object({ id: z.uuid(), fileName: z.string(), createdAt: isoDateTime, status: importStatus }).nullable(),
  options: importOptions.nullable(),
  summary: importSummary.nullable(),
  processedRows: z.number().int(),
  failureMessage: z.string().nullable(),
  createdAt: isoDateTime,
  createdBy: z.string(),
  confirmedAt: isoDateTime.nullable(),
  startedAt: isoDateTime.nullable(),
  finishedAt: isoDateTime.nullable(),
  /** Queued or running without progress for a while: offer a retry. */
  stalled: z.boolean(),
  /** Problem rows can be downloaded until staged rows are purged. */
  rowsAvailable: z.boolean(),
});
export type ImportDetail = z.infer<typeof importDetail>;

export const importListItem = z.object({
  id: z.uuid(),
  fileName: z.string(),
  fileKind: z.enum(['csv', 'xlsx']),
  status: importStatus,
  rowCount: z.number().int(),
  createdAt: isoDateTime,
  createdBy: z.string(),
  finishedAt: isoDateTime.nullable(),
  sourceName: z.string().nullable(),
  summary: importSummary.nullable(),
});
export const importList = z.object({ imports: z.array(importListItem) });
export type ImportListItem = z.infer<typeof importListItem>;

export const updateMappingRequest = z.object({
  mappingVersion: z.number().int().positive(),
  mapping: z.array(columnMapping).max(200),
  retainUnmapped: z.boolean(),
});
export type UpdateMappingRequest = z.infer<typeof updateMappingRequest>;

export const importPreview = z.object({
  mappingVersion: z.number().int(),
  /** Stage and list names in the file that the workspace does not have yet; importing creates them. */
  newStages: z.array(z.string()),
  newLists: z.array(z.string()),
  /** How many there are in all; the arrays above hold the first 50. */
  newStageCount: z.number().int(),
  newListCount: z.number().int(),
  mappingProblems: z.array(z.object({ code: z.string(), message: z.string() })),
  counts: planCounts.nullable(),
  /** Fields that will be shortened to ColdOutbox's limits, and Extra Information left out at a lead's limit. */
  shortened: z.array(z.object({ field: z.string(), label: z.string(), count: z.number().int() })),
  skipped: z.array(z.object({ field: z.string(), label: z.string(), count: z.number().int() })),
  /** Differences between repeated rows of the file; the earlier row's values are kept. */
  repeatConflicts: z.array(
    z.object({
      field: z.string(),
      label: z.string(),
      count: z.number().int(),
      samples: z.array(
        z.object({ rowNumber: z.number().int(), email: z.string(), existing: z.string(), incoming: z.string() }),
      ),
    }),
  ),
  conflicts: z.array(
    z.object({
      field: z.string(),
      label: z.string(),
      count: z.number().int(),
      samples: z.array(
        z.object({ rowNumber: z.number().int(), email: z.string(), existing: z.string(), incoming: z.string() }),
      ),
    }),
  ),
  problemRows: z.array(
    z.object({
      rowNumber: z.number().int(),
      line: z.number().int(),
      outcome: z.enum(ROW_OUTCOMES),
      flags: z.array(z.enum(ROW_FLAGS)),
      email: z.string(),
      message: z.string(),
    }),
  ),
  sourceNames: z.array(z.string()),
});
export type ImportPreview = z.infer<typeof importPreview>;

export const confirmImportRequest = z.object({
  mappingVersion: z.number().int().positive(),
  sourceName: z.string().max(200),
  tags: z.array(z.string().max(200)).max(20),
  policy: conflictPolicy,
  destination: importDestination.optional(),
});
export type ConfirmImportRequest = z.infer<typeof confirmImportRequest>;

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

const uuidList = z.array(z.uuid()).max(200);

export const leadFilter = z.object({
  search: z.string().max(200).optional(),
  /** exclude: active leads. only: the Archive. include: active and archived. deleted: the Recycle Bin. */
  archived: z.enum(['exclude', 'only', 'include', 'deleted']).optional(),
  importIds: uuidList.optional(),
  sourceIds: uuidList.optional(),
  tagIds: uuidList.optional(),
  untagged: z.boolean().optional(),
  priorities: z.array(z.number().int().min(0).max(3)).max(4).optional(),
  attention: z.array(z.enum(ATTENTION)).max(ATTENTION.length).optional(),
  supplier: z.array(z.enum(SUPPLIER_CLASSES)).max(SUPPLIER_CLASSES.length).optional(),
  prior: z.array(z.enum(PRIOR_STATES)).max(PRIOR_STATES.length).optional(),
  companyMatch: z
    .array(z.enum(['match', 'mismatch', 'personal', 'unknown']))
    .max(4)
    .optional(),
  title: z.string().max(200).optional(),
  company: z.string().max(200).optional(),
  location: z.string().max(200).optional(),
  countries: z.array(z.string().max(200)).max(50).optional(),
  industries: z.array(z.string().max(200)).max(50).optional(),
  categories: z.array(z.string().max(200)).max(50).optional(),
  stageIds: uuidList.optional(),
  noStage: z.boolean().optional(),
  listIds: uuidList.optional(),
  /** Leads first imported into one of these lists (original source, kept when they join other lists). */
  originListIds: uuidList.optional(),
  campaignIds: uuidList.optional(),
});
export type LeadFilterInput = z.infer<typeof leadFilter>;

export const leadQuery = leadFilter.extend({
  sort: z.enum(SORTS).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.union([z.literal(25), z.literal(50), z.literal(100), z.literal(200)]).optional(),
});
export type LeadQueryInput = z.infer<typeof leadQuery>;

export const priorView = z.object({
  state: z.enum(PRIOR_STATES),
  emailsSent: z.number().int().nullable(),
  initialOn: isoDate.nullable(),
  followUp1On: isoDate.nullable(),
  followUp2On: isoDate.nullable(),
});

export const domainCheckBrief = z.object({
  state: z.enum(DOMAIN_STATES),
  route: z.enum(MAIL_ROUTES),
  checkedAt: isoDateTime,
});

export const leadListItem = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  title: z.string().nullable(),
  company: z.string().nullable(),
  companyDomain: z.string().nullable(),
  emailDomain: z.string(),
  location: z.string().nullable(),
  country: z.string().nullable(),
  industry: z.string().nullable(),
  category: z.string().nullable(),
  phone: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  priority: z.number().int(),
  tags: z.array(z.string()),
  sources: z.array(z.string()),
  supplier: z.object({ label: z.string(), class: z.enum(SUPPLIER_CLASSES), checkedOn: isoDate.nullable() }).nullable(),
  checks: z.object({
    shared: z.boolean(),
    disposable: z.boolean(),
    companyMatch: z.enum(['match', 'mismatch', 'personal', 'unknown']),
    suppressed: z.boolean(),
    domain: domainCheckBrief.nullable(),
    /** S04: an active hold on the person or their company. */
    onHold: z.boolean(),
  }),
  prior: priorView,
  stage: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  lists: z.array(z.string()),
  /** How the lead first arrived; later imports and list changes never overwrite it. */
  origin: z.object({
    kind: z.enum(['list', 'campaign', 'file', 'manual']),
    label: z.string().nullable(),
    importId: z.uuid().nullable(),
  }),
  /** Campaigns the lead is in now. Being in a campaign is not the same as being emailed. */
  campaigns: z.array(z.string()),
  archived: z.boolean(),
  archivedAt: isoDateTime.nullable(),
  /** In the Recycle Bin (deleted leads are archived too). */
  deleted: z.boolean(),
  deletedAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});
export type LeadListItem = z.infer<typeof leadListItem>;

export const leadPage = z.object({
  rows: z.array(leadListItem),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pageCount: z.number().int(),
});
export type LeadPageView = z.infer<typeof leadPage>;

const named = z.object({ id: z.uuid(), name: z.string(), count: z.number().int() });

export const leadFacets = z.object({
  active: z.number().int(),
  archived: z.number().int(),
  /** Leads in the Recycle Bin. */
  deleted: z.number().int(),
  attention: z.record(z.enum(ATTENTION), z.number().int()),
  prior: z.record(z.string(), z.number().int()),
  supplier: z.record(z.string(), z.number().int()),
  sources: z.array(named),
  tags: z.array(named),
  imports: z.array(
    z.object({
      id: z.uuid(),
      fileName: z.string(),
      createdAt: isoDateTime,
      status: z.string(),
      count: z.number().int(),
    }),
  ),
  domains: z.object({
    enabled: z.boolean(),
    checkedDomains: z.number().int(),
    dueDomains: z.number().int(),
    lastCheckedAt: isoDateTime.nullable(),
  }),
});
export type LeadFacetsView = z.infer<typeof leadFacets>;

export const leadFields = z.object(
  Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, z.string().nullable()])) as Record<
    (typeof LEAD_TEXT_FIELDS)[number],
    z.ZodNullable<z.ZodString>
  >,
);

export const leadDetail = z.object({
  id: z.uuid(),
  email: z.string(),
  emailDomain: z.string(),
  fields: leadFields,
  priority: z.number().int(),
  customFields: z.record(z.string(), z.string()),
  tags: z.array(z.object({ id: z.uuid(), name: z.string() })),
  checks: z.object({
    format: z.literal('valid'),
    formatCheckedAt: isoDateTime,
    shared: z.boolean(),
    disposable: z.boolean(),
    disposableList: z.string().nullable(),
    companyMatch: z.enum(['match', 'mismatch', 'personal', 'unknown']),
    companyKey: z.string().nullable(),
  }),
  prior: priorView.extend({ lastContactOn: isoDate.nullable() }),
  suppressed: z.boolean(),
  suppressions: z.array(
    z.object({
      id: z.uuid(),
      reason: z.enum(['manual', 'imported_refusal', 'recipient_request', 'delivery_failure']),
      note: z.string().nullable(),
      createdAt: isoDateTime,
      createdBy: z.string().nullable(),
      withdrawnAt: isoDateTime.nullable(),
      withdrawnBy: z.string().nullable(),
      withdrawnNote: z.string().nullable(),
    }),
  ),
  sources: z.array(
    z.object({
      id: z.uuid(),
      sourceName: z.string().nullable(),
      importId: z.uuid().nullable(),
      importFileName: z.string().nullable(),
      importDestination: z.string().nullable().optional(),
      rowNumber: z.number().int().nullable(),
      originalEmail: z.string(),
      sourceRecordId: z.string().nullable(),
      supplierLabel: z.string().nullable(),
      supplierClass: z.enum(SUPPLIER_CLASSES),
      supplierCheckedOn: isoDate.nullable(),
      originalCreatedAt: z.string().nullable(),
      originalUpdatedAt: z.string().nullable(),
      history: z.record(z.string(), z.string()),
      retained: z.record(z.string(), z.string()),
      addedAt: isoDateTime,
    }),
  ),
  stageId: z.uuid().nullable(),
  lists: z.array(z.object({ id: z.uuid(), name: z.string() })),
  colleagues: z.number().int(),
  possibleDuplicates: z.array(
    z.object({
      id: z.uuid(),
      email: z.string(),
      fullName: z.string().nullable(),
      reason: z.enum(['linkedin', 'name_company']),
    }),
  ),
  history: z.array(
    z.object({ id: z.uuid(), occurredAt: isoDateTime, actor: z.string(), action: z.string(), reason: z.string() }),
  ),
  domain: z
    .object({
      state: z.enum(DOMAIN_STATES),
      route: z.enum(MAIL_ROUTES),
      mxHosts: z.array(z.string()),
      failure: z.string().nullable(),
      method: z.enum(['dns', 'fixture', 'none']),
      checkedAt: isoDateTime,
      expiresAt: isoDateTime,
    })
    .nullable(),
  archived: z.boolean(),
  archivedAt: isoDateTime.nullable(),
  deleted: z.boolean(),
  deletedAt: isoDateTime.nullable(),
  createdVia: z.enum(['import', 'manual']),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  version: z.number().int(),
  /** S04: the company group, holds on the person and their company, and recipient history from mail. */
  protection: z.object({
    companyGroup: z.string().nullable(),
    holds: z.array(holdView),
    events: z.array(recipientEventView),
  }),
  /** Imported note text that did not fit the Notes or an Extra Information field, oldest first. */
  additionalNotes: z.array(
    z.object({
      text: z.string(),
      sourceName: z.string().nullable(),
      importFileName: z.string().nullable(),
      addedAt: isoDateTime,
    }),
  ),
});
export type LeadDetail = z.infer<typeof leadDetail>;

export const TAG_MAX = MAX_TAG_LENGTH;

export const doNotContactRequest = z.object({ note: z.string().max(300).optional() });
export const withdrawDoNotContactRequest = z.object({ note: z.string().min(1).max(300) });
export const domainCheckQueued = z.object({ queued: z.boolean(), dueDomains: z.number().int() });

// ---------------------------------------------------------------------------
// Tracker settings, editing, bulk changes and export
// ---------------------------------------------------------------------------

export const STAGE_KINDS = ['open', 'positive', 'closed'] as const;
const nameInput = z.string().max(200);

export const leadSettings = z.object({
  stages: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      kind: z.enum(STAGE_KINDS),
      position: z.number().int(),
      count: z.number().int(),
    }),
  ),
  lists: z.array(
    z.object({ id: z.uuid(), name: z.string(), description: z.string().nullable(), count: z.number().int() }),
  ),
  views: z.array(z.object({ id: z.uuid(), name: z.string(), query: leadQuery, createdAt: isoDateTime })),
});
export type LeadSettings = z.infer<typeof leadSettings>;

export const stageRequest = z.object({ name: nameInput, kind: z.enum(STAGE_KINDS).optional() });
export const deleteStageRequest = z.object({ moveTo: z.uuid().nullable() });
export const reorderStagesRequest = z.object({ ids: z.array(z.uuid()).max(100) });
export const listRequest = z.object({ name: nameInput, description: z.string().max(300).nullable().optional() });
export const renameRequest = z.object({ name: nameInput });
export const viewRequest = z.object({ name: nameInput, query: leadQuery });
export const createdId = z.object({ id: z.uuid() });

const fieldPatch = z.object(
  Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, z.string().max(10_000).nullable().optional()])) as Record<
    (typeof LEAD_TEXT_FIELDS)[number],
    z.ZodOptional<z.ZodNullable<z.ZodString>>
  >,
);

export const updateLeadRequest = z.object({
  version: z.number().int().positive(),
  fields: fieldPatch.optional(),
  priority: z.number().int().min(0).max(3).optional(),
  stageId: z.uuid().nullable().optional(),
  customFields: z.record(z.string().max(60), z.string().max(MAX_CUSTOM_VALUE)).optional(),
  tags: z.array(z.string().max(200)).max(50).optional(),
});
export type UpdateLeadRequest = z.infer<typeof updateLeadRequest>;

export const createLeadRequest = z.object({
  email: z.string().max(320),
  fields: fieldPatch.optional(),
  priority: z.number().int().min(0).max(3).optional(),
  tags: z.array(z.string().max(200)).max(50).optional(),
});
export type CreateLeadRequest = z.infer<typeof createLeadRequest>;

export const selection = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ids'), ids: z.array(z.uuid()).min(1).max(25_000) }),
  z.object({ kind: z.literal('filter'), filter: leadFilter }),
]);
export type SelectionInput = z.infer<typeof selection>;

export const bulkAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('set_stage'), stageId: z.uuid().nullable() }),
  z.object({ type: z.literal('set_priority'), priority: z.number().int().min(0).max(3) }),
  z.object({ type: z.literal('add_tag'), tag: z.string().max(200) }),
  z.object({ type: z.literal('remove_tag'), tagId: z.uuid() }),
  z.object({ type: z.literal('add_to_list'), listId: z.uuid() }),
  z.object({ type: z.literal('remove_from_list'), listId: z.uuid() }),
  z.object({ type: z.literal('archive') }),
  z.object({ type: z.literal('restore') }),
  z.object({ type: z.literal('delete') }),
  z.object({ type: z.literal('restore_deleted') }),
  z.object({ type: z.literal('do_not_contact') }),
]);
export type BulkActionInput = z.infer<typeof bulkAction>;

export const bulkPreviewRequest = z.object({ selection, action: bulkAction });
export const bulkRequest = z.object({
  selection,
  action: bulkAction,
  expectedMatched: z.number().int().min(0),
  /** From the preview: the change applies only to exactly the leads that were reviewed. */
  selectionKey: z.string().regex(/^[0-9a-f]{64}$/),
});
export const bulkResult = z.object({
  matched: z.number().int(),
  willChange: z.number().int(),
  unchanged: z.number().int(),
  selectionKey: z.string(),
  /** Deleting: what it changes in sending, shown before confirming. */
  impact: z
    .object({
      campaigns: z.number().int(),
      runningCampaigns: z.number().int(),
      campaignMessages: z.number().int(),
      manualMessages: z.number().int(),
      inFlight: z.number().int(),
    })
    .optional(),
  /** Deleting: what was stopped. Messages already handed to the provider cannot be called back. */
  stopped: z.object({ cancelled: z.number().int(), held: z.number().int(), inFlight: z.number().int() }).optional(),
});
export type BulkResult = z.infer<typeof bulkResult>;

export const exportRequest = z.object({ selection });
