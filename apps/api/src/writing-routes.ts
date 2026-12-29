import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  API_PREFIX,
  aiProgress,
  aiProgressRequest,
  applyStructureRequest,
  applyStructureResult,
  createBatchRequest,
  errorBody,
  externalBatchDetail,
  externalOverview,
  importReport,
  importRequest,
  saveStructureRequest,
  shareFieldsView,
  structureList,
  structureView,
  writingPage,
  type ExternalBatchDetail,
  type ExternalBatchView,
  type ImportEntryView,
  type ImportReport,
  type PromptEstimate,
  type ShareFieldsView,
  type StructureView,
  type WritingRow,
} from '@coldoutbox/contracts';
import {
  AI_FACT_FIELDS,
  IMPORT_PROBLEMS,
  LARGE_PROMPT,
  LEGACY_EXPORT_FIELDS,
  PRESET_STRUCTURES,
  STEP_LABELS,
  STRUCTURE_LIMITS,
  activityReason,
  batchCode,
  batchLabel,
  buildExternalPrompt,
  can,
  cleanSelection,
  exportFieldLabel,
  classifyFieldLabel,
  estimateOutputTokens,
  estimateTokens,
  fieldCoverage,
  fill,
  missingPlaceholders,
  normalizeStructure,
  parseExternalResponse,
  perRecipientChars,
  planBatches,
  linksIn,
  readBatchSnapshot,
  changedDetails,
  isRecipientWarning,
  recipientDetails,
  importedDraftConcerns,
  recipientRef,
  recommendedBatchSize,
  shareObject,
  shareValues,
  scrubEarlierText,
  sharedFingerprint,
  structureStep,
  type BatchSnapshot,
  type RecipientBasis,
  type CampaignSettings,
  type ShareSelection,
  type SequenceStep,
  type WritingSettings,
} from '@coldoutbox/core';
import {
  bumpChangeSeq,
  closeExternalBatch,
  countStructures,
  draftTaskCounts,
  evaluate,
  getCampaign,
  getExternalBatch,
  getStructure,
  insertEdits,
  insertExternalBatch,
  insertStructure,
  latestCampaignDraftTasks,
  listExternalBatches,
  listStructures,
  loadContext,
  recordActivity,
  recipientDigests,
  recipientFactsOf,
  recordBatchImport,
  removeStructure,
  updateStructure,
  type CampaignContext,
  type CampaignRow,
  type EvaluatedRecipient,
  type ExternalBatchRow,
  type NewEdit,
  type RecipientRow,
  type StructureRow,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * Final revamp, round 2: the email structure library, the writing workspace
 * (one draft per person and step), filling drafts from a structure without
 * AI, and External AI batches. Every route checks the role on the server and
 * runs in one row security transaction; campaign, batch and person IDs from
 * the browser are always looked up inside the workspace and campaign. Nothing
 * here calls a model, approves, schedules or sends. Every draft written here
 * is a new version that needs approval like any other.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };
const uuid = { type: 'string', format: 'uuid' } as const;
const params = (...names: string[]) =>
  ({ type: 'object', properties: Object.fromEntries(names.map((n) => [n, uuid])), required: names }) as const;

type CampaignParams = { workspaceId: string; campaignId: string };
type BatchParams = CampaignParams & { batchId: string };

const PAGE_SIZE = 50;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);
const actor = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';

const factsOf = (row: RecipientRow) => recipientFactsOf(row);

const nameOf = (row: RecipientRow): string | null =>
  row.fullName ?? ([row.firstName, row.lastName].filter(Boolean).join(' ') || null);

async function campaignFor(tx: Transaction, access: WorkspaceAccess, id: string, lock = false): Promise<CampaignRow> {
  const c = await getCampaign(tx, access.workspaceId, id, { lock });
  if (!c) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
  return c;
}

function editable(c: CampaignRow, expectedRevision?: number): void {
  if (c.status !== 'draft')
    throw new AppError('campaign_archived', 'This campaign is archived. Restore it to change it.', 409);
  if (expectedRevision !== undefined && expectedRevision !== c.revision)
    throw new AppError(
      'stale_revision',
      'This campaign changed after you opened it. Save or reload first; nothing was written.',
      409,
    );
}

function writingOf(ctx: CampaignContext): WritingSettings {
  const w = ctx.settings.writing;
  if (!w)
    throw new AppError(
      'no_writing_method',
      'This campaign uses one shared template. Choose a writing method under Messages and follow-ups first.',
      409,
    );
  return w;
}

const activity = (
  tx: Transaction,
  request: FastifyRequest,
  access: WorkspaceAccess,
  campaign: CampaignRow,
  reason: string,
) =>
  recordActivity(tx, {
    workspaceId: access.workspaceId,
    actorUserId: access.userId,
    actorName: actor(request),
    action: 'draft.edited',
    reason,
    subjectType: 'campaign',
    subjectId: campaign.id,
    subjectLabel: campaign.name.slice(0, 200),
    correlationId: request.id,
  });

// ---------------------------------------------------------------------------
// Draft state per person, for the writing workspace
// ---------------------------------------------------------------------------

type StepState = 'none' | 'draft' | 'attention' | 'approved';

/** An externally written draft whose recipient changed (or cannot be checked) and was not yet reviewed. */
const needsRecipientReview = (s: EvaluatedRecipient['steps'][number]) =>
  s.findings.some((f) => isRecipientWarning(f.code) && !f.acknowledged);

function stepState(s: EvaluatedRecipient['steps'][number]): StepState {
  if (s.state === 'approved') return 'approved';
  if (!s.edited) return 'none';
  // A missing sending mailbox is a campaign setting, not a problem with this person's text.
  const own = s.missing.filter((m) => m !== 'sender');
  if (own.length > 0 || s.state === 'not_allowed' || s.state === 'rejected' || needsRecipientReview(s))
    return 'attention';
  return 'draft';
}

function rowStatus(states: StepState[]): WritingRow['status'] {
  if (states.some((s) => s === 'attention')) return 'attention';
  if (states.every((s) => s === 'none')) return 'not_started';
  if (states.every((s) => s === 'draft' || s === 'approved')) return 'completed';
  return 'incomplete';
}

/**
 * Digests of what an External AI prompt is written from, to notice later changes. A frozen batch
 * (v2) keeps its own fields, so a later field selection does not make it stale; an older batch (v1)
 * is rebuilt with the current fields, so they count.
 */
interface PromptDigests {
  v1: string;
  v2: string;
}
function promptDigest(s: CampaignSettings): PromptDigests {
  return { v1: promptDigestV1(s), v2: promptDigestV2(s) };
}
function promptDigestV2(s: CampaignSettings): string {
  const w = s.writing;
  return sha256(
    JSON.stringify([
      'external-v2',
      s.purpose,
      s.sequence.followUps,
      s.sequence.followUp1.delayDays,
      s.sequence.followUp2.delayDays,
      s.sequence.signature,
      w?.structure ?? null,
      w?.background ?? '',
      w?.instructions ?? '',
      w?.category ?? '',
      // Only when on, so batches prepared before the option existed keep their digest.
      ...(s.attribution?.enabled ? ['website-link'] : []),
    ]),
  );
}
function promptDigestV1(s: CampaignSettings): string {
  const w = s.writing;
  return sha256(
    JSON.stringify([
      'external-v1',
      s.purpose,
      s.sequence.followUps,
      s.sequence.followUp1.delayDays,
      s.sequence.followUp2.delayDays,
      s.sequence.signature,
      w?.structure ?? null,
      w?.background ?? '',
      w?.instructions ?? '',
      w?.fields ?? [],
      w?.category ?? '',
    ]),
  );
}

const includeSteps = (ctx: CampaignContext, include: 'all' | 'initial' | 'follow_ups'): SequenceStep[] =>
  include === 'initial'
    ? ['initial']
    : include === 'follow_ups'
      ? ctx.steps.filter((s) => s !== 'initial')
      : [...ctx.steps];

const hasDrafts = (r: EvaluatedRecipient, steps: SequenceStep[]) =>
  steps.every((step) => r.steps.find((s) => s.step === step)?.edited === true);

function batchView(
  b: ExternalBatchRow,
  byLead: Map<string, EvaluatedRecipient>,
  digest: PromptDigests,
): ExternalBatchView & { open: boolean; pending: string[]; leadIds: string[]; closedAt: string | null } {
  const pending = b.leadIds.filter((id) => {
    const r = byLead.get(id);
    return r !== undefined && r.eligibility.status !== 'blocked' && !hasDrafts(r, b.steps);
  });
  const present = b.leadIds.filter((id) => byLead.has(id)).length;
  const done = present - pending.length;
  const last = b.lastImport as { valid?: unknown; invalid?: unknown; missing?: unknown } | null;
  const count = (v: unknown) => (typeof v === 'number' ? v : 0);
  const lastImport = last
    ? { valid: count(last.valid), invalid: count(last.invalid), missing: count(last.missing) }
    : null;
  const status: ExternalBatchView['status'] = b.closedAt
    ? 'replaced'
    : pending.length === 0
      ? 'completed'
      : lastImport && lastImport.invalid + lastImport.missing > 0
        ? 'attention'
        : done > 0
          ? 'partial'
          : 'exported';
  return {
    id: b.id,
    number: b.number,
    label: batchLabel(b.number, b.code),
    status,
    steps: b.steps,
    size: b.leadIds.length,
    done,
    createdAt: iso(b.createdAt),
    importedAt: iso(b.importedAt),
    stale: b.settingsDigest !== (b.snapshot ? digest.v2 : digest.v1),
    lastImport,
    open: !b.closedAt && pending.length > 0,
    pending,
    leadIds: b.leadIds,
    closedAt: b.closedAt,
  };
}

export interface WritingProgress {
  total: number;
  completed: number;
  remaining: number;
  attention: number;
  notExported: number;
  batches: { id: string; number: number; label: string; pending: number }[];
  next: { leadId: string; step: SequenceStep } | null;
}

const unfinished = (s: EvaluatedRecipient['steps'][number]) => {
  const st = stepState(s);
  return st === 'none' || st === 'attention';
};

/**
 * How far a campaign with a writing method is (final revamp): eligible people whose every planned email is
 * written without problems of its own count as complete. Blocked people are left out; a missing sending
 * mailbox belongs to Senders. For External AI, the open batches the remaining people are in.
 */
export async function writingProgressFor(
  tx: Transaction,
  workspaceId: string,
  ctx: CampaignContext,
): Promise<WritingProgress> {
  const evaluated = await evaluate(tx, ctx);
  const active = evaluated.filter((r) => r.eligibility.status !== 'blocked');
  const incomplete = active.filter((r) => r.steps.some(unfinished));
  const attention = active.filter((r) => r.steps.some((s) => stepState(s) === 'attention')).length;
  let batches: WritingProgress['batches'] = [];
  let notExported = 0;
  if (ctx.settings.writing?.method === 'external_ai') {
    const byLead = new Map(evaluated.map((r) => [r.row.leadId, r]));
    const digest = promptDigest(ctx.settings);
    const open = (await listExternalBatches(tx, workspaceId, ctx.campaign.id))
      .map((b) => batchView(b, byLead, digest))
      .filter((v) => !v.closedAt);
    const left = new Set(incomplete.map((r) => r.row.leadId));
    const assigned = new Set<string>();
    batches = open.flatMap((v) => {
      const pending = v.leadIds.filter((id) => left.has(id));
      pending.forEach((id) => assigned.add(id));
      return pending.length > 0 && v.id
        ? [{ id: v.id, number: v.number, label: v.label, pending: pending.length }]
        : [];
    });
    // A draft waiting only for a changed-details review is written already; it needs no new batch.
    notExported = incomplete.filter(
      (r) => !assigned.has(r.row.leadId) && !r.steps.every((s) => !unfinished(s) || needsRecipientReview(s)),
    ).length;
  }
  const first = incomplete[0];
  const firstStep = first?.steps.find(unfinished);
  return {
    total: active.length,
    completed: active.length - incomplete.length,
    remaining: incomplete.length,
    attention,
    notExported,
    batches,
    next: first && firstStep ? { leadId: first.row.leadId, step: firstStep.step } : null,
  };
}

const people = (n: number) => `${String(n)} ${n === 1 ? 'recipient' : 'recipients'}`;

/** The progress in one sentence, for the step's "still to finish" list and the Continue warning. */
export function writingProgressText(p: WritingProgress, method: string): string {
  const inBatches = p.batches.reduce((a, b) => a + b.pending, 0);
  const batchWord = `${String(p.batches.length)} unfinished ${p.batches.length === 1 ? 'batch' : 'batches'}`;
  let text: string;
  if (method === 'external_ai' && p.batches.length > 0 && p.notExported > 0)
    text = `${people(p.remaining)} remaining: ${String(inBatches)} across ${batchWord}, ${String(p.notExported)} not exported yet.`;
  else if (method === 'external_ai' && p.batches.length > 0)
    text = `${people(p.remaining)} remaining across ${batchWord}.`;
  else if (method === 'external_ai') text = `${people(p.remaining)} remaining, not exported yet.`;
  else text = `${people(p.remaining)} still ${p.remaining === 1 ? 'needs' : 'need'} complete drafts.`;
  return p.attention > 0 ? `${text} ${String(p.attention)} ${p.attention === 1 ? 'needs' : 'need'} attention.` : text;
}

export function registerWritingRoutes(app: ApiApp, deps: { tools: SessionTools }): void {
  const { tools } = deps;
  const ws = `${API_PREFIX}/workspaces/:workspaceId`;
  const one = `${ws}/campaigns/:campaignId`;

  // -------------------------------------------------------------------------
  // Structure library
  // -------------------------------------------------------------------------

  const customView = (s: StructureRow): StructureView => ({
    id: s.id,
    kind: 'custom',
    name: s.name,
    category: s.category,
    description: s.description,
    subject: s.subject,
    body: s.body,
    signature: s.signature,
    followUps: s.followUps.slice(0, 2),
    updatedAt: iso(s.updatedAt),
    updatedBy: s.updatedByName,
  });

  const cleanStructure = (input: unknown) => {
    const s = normalizeStructure(saveStructureRequest.parse(input));
    if (!s.name) throw new AppError('name_required', 'Give the structure a name.', 422);
    return s;
  };

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/structures`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(structureList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => ({
        presets: PRESET_STRUCTURES.map((p) => ({ ...p, kind: 'preset' as const, updatedAt: null, updatedBy: null })),
        custom: (await listStructures(tx, access.workspaceId)).map(customView),
        canManage: can(access.role, 'campaigns.edit'),
        limit: STRUCTURE_LIMITS.perWorkspace,
      })),
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/structures`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: {
        params: workspaceParams,
        body: jsonInput(saveStructureRequest),
        response: { 201: json(structureView), ...errors },
      },
    },
    async (request, reply) => {
      const s = cleanStructure(request.body);
      const view = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'campaigns.edit',
        async (tx, access) => {
          if ((await countStructures(tx, access.workspaceId)) >= STRUCTURE_LIMITS.perWorkspace)
            throw new AppError(
              'structure_limit',
              `A workspace keeps up to ${String(STRUCTURE_LIMITS.perWorkspace)} saved structures. Delete one first.`,
              409,
            );
          const id = await insertStructure(tx, access.workspaceId, s, access.userId);
          const saved = await getStructure(tx, access.workspaceId, id);
          if (!saved) throw new Error('structure missing');
          return customView(saved);
        },
      );
      return reply.status(201).send(view);
    },
  );

  app.put<{ Params: { workspaceId: string; structureId: string } }>(
    `${ws}/structures/:structureId`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: {
        params: params('workspaceId', 'structureId'),
        body: jsonInput(saveStructureRequest),
        response: { 200: json(structureView), ...errors },
      },
    },
    async (request) => {
      const s = cleanStructure(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        // Changing a saved structure never changes a campaign: each campaign keeps its own copy.
        if (!(await updateStructure(tx, access.workspaceId, request.params.structureId, s, access.userId)))
          throw new AppError('structure_not_found', 'This structure does not exist in this workspace.', 404);
        const saved = await getStructure(tx, access.workspaceId, request.params.structureId);
        if (!saved) throw new Error('structure missing');
        return customView(saved);
      });
    },
  );

  app.delete<{ Params: { workspaceId: string; structureId: string } }>(
    `${ws}/structures/:structureId`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'structureId'), response: { 204: { type: 'null' }, ...errors } },
    },
    async (request, reply) => {
      await tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        if (!(await removeStructure(tx, access.workspaceId, request.params.structureId, access.userId)))
          throw new AppError('structure_not_found', 'This structure does not exist in this workspace.', 404);
      });
      return reply.status(204).send();
    },
  );

  // -------------------------------------------------------------------------
  // Writing workspace: people and the state of their drafts
  // -------------------------------------------------------------------------

  const pageQuery = z.object({
    page: z.coerce.number().int().min(1).max(10_000).optional(),
    q: z.string().max(200).optional(),
    filter: z.enum(['all', 'not_started', 'incomplete', 'completed', 'attention']).optional(),
  });

  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/writing`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'campaignId'), response: { 200: json(writingPage), ...errors } },
    },
    async (request) => {
      const parsed = pageQuery.safeParse(request.query);
      if (!parsed.success) throw new AppError('invalid_request', 'The filter was not understood.', 422);
      const q = parsed.data;
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await campaignFor(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        const evaluated = await evaluate(tx, ctx);
        const tasks = await latestCampaignDraftTasks(tx, access.workspaceId, campaign.id);
        const rows: WritingRow[] = evaluated.map((r) => {
          const steps = r.steps.map((s) => {
            const task = tasks.get(`${r.row.leadId}|${s.step}`);
            return {
              step: s.step,
              state: stepState(s),
              origin: s.edit && !s.edit.reverted ? s.edit.origin : null,
              aiFailed: !s.edited && task === 'failed',
              aiRunning: task === 'queued' || task === 'running' || task === 'submitted',
            };
          });
          return {
            leadId: r.row.leadId,
            email: r.row.email,
            name: nameOf(r.row),
            company: r.row.company,
            title: r.row.title,
            status: rowStatus(steps.map((s) => s.state)),
            eligibility: r.eligibility.status,
            steps,
          };
        });
        const counts = {
          total: rows.length,
          notStarted: rows.filter((r) => r.status === 'not_started').length,
          incomplete: rows.filter((r) => r.status === 'incomplete').length,
          completed: rows.filter((r) => r.status === 'completed').length,
          attention: rows.filter((r) => r.status === 'attention').length,
        };
        const needle = q.q?.trim().toLowerCase();
        const shown = rows.filter(
          (r) =>
            (!q.filter || q.filter === 'all' || r.status === q.filter) &&
            (!needle || [r.name, r.email, r.company].some((v) => v?.toLowerCase().includes(needle))),
        );
        const page = Math.min(q.page ?? 1, Math.max(1, Math.ceil(shown.length / PAGE_SIZE)));
        return {
          counts,
          steps: ctx.steps,
          rows: shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
          total: shown.length,
          page,
          pageSize: PAGE_SIZE,
          pageCount: Math.max(1, Math.ceil(shown.length / PAGE_SIZE)),
        };
      });
    },
  );

  // Fill drafts from the campaign's structure and each person's lead fields. No AI, no credits.
  app.post<{ Params: CampaignParams }>(
    `${one}/writing/apply`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 64 * 1024,
      config: { rateLimit: { max: 20, timeWindow: 60_000 } },
      schema: {
        params: params('workspaceId', 'campaignId'),
        body: jsonInput(applyStructureRequest),
        response: { 200: json(applyStructureResult), ...errors },
      },
    },
    async (request) => {
      const input = applyStructureRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await campaignFor(tx, access, request.params.campaignId, true);
        editable(campaign, input.expectedRevision);
        const ctx = await loadContext(tx, campaign);
        const structure = writingOf(ctx).structure;
        if (!structure)
          throw new AppError('no_structure', 'Choose or write a structure first, then save the campaign.', 409);
        if (input.scope === 'selected' && (!input.leadIds || input.leadIds.length === 0))
          throw new AppError('no_people', 'Select at least one person.', 422);
        const steps = ctx.steps.filter((s) => input.steps.includes(s));
        const noStructure = steps.filter((s) => !structureStep(structure, s));
        const evaluated = await evaluate(tx, ctx, input.scope === 'selected' ? { leadIds: input.leadIds } : {});
        const edits: NewEdit[] = [];
        const people = new Set<string>();
        let keptExisting = 0;
        let keptApproved = 0;
        let missingFields = 0;
        const replace = input.replace === true && input.scope !== 'missing';
        for (const r of evaluated) {
          if (r.eligibility.status === 'blocked') continue;
          const facts = factsOf(r.row);
          for (const step of steps) {
            const t = structureStep(structure, step);
            const s = r.steps.find((x) => x.step === step);
            if (!t || !s) continue;
            if (s.state === 'approved') {
              keptApproved += 1;
              continue;
            }
            if (s.edited && !replace) {
              keptExisting += 1;
              continue;
            }
            const subject = fill(t.subject, facts, null);
            const body = fill(t.body, facts, null);
            if ([...subject.missing, ...body.missing].some((m) => m !== 'sender')) missingFields += 1;
            const next = { subject: subject.text.trim(), body: body.text.trim() };
            // The same text again is not a new version.
            if (s.edit && !s.edit.reverted && s.edit.subject === next.subject && s.edit.body === next.body) continue;
            edits.push({ leadId: r.row.leadId, step, ...next });
            people.add(r.row.leadId);
          }
        }
        if (edits.length > 0) {
          const seq = await bumpChangeSeq(tx, campaign, access.userId);
          await insertEdits(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            seq,
            userId: access.userId,
            origin: 'template',
            edits,
          });
          await activity(tx, request, access, campaign, activityReason.draftsFilled(edits.length, people.size));
        }
        return { written: edits.length, people: people.size, keptExisting, keptApproved, noStructure, missingFields };
      });
    },
  );

  // -------------------------------------------------------------------------
  // External AI batches
  // -------------------------------------------------------------------------

  const includeQuery = z.object({
    batchSize: z.coerce.number().int().min(1).max(50).optional(),
    include: z.enum(['all', 'initial', 'follow_ups']).optional(),
  });

  /** Everything about a campaign's batches, from one evaluation. */
  const externalState = async (
    tx: Transaction,
    access: WorkspaceAccess,
    campaign: CampaignRow,
    include: 'all' | 'initial' | 'follow_ups',
  ) => {
    const ctx = await loadContext(tx, campaign);
    const writing = writingOf(ctx);
    const steps = includeSteps(ctx, include);
    const evaluated = await evaluate(tx, ctx);
    const byLead = new Map(evaluated.map((r) => [r.row.leadId, r]));
    const digest = promptDigest(ctx.settings);
    const batches = (await listExternalBatches(tx, access.workspaceId, campaign.id)).map((b) => ({
      row: b,
      view: batchView(b, byLead, digest),
    }));
    const assigned = new Set(batches.filter((b) => b.view.open).flatMap((b) => b.view.pending));
    const candidates = evaluated.filter(
      (r) =>
        r.eligibility.status !== 'blocked' &&
        steps.length > 0 &&
        !hasDrafts(r, steps) &&
        !assigned.has(r.row.leadId) &&
        // Follow-ups only: written after the person's initial email.
        (include !== 'follow_ups' || hasDrafts(r, ['initial'])),
    );
    const active = evaluated.filter((r) => r.eligibility.status !== 'blocked');
    return { ctx, writing, steps, evaluated, byLead, digest, batches, candidates, active };
  };

  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/external`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'campaignId'), response: { 200: json(externalOverview), ...errors } },
    },
    async (request) => {
      const parsed = includeQuery.safeParse(request.query);
      if (!parsed.success) throw new AppError('invalid_request', 'The batch size must be between 1 and 50.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await campaignFor(tx, access, request.params.campaignId);
        const st = await externalState(tx, access, campaign, parsed.data.include ?? 'all');
        const size = parsed.data.batchSize ?? st.writing.batchSize;
        const completed = st.active.filter((r) => hasDrafts(r, st.ctx.steps)).length;
        const next = (st.batches.at(-1)?.row.number ?? 0) + 1;
        return {
          steps: st.steps,
          total: st.active.length,
          completed,
          remaining: st.active.length - completed,
          unassigned: st.candidates.length,
          batchSize: size,
          batches: st.batches.map(({ view }) => {
            const { open: _open, pending: _pending, leadIds: _leadIds, closedAt: _closedAt, ...rest } = view;
            return rest;
          }),
          planned: planBatches(st.candidates.length, size).map((n, i) => ({
            id: null,
            number: next + i,
            label: `Batch ${String(next + i)}`,
            status: 'ready' as const,
            steps: st.steps,
            size: n,
            done: 0,
            createdAt: null,
            importedAt: null,
            stale: false,
            lastImport: null,
          })),
          structureChosen: st.writing.structure !== null,
        };
      });
    },
  );

  // The field picker: which fields the eligible audience has, after privacy checks, counted on the server.
  const shareQuery = z.object({
    writer: z.enum(['external', 'builtin']).optional(),
    batchSize: z.coerce.number().int().min(1).max(50).optional(),
    include: z.enum(['all', 'initial', 'follow_ups']).optional(),
    /** A selection being edited (not saved yet): comma-separated keys and a JSON array of labels. */
    fields: z.string().max(400).optional(),
    extra: z.string().max(8_000).optional(),
  });

  /** The selection a request asks about, cleaned on the server like a saved one. */
  const requestedSelection = (q: { fields?: string; extra?: string }, saved: ShareSelection): ShareSelection => {
    if (q.fields === undefined && q.extra === undefined) return saved;
    let extra: unknown;
    try {
      extra = q.extra ? (JSON.parse(q.extra) as unknown) : [];
    } catch {
      throw new AppError('invalid_request', 'The field selection could not be read.', 422);
    }
    return cleanSelection({
      fields: q.fields !== undefined ? q.fields.split(',').filter(Boolean) : saved.fields,
      extraFields: q.extra !== undefined ? extra : saved.extraFields,
    });
  };

  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/share-fields`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: { params: params('workspaceId', 'campaignId'), response: { 200: json(shareFieldsView), ...errors } },
    },
    async (request) => {
      const parsed = shareQuery.safeParse(request.query);
      if (!parsed.success) throw new AppError('invalid_request', 'The field request could not be read.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await campaignFor(tx, access, request.params.campaignId);
        const writer = parsed.data.writer ?? 'external';
        let ctx: CampaignContext;
        let active: EvaluatedRecipient[];
        let candidates: EvaluatedRecipient[];
        let steps: SequenceStep[];
        let selection: ShareSelection;
        let batchSize: number;
        if (writer === 'external') {
          const st = await externalState(tx, access, campaign, parsed.data.include ?? 'all');
          ctx = st.ctx;
          active = st.active;
          candidates = st.candidates;
          steps = st.steps;
          selection = requestedSelection(
            parsed.data,
            cleanSelection({ fields: st.writing.fields, extraFields: st.writing.extraFields ?? [] }),
          );
          batchSize = parsed.data.batchSize ?? st.writing.batchSize;
        } else {
          ctx = await loadContext(tx, campaign);
          active = (await evaluate(tx, ctx)).filter((r) => r.eligibility.status !== 'blocked');
          candidates = active;
          steps = ['initial'];
          const ai = ctx.settings.ai;
          selection = requestedSelection(
            parsed.data,
            cleanSelection({ fields: ai?.allowedFields ?? [], extraFields: ai?.extraFields ?? [] }),
          );
          // The built-in writer drafts one person and one step per request.
          batchSize = 1;
        }
        const coverage = fieldCoverage(active.map((r) => factsOf(r.row)));
        const w = ctx.settings.writing;
        const fixed =
          writer === 'external' && w
            ? buildExternalPrompt({
                batchLabel: 'B1-XXXX',
                purpose: ctx.settings.purpose,
                category: w.category,
                background: w.background,
                instructions: w.instructions,
                structure: w.structure,
                steps,
                delays: {
                  follow_up_1: ctx.settings.sequence.followUp1.delayDays,
                  follow_up_2: ctx.settings.sequence.followUp2.delayDays,
                },
                signature: ctx.settings.sequence.signature,
                recipients: [],
                websiteLink: ctx.settings.attribution?.enabled === true,
              }).length
            : 3_000;
        const per = perRecipientChars(coverage, selection, active.length);
        const recipients = Math.max(0, Math.min(batchSize, candidates.length || active.length));
        const first = candidates[0] ?? active[0];
        const structureTexts = w?.structure
          ? [w.structure.subject, w.structure.body, ...w.structure.followUps.flatMap((f) => [f.subject, f.body])]
          : [];
        const view: ShareFieldsView = {
          writer,
          total: active.length,
          candidates: candidates.length,
          fields: coverage,
          selected: { fields: [...selection.fields], extraFields: [...selection.extraFields] },
          fixedChars: fixed,
          steps: { initial: steps.includes('initial'), followUps: steps.filter((s) => s !== 'initial').length },
          batchSize,
          estimate: estimateFor(
            fixed + per * recipients,
            recipients,
            selection.fields.length + selection.extraFields.length,
            steps,
            per,
          ),
          sample: first ? shareObject('SAMPLE-01', shareValues(factsOf(first.row), selection)) : null,
          sampleValues: first
            ? shareValues(factsOf(first.row), {
                fields: AI_FACT_FIELDS,
                extraFields: coverage.filter((f) => f.extra && f.privacy === 'ok').map((f) => f.key),
              }).map((v) => ({ key: v.key, label: v.label, value: v.value, extra: v.extra }))
            : [],
          missingPlaceholders: missingPlaceholders(structureTexts, selection),
        };
        return view;
      });
    },
  );

  /** What a person's prompt entry shares now, under a selection: the same checks as everywhere. */
  const shareNow = (r: EvaluatedRecipient, selection: ShareSelection, followOnly: boolean, earlier: boolean) => {
    const facts = factsOf(r.row);
    const values = shareValues(facts, selection);
    const initial = r.steps.find((s) => s.step === 'initial');
    const edit = initial?.edit && !initial.edit.reverted ? initial.edit : null;
    if (!followOnly || !earlier || !edit || !initial) return { values, initial: null, removed: false };
    // The first email is free text about this person: every detail not selected is removed before sharing.
    const subject = scrubEarlierText(initial.subject, facts, values);
    const body = scrubEarlierText(fill(edit.body, facts, null).text.trim(), facts, values);
    return {
      values,
      initial: { subject: subject.value, body: body.value },
      removed: subject.removed || body.removed,
    };
  };

  /** Names of the recipient details that differ from a batch's digests; empty when it kept none. */
  const changedSince = (r: EvaluatedRecipient, basis: Record<string, string> | undefined): string[] => {
    if (!basis) return [];
    const facts = factsOf(r.row);
    return changedDetails(basis, recipientDigests(r.row.leadId, facts), recipientDetails(facts));
  };

  const estimateFor = (
    chars: number,
    recipients: number,
    fields: number,
    steps: SequenceStep[],
    perRecipient: number,
  ): PromptEstimate => {
    const shape = { initial: steps.includes('initial'), followUps: steps.filter((s) => s !== 'initial').length };
    const inputTokens = estimateTokens(chars);
    const outputTokens = estimateOutputTokens(recipients, shape);
    const large = inputTokens > LARGE_PROMPT.inputTokens || outputTokens > LARGE_PROMPT.outputTokens;
    return {
      recipients,
      fields,
      chars,
      inputTokens,
      outputTokens,
      large,
      recommendedBatchSize: large
        ? recommendedBatchSize({
            fixedChars: Math.max(0, chars - perRecipient * recipients),
            perRecipientChars: perRecipient,
            steps: shape,
            max: Math.max(1, recipients - 1),
          })
        : recipients,
    };
  };

  const batchDetail = async (
    tx: Transaction,
    access: WorkspaceAccess,
    campaign: CampaignRow,
    batch: ExternalBatchRow,
  ): Promise<ExternalBatchDetail> => {
    const ctx = await loadContext(tx, campaign);
    const writing = writingOf(ctx);
    // Only the batch's people (at most 50), not the whole audience: the audience-wide duplicate check it skips
    // only ever holds someone, never blocks, so who is left out of the prompt is decided exactly as before.
    const evaluated = await evaluate(tx, ctx, { leadIds: batch.leadIds, only: true });
    const byLead = new Map(evaluated.map((r) => [r.row.leadId, r]));
    const view = batchView(batch, byLead, promptDigest(ctx.settings));
    const { open: _open, pending: _pending, leadIds: _leadIds, closedAt: _closedAt, ...rest } = view;
    const label = batchLabel(batch.number, batch.code);
    const followOnly = !batch.steps.includes('initial');
    const snapshot = readBatchSnapshot(batch.snapshot);
    // A frozen batch shares exactly what it shared when prepared. An older batch is rebuilt from current
    // details, with only the fields batches could carry then: nothing new appears in an old prompt.
    const selection: ShareSelection = snapshot
      ? { fields: snapshot.fields, extraFields: snapshot.extraFields }
      : { fields: writing.fields.filter((f) => LEGACY_EXPORT_FIELDS.includes(f)), extraFields: [] };
    const frozen = new Map(snapshot?.people.map((p) => [p.leadId, p]) ?? []);
    let changed = 0;
    const withheldLabels = new Set<string>();
    const recipients = batch.leadIds.flatMap((leadId, i) => {
      const r = byLead.get(leadId);
      // People removed from the audience, blocked or deleted since the export are left out of the prompt.
      if (!r || r.eligibility.status === 'blocked') return [];
      const now = shareNow(r, selection, followOnly, snapshot?.earlier === true);
      const kept = frozen.get(leadId);
      if (
        kept &&
        (sharedFingerprint(kept.values, kept.initial) !== sharedFingerprint(now.values, now.initial) ||
          changedSince(r, kept.basis).length > 0)
      )
        changed += 1;
      // Frozen values are checked again under today's rules: a name blocked since then is never shared.
      const values = kept
        ? kept.values.filter((v) => {
            const ok = !v.extra || classifyFieldLabel(v.label).privacy === 'ok';
            if (!ok) withheldLabels.add(v.label);
            return ok;
          })
        : now.values;
      return [
        {
          ref: recipientRef(batch.code, i),
          r,
          values,
          initial: kept ? kept.initial : now.initial,
          removed: now.removed,
        },
      ];
    });
    const prompt = buildExternalPrompt({
      batchLabel: label,
      purpose: ctx.settings.purpose,
      category: writing.category,
      background: writing.background,
      instructions: writing.instructions,
      structure: writing.structure,
      // Steps the campaign no longer plans are not asked for.
      steps: batch.steps.filter((s) => ctx.steps.includes(s)),
      delays: {
        follow_up_1: ctx.settings.sequence.followUp1.delayDays,
        follow_up_2: ctx.settings.sequence.followUp2.delayDays,
      },
      signature: ctx.settings.sequence.signature,
      recipients: recipients.map(({ ref, values, initial }) => ({ ref, values, initial })),
      websiteLink: ctx.settings.attribution?.enabled === true,
    });
    const all = recipients.flatMap((x) => x.values);
    const perRecipient = recipients.length > 0 ? Math.round(prompt.length / recipients.length) : 0;
    const first = recipients[0];
    // Extra Information labels the privacy rules now block are never shared: name them, never their values.
    for (const label of selection.extraFields)
      if (classifyFieldLabel(label).privacy !== 'ok') withheldLabels.add(label);
    const withheld = [...withheldLabels];
    const sharedFields = [
      ...selection.fields.map((key) => ({ key, label: exportFieldLabel(key), extra: false })),
      ...selection.extraFields
        .filter((label) => !withheld.includes(label))
        .map((key) => ({ key, label: key, extra: true })),
    ];
    return {
      batch: rest,
      prompt,
      // What Copy and Download hand over, byte for byte: the client checks this before exporting.
      export: {
        bytes: Buffer.byteLength(prompt, 'utf8'),
        sha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
      },
      fields: sharedFields,
      snapshot: {
        frozen: snapshot !== null,
        preparedAt: snapshot?.preparedAt ? iso(snapshot.preparedAt) : null,
        changed,
        redacted: all.filter((v) => v.redacted).length + recipients.filter((x) => x.initial && x.removed).length,
        shortened: all.filter((v) => v.shortened).length,
        omittedPeople: batch.leadIds.length - recipients.length,
        withheldFields: withheld,
        missingValues: Math.max(0, sharedFields.length * recipients.length - all.length),
      },
      estimate: estimateFor(prompt.length, recipients.length, sharedFields.length, batch.steps, perRecipient),
      sample: first
        ? {
            ...shareObject(first.ref, first.values),
            ...(first.initial ? { initial_email: first.initial } : {}),
          }
        : null,
      recipients: recipients.map(({ ref, r }) => ({
        ref,
        leadId: r.row.leadId,
        name: nameOf(r.row),
        company: r.row.company,
        done: hasDrafts(r, batch.steps),
      })),
    };
  };

  /** The frozen record of what a new batch shares, built with the same checks as its prompt. */
  const snapshotFor = (
    people: EvaluatedRecipient[],
    selection: ShareSelection,
    steps: SequenceStep[],
    earlier: boolean,
  ): BatchSnapshot => {
    const followOnly = !steps.includes('initial');
    return {
      v: 1,
      ...(followOnly && earlier ? { earlier: true } : {}),
      preparedAt: new Date().toISOString(),
      fields: [...selection.fields],
      extraFields: [...selection.extraFields],
      people: people.map((r) => {
        const now = shareNow(r, selection, followOnly, earlier);
        return {
          leadId: r.row.leadId,
          values: now.values,
          initial: now.initial,
          // Every meaningful detail, shared or not, as digests only: kept here, never in the prompt.
          basis: recipientDigests(r.row.leadId, factsOf(r.row)),
        };
      }),
    };
  };

  app.post<{ Params: CampaignParams }>(
    `${one}/external/batches`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: params('workspaceId', 'campaignId'),
        body: jsonInput(createBatchRequest),
        response: { 201: json(externalBatchDetail), ...errors },
      },
    },
    async (request, reply) => {
      const input = createBatchRequest.parse(request.body);
      const detail = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'campaigns.edit',
        async (tx, access) => {
          const campaign = await campaignFor(tx, access, request.params.campaignId, true);
          editable(campaign, input.expectedRevision);
          let leadIds: string[];
          let steps: SequenceStep[];
          let earlier = input.includeEarlierEmail === true;
          if (input.retryOf) {
            const old = await getExternalBatch(tx, access.workspaceId, campaign.id, input.retryOf);
            if (!old) throw new AppError('batch_not_found', 'This batch does not exist in this campaign.', 404);
            if (old.closedAt) throw new AppError('batch_replaced', 'This batch was already replaced by a retry.', 409);
            const st = await externalState(tx, access, campaign, 'all');
            const view = batchView(old, st.byLead, st.digest);
            leadIds = view.pending;
            // A retry shares what the batch it replaces shared, unless chosen again.
            earlier = input.includeEarlierEmail ?? readBatchSnapshot(old.snapshot)?.earlier === true;
            steps = old.steps.filter((s) => st.ctx.steps.includes(s));
            if (leadIds.length === 0 || steps.length === 0)
              throw new AppError('nothing_to_retry', 'Everyone in this batch has their drafts.', 409);
            await closeExternalBatch(tx, access.workspaceId, old.id);
          } else {
            const st = await externalState(tx, access, campaign, input.include);
            if (st.steps.length === 0)
              throw new AppError('no_follow_ups', 'This campaign has no follow-ups to write.', 409);
            leadIds = st.candidates.slice(0, input.batchSize).map((r) => r.row.leadId);
            steps = st.steps;
            if (leadIds.length === 0)
              throw new AppError(
                'nothing_to_export',
                input.include === 'follow_ups'
                  ? 'Nobody is waiting for follow-ups: everyone either has them or needs an initial email first.'
                  : 'Everyone either has their drafts or is already in an open batch.',
                409,
              );
          }
          const ctx = await loadContext(tx, campaign);
          // Freeze what this batch shares, with the campaign's current selection and the same checks as the prompt.
          const people = await evaluate(tx, ctx, { leadIds, only: true });
          const byId = new Map(people.map((r) => [r.row.leadId, r]));
          const ordered = leadIds.flatMap((leadId) => {
            const r = byId.get(leadId);
            return r ? [r] : [];
          });
          const w = writingOf(ctx);
          const frozen = snapshotFor(
            ordered,
            cleanSelection({ fields: w.fields, extraFields: w.extraFields ?? [] }),
            steps,
            earlier,
          );
          if (Buffer.byteLength(JSON.stringify(frozen)) > 4_000_000)
            throw new AppError(
              'batch_too_large',
              'This batch would share too much information to store. Choose a smaller batch or fewer fields.',
              422,
            );
          const snapshot = frozen as unknown as Record<string, unknown>;
          let id: string | null = null;
          for (let attempt = 0; attempt < 5 && !id; attempt += 1)
            id = await insertExternalBatch(tx, {
              workspaceId: access.workspaceId,
              campaignId: campaign.id,
              code: batchCode(randomBytes(4)),
              steps,
              leadIds,
              settingsDigest: promptDigest(ctx.settings).v2,
              snapshot,
              userId: access.userId,
            });
          if (!id) throw new Error('batch was not written');
          const batch = await getExternalBatch(tx, access.workspaceId, campaign.id, id);
          if (!batch) throw new Error('batch missing');
          return batchDetail(tx, access, campaign, batch);
        },
      );
      return reply.status(201).send(detail);
    },
  );

  app.get<{ Params: BatchParams }>(
    `${one}/external/batches/:batchId`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: params('workspaceId', 'campaignId', 'batchId'),
        response: { 200: json(externalBatchDetail), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await campaignFor(tx, access, request.params.campaignId);
        const batch = await getExternalBatch(tx, access.workspaceId, campaign.id, request.params.batchId);
        if (!batch) throw new AppError('batch_not_found', 'This batch does not exist in this campaign.', 404);
        return batchDetail(tx, access, campaign, batch);
      }),
  );

  /**
   * Check an answer against its batch and, when asked, write the valid drafts.
   * Matching uses the batch's stored people and each draft's reference only.
   * Existing drafts are kept unless a replace was asked for; approved ones are
   * never replaced here. The same answer twice writes nothing new.
   */
  const readAnswer = async (
    tx: Transaction,
    request: FastifyRequest,
    access: WorkspaceAccess,
    params: BatchParams,
    input: z.infer<typeof importRequest>,
    write: boolean,
  ): Promise<ImportReport> => {
    const campaign = await campaignFor(tx, access, params.campaignId, write);
    if (write) editable(campaign);
    const batch = await getExternalBatch(tx, access.workspaceId, campaign.id, params.batchId);
    if (!batch) throw new AppError('batch_not_found', 'This batch does not exist in this campaign.', 404);
    const label = batchLabel(batch.number, batch.code);
    const empty: ImportReport = {
      ok: false,
      error: null,
      expected: batch.leadIds.length,
      valid: 0,
      invalid: 0,
      missing: 0,
      unchanged: 0,
      conflicts: 0,
      skipped: 0,
      needsCheck: 0,
      stale: false,
      entries: [],
      written: 0,
      imported: false,
    };
    if (batch.closedAt)
      return { ...empty, error: 'This batch was replaced by a retry. Import the answer of the newer batch instead.' };
    const ctx = await loadContext(tx, campaign);
    writingOf(ctx);
    const refs = batch.leadIds.map((_, i) => recipientRef(batch.code, i));
    const parsed = parseExternalResponse(input.raw, {
      label,
      refs,
      steps: batch.steps,
      websiteLink: ctx.settings.attribution?.enabled === true,
    });
    const digests = promptDigest(ctx.settings);
    const stale = batch.settingsDigest !== (batch.snapshot ? digests.v2 : digests.v1);
    if (!parsed.ok) return { ...empty, stale, error: parsed.error };
    const evaluated = await evaluate(tx, ctx, { leadIds: batch.leadIds, only: true });
    const byLead = new Map(evaluated.map((r) => [r.row.leadId, r]));
    const entries: ImportEntryView[] = [];
    const edits: NewEdit[] = [];
    const people = new Set<string>();
    const leadOf = (ref: string) => batch.leadIds[refs.indexOf(ref)] ?? null;
    const snapshot = readBatchSnapshot(batch.snapshot);
    const frozen = new Map(snapshot?.people.map((p) => [p.leadId, p]) ?? []);
    const writing = writingOf(ctx);
    const campaignText = [
      writing.background,
      writing.instructions,
      JSON.stringify(writing.structure ?? {}),
      JSON.stringify(ctx.settings.sequence),
    ].join('\n');
    /** Why a person should look at this answer before it becomes their draft. */
    const concerns = (r: EvaluatedRecipient, drafts: { subject: string; body: string }[]): string[] => {
      const out: string[] = [];
      const kept = frozen.get(r.row.leadId);
      const changed = changedSince(r, kept?.basis);
      let sharedChanged = false;
      if (snapshot && kept) {
        const now = shareNow(
          r,
          { fields: snapshot.fields, extraFields: snapshot.extraFields },
          !batch.steps.includes('initial'),
          snapshot.earlier === true,
        );
        sharedChanged = sharedFingerprint(kept.values, kept.initial) !== sharedFingerprint(now.values, now.initial);
      }
      if (changed.length > 0 || sharedChanged)
        out.push(
          `Their details changed after this batch was prepared${changed.length > 0 ? ` (${changed.join(', ')})` : ''}, so the answer may be out of date.`,
        );
      if (!kept?.basis)
        out.push(
          'This batch was prepared before ColdOutbox recorded recipient details, so a change since then cannot be ruled out.',
        );
      const facts = factsOf(r.row);
      const names = [r.row.firstName, r.row.lastName, r.row.fullName, nameOf(r.row)];
      const approvedLinks = linksIn(
        `${campaignText}\n${Object.values(facts)
          .filter((v) => typeof v === 'string')
          .join('\n')}`,
      );
      for (const d of drafts) out.push(...importedDraftConcerns(d, { names, approvedLinks }));
      return [...new Set(out)];
    };
    for (const d of parsed.drafts) {
      const leadId = leadOf(d.ref);
      const r = leadId ? byLead.get(leadId) : undefined;
      const shown = Object.entries(d.steps).map(([step, t]) => ({
        step: step as SequenceStep,
        subject: t.subject,
        body: t.body,
      }));
      const base = { ref: d.ref, leadId, name: r ? nameOf(r.row) : null, steps: shown };
      if (!r) {
        entries.push({ ...base, status: 'removed', problems: ['No longer in this campaign’s audience.'] });
        continue;
      }
      if (r.eligibility.status === 'blocked') {
        entries.push({ ...base, status: 'blocked', problems: ['This person is blocked and will not be contacted.'] });
        continue;
      }
      if (d.problems.length > 0) {
        entries.push({
          ...base,
          status: 'invalid',
          problems: d.problems.map(
            (p) =>
              `${p.step ? `${STEP_LABELS[p.step]}: ` : ''}${IMPORT_PROBLEMS[p.code]}${p.detail ? ` (${p.detail})` : ''}`,
          ),
        });
        continue;
      }
      const flagged = concerns(r, shown);
      if (flagged.length > 0 && input.includeFlagged !== true) {
        entries.push({ ...base, status: 'needs_check', problems: flagged });
        continue;
      }
      const notes: string[] = [...flagged];
      let wrote = 0;
      let approved = 0;
      let conflict = 0;
      for (const step of batch.steps) {
        const t = d.steps[step];
        const s = r.steps.find((x) => x.step === step);
        if (!t) continue;
        if (!s) {
          notes.push(`${STEP_LABELS[step]} is no longer part of the campaign; skipped.`);
          continue;
        }
        const current = s.edit && !s.edit.reverted ? s.edit : null;
        // The same text again is not a new version, so a repeated import writes nothing.
        if (current && current.subject === t.subject && current.body === t.body) continue;
        if (s.state === 'approved') {
          approved += 1;
          notes.push(`${STEP_LABELS[step]} is approved and was kept. Edit it on its own to change it.`);
          continue;
        }
        if (current && input.replace !== true) {
          conflict += 1;
          notes.push(`${STEP_LABELS[step]} already has a draft (${current.origin.replace('_', ' ')}); kept.`);
          continue;
        }
        // What the answer was written from: this batch's digests, or unverifiable for an older batch.
        const recipientBasis: RecipientBasis = { v: 1, fields: frozen.get(r.row.leadId)?.basis ?? null };
        edits.push({ leadId: r.row.leadId, step, subject: t.subject, body: t.body, recipientBasis });
        people.add(r.row.leadId);
        wrote += 1;
      }
      const status: ImportEntryView['status'] =
        wrote > 0 ? 'valid' : conflict > 0 ? 'conflict' : approved > 0 ? 'approved' : 'unchanged';
      entries.push({ ...base, status, problems: notes });
    }
    for (const ref of parsed.missingRefs) {
      const leadId = leadOf(ref);
      const r = leadId ? byLead.get(leadId) : undefined;
      if (!r || r.eligibility.status === 'blocked') continue;
      entries.push({
        ref,
        leadId,
        name: nameOf(r.row),
        status: hasDrafts(r, batch.steps) ? 'unchanged' : 'missing',
        problems: hasDrafts(r, batch.steps) ? ['Not in this answer; the existing drafts are kept.'] : [],
        steps: [],
      });
    }
    for (const x of parsed.rejected)
      entries.push({
        ref: x.ref,
        leadId: null,
        name: null,
        status: 'invalid',
        problems: [IMPORT_PROBLEMS[x.code]],
        steps: [],
      });
    const count = (s: ImportEntryView['status']) => entries.filter((e) => e.status === s).length;
    const report: ImportReport = {
      ok: true,
      error: null,
      expected: batch.leadIds.length,
      valid: count('valid'),
      invalid: count('invalid'),
      missing: count('missing'),
      unchanged: count('unchanged'),
      conflicts: count('conflict'),
      skipped: count('approved') + count('removed') + count('blocked'),
      needsCheck: count('needs_check'),
      stale,
      entries,
      written: 0,
      imported: false,
    };
    if (!write || edits.length === 0) return report;
    const seq = await bumpChangeSeq(tx, campaign, access.userId);
    const written = await insertEdits(tx, {
      workspaceId: access.workspaceId,
      campaignId: campaign.id,
      seq,
      userId: access.userId,
      origin: 'external_ai',
      edits,
    });
    await recordBatchImport(tx, access.workspaceId, batch.id, {
      valid: report.valid,
      invalid: report.invalid,
      missing: report.missing,
      written,
    });
    await activity(tx, request, access, campaign, activityReason.draftsImported(written, people.size, label));
    return { ...report, written, imported: true };
  };

  for (const [path, write] of [
    ['validate', false],
    ['import', true],
  ] as const) {
    app.post<{ Params: BatchParams }>(
      `${one}/external/batches/:batchId/${path}`,
      {
        preHandler: tools.requireSession,
        bodyLimit: 2_200_000,
        config: { rateLimit: { max: 30, timeWindow: 60_000 } },
        schema: {
          params: params('workspaceId', 'campaignId', 'batchId'),
          body: jsonInput(importRequest),
          response: { 200: json(importReport), ...errors },
        },
      },
      async (request) => {
        const input = importRequest.parse(request.body);
        return tools.inWorkspace(
          request,
          request.params.workspaceId,
          write ? 'campaigns.edit' : 'campaigns.view',
          (tx, access) => readAnswer(tx, request, access, request.params, input, write),
        );
      },
    );
  }

  // -------------------------------------------------------------------------
  // Built-in AI: progress of requested drafts
  // -------------------------------------------------------------------------

  app.post<{ Params: CampaignParams }>(
    `${one}/ai-progress`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: params('workspaceId', 'campaignId'),
        body: jsonInput(aiProgressRequest),
        response: { 200: json(aiProgress), ...errors },
      },
    },
    async (request) => {
      const input = aiProgressRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await campaignFor(tx, access, request.params.campaignId);
        const c = await draftTaskCounts(tx, access.workspaceId, campaign.id, input.taskIds);
        const get = (k: string) => c[k] ?? 0;
        const pending = get('queued') + get('running') + get('submitted');
        const failed = get('failed') + get('unknown');
        return { total: pending + failed + get('succeeded'), completed: get('succeeded'), pending, failed };
      });
    },
  );
}
