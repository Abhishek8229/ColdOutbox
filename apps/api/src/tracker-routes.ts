import { PassThrough } from 'node:stream';
import { z } from 'zod';
import {
  API_PREFIX,
  type STAGE_KINDS,
  bulkPreviewRequest,
  bulkRequest,
  bulkResult,
  createLeadRequest,
  createdId,
  deleteStageRequest,
  errorBody,
  exportRequest,
  leadDetail,
  leadSettings,
  listRequest,
  reorderStagesRequest,
  stageRequest,
  updateLeadRequest,
  viewRequest,
  type BulkActionInput,
  type LeadSettings,
  type SelectionInput,
} from '@coldoutbox/contracts';
import {
  EMAIL_PROBLEM_TEXT,
  FIELD_LABELS,
  LEAD_TEXT_FIELDS,
  MAX_CUSTOM_FIELDS,
  MAX_CUSTOM_LABEL,
  MAX_CUSTOM_TOTAL,
  MAX_CUSTOM_VALUE,
  PRIORITY_LABELS,
  TARGETS,
  activityReason,
  additionalNotesCells,
  additionalNotesHeader,
  counted,
  cleanLine,
  cleanText,
  csvLine,
  CSV_BOM,
  customFieldLabel,
  customFieldsSize,
  hostFromInput,
  nameKey,
  parseEmail,
  preservedNotes,
  splitTags,
  type LeadTextField,
  type Priority,
  type ActivityAction,
} from '@coldoutbox/core';
import {
  Conflict,
  applyBulk,
  deletionImpact,
  countWorkspaceLeads,
  countSelection,
  createList,
  createManualLead,
  createStage,
  deleteNamed,
  deleteStage,
  exportCustomLabels,
  exportNoteColumns,
  exportRows,
  getLeadDetail,
  listLists,
  linkLeadsToActivity,
  listStages,
  namesById,
  setListMembership,
  listViews,
  previewBulk,
  recordActivity,
  renameNamed,
  reorderStages,
  saveView,
  updateLead,
  type BulkAction,
  type ExportCursor,
  type ExportRow,
  type LeadFilter,
  type Selection,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import { detailView, isoText, leadNotFound, leadParams } from './lead-routes.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';
import { leadQuotaReached } from './limits.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };

const idParams = (name: string) =>
  ({
    type: 'object',
    properties: { workspaceId: { type: 'string', format: 'uuid' }, id: { type: 'string', format: 'uuid' } },
    required: ['workspaceId', 'id'],
    title: name,
  }) as const;

type IdParams = { workspaceId: string; id: string };

const notFound = (what: string) => new AppError('not_found', `This ${what} does not exist in this workspace.`, 404);

/** A tidy one-line name, 1 to `max` characters, or a plain refusal. */
function cleanName(raw: string, max: number, what: string): string {
  const name = cleanLine(raw);
  if (name === '') throw new AppError('name_required', `Enter a name for the ${what}.`, 422);
  if (name.length > max) throw new AppError('name_too_long', `Use ${String(max)} characters or fewer.`, 422);
  return name;
}

/** Lists are written as one cell separated by "; " on export, so a list name cannot hold ; or |. */
function assertListName(name: string): void {
  if (/[;|]/.test(name)) {
    throw new AppError('list_separator', 'A list name cannot contain a semicolon or vertical bar.', 422);
  }
}

function conflictToHttp<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((error: unknown) => {
    if (error instanceof Conflict) throw new AppError(error.code, error.message, 409);
    if (typeof error === 'object' && error !== null && 'cause' in error) {
      const cause = (error as { cause?: { code?: string } }).cause;
      if (cause?.code === '55P03') {
        throw new AppError('busy', 'Some of these leads are being changed by an import. Try again in a moment.', 409);
      }
    }
    throw error;
  });
}

function toSelection(input: SelectionInput): Selection {
  return input.kind === 'ids'
    ? { kind: 'ids', ids: input.ids }
    : { kind: 'filter', filter: input.filter as LeadFilter };
}

function toAction(input: BulkActionInput): BulkAction {
  if (input.type === 'add_tag') {
    const tag = splitTags(input.tag).tags[0];
    if (!tag) throw new AppError('tag_required', 'Enter a tag of 1 to 50 characters.', 422);
    return { type: 'add_tag', tag };
  }
  if (input.type === 'set_priority') return { type: 'set_priority', priority: input.priority as Priority };
  return input;
}

const ACTION_TEXT: Record<BulkAction['type'], string> = {
  set_stage: 'Stage set',
  set_priority: 'Priority set',
  add_tag: 'Tag added',
  remove_tag: 'Tag removed',
  add_to_list: 'Added to a list',
  remove_from_list: 'Removed from a list',
  archive: 'Archived',
  restore: 'Restored',
  delete: 'Moved to the Recycle Bin',
  restore_deleted: 'Restored from the Recycle Bin',
  do_not_contact: 'Marked do not contact',
};

/**
 * What a bulk change did, in words, with the stage, tag or list it names (workspace labels,
 * never an address). The same text is shown in the workspace history and in each changed lead's.
 */
async function describeBulkAction(tx: Transaction, workspaceId: string, action: BulkAction): Promise<string> {
  const name = async (table: 'lead_stages' | 'lead_lists' | 'tags', id: string) =>
    (await namesById(tx, workspaceId, table, [id])).get(id) ?? 'a removed name';
  switch (action.type) {
    case 'set_stage':
      return action.stageId ? `Stage set to "${await name('lead_stages', action.stageId)}"` : 'Stage cleared';
    case 'set_priority':
      return `Priority set to ${PRIORITY_LABELS[action.priority]}`;
    case 'add_tag':
      return `Tag "${action.tag}" added`;
    case 'remove_tag':
      return `Tag "${await name('tags', action.tagId)}" removed`;
    case 'add_to_list':
      return `Added to the list "${await name('lead_lists', action.listId)}"`;
    case 'remove_from_list':
      return `Removed from the list "${await name('lead_lists', action.listId)}"`;
    default:
      return ACTION_TEXT[action.type];
  }
}

/** Deleting applies only to leads a person ticked one by one, never to a whole filter. */
function onlyChosenLeads(action: BulkAction, selection: { kind: string }): void {
  if (action.type === 'delete' && selection.kind !== 'ids')
    throw new AppError(
      'delete_needs_ids',
      'Choose the leads to delete one by one; Delete never applies to a whole filter.',
      422,
    );
}

/** Which permission a bulk change needs. Stopping contact is its own permission. */
const ACTION_PERMISSION = (action: BulkAction) => (action.type === 'do_not_contact' ? 'leads.suppress' : 'leads.edit');

/**
 * Extra Information from the lead editor: labels tidied (1–60 characters), values cleaned, blank
 * pairs dropped, and the same limits as an import (100 fields, 5,000 characters each, 100,000 in
 * all), refused with a plain reason instead of being cut. Two labels that differ only in case are one.
 */
export function cleanExtraInformation(input: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(input)) {
    const label = customFieldLabel(k).slice(0, MAX_CUSTOM_LABEL);
    const value = cleanText(v);
    if (label === '' || value === '') continue;
    if (seen.has(nameKey(label)))
      throw new AppError('extra_label_twice', `Two Extra Information fields are called "${label}". Rename one.`, 422);
    seen.add(nameKey(label));
    if (value.length > MAX_CUSTOM_VALUE)
      throw new AppError(
        'value_too_long',
        `"${label}" can be at most ${MAX_CUSTOM_VALUE.toLocaleString('en')} characters.`,
        422,
      );
    out[label] = value;
  }
  if (Object.keys(out).length > MAX_CUSTOM_FIELDS)
    throw new AppError(
      'too_many_extra',
      `A lead can have at most ${String(MAX_CUSTOM_FIELDS)} Extra Information fields.`,
      422,
    );
  if (customFieldsSize(out) > MAX_CUSTOM_TOTAL)
    throw new AppError(
      'extra_too_large',
      `A lead's Extra Information can be at most ${MAX_CUSTOM_TOTAL.toLocaleString('en')} characters in all.`,
      422,
    );
  return out;
}

/** Field values from a form: tidied, blank means "no value", domains normalised. */
function cleanFields(
  fields: Partial<Record<LeadTextField, string | null | undefined>>,
): Partial<Record<LeadTextField, string | null>> {
  const out: Partial<Record<LeadTextField, string | null>> = {};
  for (const field of LEAD_TEXT_FIELDS) {
    const raw = fields[field];
    if (raw === undefined) continue;
    if (raw === null) {
      out[field] = null;
      continue;
    }
    const value = field === 'notes' ? cleanText(raw) : cleanLine(raw);
    if (value.length > TARGETS[field].max) {
      throw new AppError(
        'value_too_long',
        `${FIELD_LABELS[field]} can be at most ${TARGETS[field].max.toLocaleString('en')} characters.`,
        422,
      );
    }
    out[field] = value === '' ? null : field === 'companyDomain' ? (hostFromInput(value) ?? value) : value;
  }
  return out;
}

const STAGE_KIND_TEXT: Record<(typeof STAGE_KINDS)[number], string> = {
  open: 'In progress',
  positive: 'Good outcome',
  closed: 'Finished',
};

/** Readable outreach states that the importer's status reader maps back to the same state. */
const PRIOR_EXPORT_TEXT: Record<string, string> = {
  none: '',
  contacted: 'Contacted',
  replied: 'Replied',
  interested: 'Interested',
  bounced: 'Bounced',
  not_interested: 'Not interested',
  unclear: 'Unclear',
};

const EXPORT_HEADERS = [
  'Email',
  ...LEAD_TEXT_FIELDS.map((f) =>
    f === 'region' ? 'State' : f === 'title' ? 'Job Title' : f === 'linkedinUrl' ? 'LinkedIn' : TARGETS[f].label,
  ),
  'Priority',
  'Tags',
  'Sources',
  'Lists',
  'Stage',
  'Supplier verification result',
  'Supplier verification date',
  'On do-not-contact list',
  'Outreach before import',
  'Email Sent Date',
  'Follow Up 1 Date',
  'Follow Up 2 Date',
  'Followup Count',
  'Shared mailbox',
  'Temporary inbox',
  'Company domain check',
  'Domain result',
  'Domain checked at',
  'Archived in ColdOutbox',
  'Added to ColdOutbox',
];

export interface TrackerRouteDeps {
  tools: SessionTools;
  /** How long an export may wait for a reader that stopped reading (EXPORT_STALL_SECONDS). */
  exportStallSeconds?: number;
  /** S09: most leads one workspace may hold (WORKSPACE_MAX_LEADS). */
  maxLeads: number;
}

export function registerTrackerRoutes(app: ApiApp, deps: TrackerRouteDeps): void {
  const { tools } = deps;
  const stallMs = (deps.exportStallSeconds ?? 60) * 1000;
  const actorName = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';
  const record = (
    tx: Transaction,
    request: FastifyRequest,
    access: WorkspaceAccess,
    entry: {
      action: ActivityAction;
      reason: string;
      subjectType: 'lead' | 'leads' | 'tag' | 'source' | 'list' | 'stage' | 'view';
      subjectId: string;
      subjectLabel: string;
      details?: Record<string, string>;
    },
  ) =>
    recordActivity(tx, {
      workspaceId: access.workspaceId,
      actorUserId: access.userId,
      actorName: actorName(request),
      correlationId: request.id,
      ...entry,
    });

  // -------------------------------------------------------------------------
  // Settings: stages, lists and saved views
  // -------------------------------------------------------------------------

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/lead-settings`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(leadSettings), ...errors } },
    },
    async (request): Promise<LeadSettings> =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => ({
        stages: (await listStages(tx, access.workspaceId)).map((s) => ({
          ...s,
          kind: s.kind as 'open' | 'positive' | 'closed',
        })),
        lists: await listLists(tx, access.workspaceId),
        views: (await listViews(tx, access.workspaceId)).map((v) => ({
          ...v,
          query: v.query,
          createdAt: isoText(v.createdAt) ?? '',
        })),
      })),
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/stages`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, body: jsonInput(stageRequest), response: { 201: json(createdId), ...errors } },
    },
    async (request, reply) => {
      const input = stageRequest.parse(request.body);
      const name = cleanName(input.name, 40, 'stage');
      const id = await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', (tx, access) =>
        conflictToHttp(async () => {
          const created = await createStage(tx, { workspaceId: access.workspaceId, name, kind: input.kind ?? 'open' });
          await record(tx, request, access, {
            action: 'stage.created',
            reason: activityReason.created(name),
            subjectType: 'stage',
            subjectId: created,
            subjectLabel: name,
          });
          return created;
        }),
      );
      return reply.status(201).send({ id });
    },
  );

  app.patch<{ Params: IdParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/stages/:id`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: idParams('stage'),
        body: jsonInput(stageRequest),
        response: { 204: { type: 'null' }, ...errors },
      },
    },
    async (request, reply) => {
      const input = stageRequest.parse(request.body);
      const name = cleanName(input.name, 40, 'stage');
      await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', (tx, access) =>
        conflictToHttp(async () => {
          const before = (await listStages(tx, access.workspaceId)).find((s) => s.id === request.params.id);
          const old = await renameNamed(tx, 'lead_stages', {
            workspaceId: access.workspaceId,
            id: request.params.id,
            name,
            ...(input.kind ? { kind: input.kind } : {}),
          });
          if (old === null) throw notFound('stage');
          if (old !== name)
            await record(tx, request, access, {
              action: 'stage.renamed',
              reason: activityReason.nameChanged(old, name),
              subjectType: 'stage',
              subjectId: request.params.id,
              subjectLabel: name,
            });
          if (input.kind && before && before.kind !== input.kind)
            await record(tx, request, access, {
              action: 'stage.changed',
              reason: activityReason.stageKindChanged(name, STAGE_KIND_TEXT[input.kind]),
              subjectType: 'stage',
              subjectId: request.params.id,
              subjectLabel: name,
            });
        }),
      );
      return reply.status(204).send();
    },
  );

  app.post<{ Params: IdParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/stages/:id/delete`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: idParams('stage'),
        body: jsonInput(deleteStageRequest),
        response: { 204: { type: 'null' }, ...errors },
      },
    },
    async (request, reply) => {
      const input = deleteStageRequest.parse(request.body);
      await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', (tx, access) =>
        conflictToHttp(async () => {
          const target = input.moveTo
            ? (await listStages(tx, access.workspaceId)).find((s) => s.id === input.moveTo)?.name
            : null;
          const result = await deleteStage(tx, {
            workspaceId: access.workspaceId,
            id: request.params.id,
            moveTo: input.moveTo,
          });
          if (!result) throw notFound('stage');
          const eventId = await record(tx, request, access, {
            action: 'stage.deleted',
            reason: activityReason.stageDeleted(result.name, result.moved, target ?? 'no stage'),
            subjectType: 'stage',
            subjectId: request.params.id,
            subjectLabel: result.name,
          });
          await linkLeadsToActivity(tx, access.workspaceId, eventId, result.movedIds);
        }),
      );
      return reply.status(204).send();
    },
  );

  app.put<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/stages/order`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(reorderStagesRequest),
        response: { 204: { type: 'null' }, ...errors },
      },
    },
    async (request, reply) => {
      const input = reorderStagesRequest.parse(request.body);
      await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', async (tx, access) => {
        if (!(await reorderStages(tx, access.workspaceId, input.ids))) {
          throw new AppError(
            'stages_changed',
            'The stages changed while you were ordering them. Reload and try again.',
            409,
          );
        }
        await record(tx, request, access, {
          action: 'stage.reordered',
          reason: activityReason.reordered(),
          subjectType: 'stage',
          subjectId: access.workspaceId,
          subjectLabel: 'Stages',
        });
      });
      return reply.status(204).send();
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/lists`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, body: jsonInput(listRequest), response: { 201: json(createdId), ...errors } },
    },
    async (request, reply) => {
      const input = listRequest.parse(request.body);
      const name = cleanName(input.name, 80, 'list');
      assertListName(name);
      const description = input.description ? cleanLine(input.description).slice(0, 300) || null : null;
      const id = await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', (tx, access) =>
        conflictToHttp(async () => {
          const created = await createList(tx, {
            workspaceId: access.workspaceId,
            name,
            description,
            createdBy: access.userId,
          });
          await record(tx, request, access, {
            action: 'list.created',
            reason: activityReason.created(name),
            subjectType: 'list',
            subjectId: created,
            subjectLabel: name,
          });
          return created;
        }),
      );
      return reply.status(201).send({ id });
    },
  );

  for (const [kind, table, max, label] of [
    ['lists', 'lead_lists', 80, 'list'],
    ['tags', 'tags', 50, 'tag'],
    ['sources', 'sources', 80, 'source'],
  ] as const) {
    app.patch<{ Params: IdParams }>(
      `${API_PREFIX}/workspaces/:workspaceId/${kind}/:id`,
      {
        preHandler: tools.requireSession,
        schema: {
          params: idParams(label),
          body: jsonInput(listRequest),
          response: { 204: { type: 'null' }, ...errors },
        },
      },
      async (request, reply) => {
        const input = listRequest.parse(request.body);
        const name = cleanName(input.name, max, label);
        // Tags are written as one cell separated by "; " on export and split on , ; | when read back.
        if (table === 'lead_lists') assertListName(name);
        if (table === 'tags' && /[,;|]/.test(name)) {
          throw new AppError('tag_separator', 'A tag cannot contain a comma, semicolon or vertical bar.', 422);
        }
        await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', (tx, access) =>
          conflictToHttp(async () => {
            const old = await renameNamed(tx, table, {
              workspaceId: access.workspaceId,
              id: request.params.id,
              name,
              ...(table === 'lead_lists' && input.description !== undefined
                ? { description: input.description ? cleanLine(input.description).slice(0, 300) || null : null }
                : {}),
            });
            if (old === null) throw notFound(label);
            if (old !== name) {
              await record(tx, request, access, {
                action: `${label}.renamed`,
                reason: activityReason.nameChanged(old, name),
                subjectType: label,
                subjectId: request.params.id,
                subjectLabel: name,
              });
            }
          }),
        );
        return reply.status(204).send();
      },
    );
  }

  for (const [kind, table, label] of [
    ['lists', 'lead_lists', 'list'],
    ['tags', 'tags', 'tag'],
    ['views', 'saved_views', 'view'],
  ] as const) {
    app.delete<{ Params: IdParams }>(
      `${API_PREFIX}/workspaces/:workspaceId/${kind}/:id`,
      {
        preHandler: tools.requireSession,
        schema: { params: idParams(label), response: { 204: { type: 'null' }, ...errors } },
      },
      async (request, reply) => {
        await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', async (tx, access) => {
          const result = await deleteNamed(tx, table, { workspaceId: access.workspaceId, id: request.params.id });
          if (!result) throw notFound(label === 'view' ? 'saved view' : label);
          await record(tx, request, access, {
            action: `${label}.deleted`,
            reason: activityReason.deleted(result.name, result.count),
            subjectType: label,
            subjectId: request.params.id,
            subjectLabel: result.name,
          });
        });
        return reply.status(204).send();
      },
    );
  }

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/views`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 64 * 1024,
      schema: { params: workspaceParams, body: jsonInput(viewRequest), response: { 201: json(createdId), ...errors } },
    },
    async (request, reply) => {
      const input = viewRequest.parse(request.body);
      const name = cleanName(input.name, 60, 'view');
      const { page: _page, ...query } = input.query;
      const id = await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', async (tx, access) => {
        const saved = await saveView(tx, { workspaceId: access.workspaceId, name, query, createdBy: access.userId });
        await record(tx, request, access, {
          action: 'view.saved',
          reason: activityReason.viewSaved(name),
          subjectType: 'view',
          subjectId: saved,
          subjectLabel: name,
        });
        return saved;
      });
      return reply.status(201).send({ id });
    },
  );

  // -------------------------------------------------------------------------
  // One lead: edit and add by hand
  // -------------------------------------------------------------------------

  app.patch<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 640 * 1024,
      schema: {
        params: leadParams,
        body: jsonInput(updateLeadRequest),
        response: { 200: json(leadDetail), ...errors },
      },
    },
    async (request) => {
      const input = updateLeadRequest.parse(request.body);
      const fields = input.fields ? cleanFields(input.fields) : undefined;
      const custom = input.customFields ? cleanExtraInformation(input.customFields) : undefined;
      const tags = input.tags ? [...new Set(input.tags.flatMap((t) => splitTags(t).tags))].slice(0, 50) : undefined;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', (tx, access) =>
        conflictToHttp(async () => {
          const result = await updateLead(tx, {
            workspaceId: access.workspaceId,
            leadId: request.params.leadId,
            version: input.version,
            changes: {
              ...(fields ? { fields } : {}),
              ...(input.priority !== undefined ? { priority: input.priority as Priority } : {}),
              ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
              ...(custom ? { customFields: custom } : {}),
              ...(tags ? { tags } : {}),
            },
          });
          if (result.kind === 'not_found') throw leadNotFound();
          if (result.kind === 'stale') {
            throw new AppError(
              'lead_changed',
              'Someone changed this lead while you were editing. Review the latest version.',
              409,
            );
          }
          if (result.changed.length > 0) {
            const labels = result.changed.map((f) =>
              f in FIELD_LABELS ? FIELD_LABELS[f as LeadTextField].toLowerCase() : f,
            );
            await record(tx, request, access, {
              action: 'lead.updated',
              reason: activityReason.leadUpdated(labels),
              subjectType: 'lead',
              subjectId: request.params.leadId,
              subjectLabel: 'Lead',
            });
          }
          const data = await getLeadDetail(tx, access.workspaceId, request.params.leadId);
          if (!data) throw leadNotFound();
          return detailView(data, access.role);
        }),
      );
    },
  );

  // One lead on or off one list, from the lead panel. Bulk changes use /leads/bulk.
  for (const [method, member] of [
    ['PUT', true],
    ['DELETE', false],
  ] as const) {
    app.route<{ Params: { workspaceId: string; leadId: string; listId: string } }>({
      method,
      url: `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/lists/:listId`,
      preHandler: tools.requireSession,
      schema: {
        params: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string', format: 'uuid' },
            leadId: { type: 'string', format: 'uuid' },
            listId: { type: 'string', format: 'uuid' },
          },
          required: ['workspaceId', 'leadId', 'listId'],
        },
        response: { 200: json(leadDetail), ...errors },
      },
      handler: async (request) =>
        tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', async (tx, access) => {
          const result = await setListMembership(tx, {
            workspaceId: access.workspaceId,
            leadId: request.params.leadId,
            listId: request.params.listId,
            member,
            actorUserId: access.userId,
          });
          if (result.kind === 'not_found') {
            throw new AppError('not_found', 'This lead or list does not exist in this workspace.', 404);
          }
          if (result.kind === 'changed') {
            await record(tx, request, access, {
              action: member ? 'lead.list_added' : 'lead.list_removed',
              reason: member ? activityReason.listAdded(result.listName) : activityReason.listRemoved(result.listName),
              subjectType: 'lead',
              subjectId: request.params.leadId,
              subjectLabel: 'Lead',
            });
          }
          const data = await getLeadDetail(tx, access.workspaceId, request.params.leadId);
          if (!data) throw leadNotFound();
          return detailView(data, access.role);
        }),
    });
  }

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 64 * 1024,
      schema: {
        params: workspaceParams,
        body: jsonInput(createLeadRequest),
        response: { 201: json(leadDetail), ...errors },
      },
    },
    async (request, reply) => {
      const input = createLeadRequest.parse(request.body);
      const email = parseEmail(input.email);
      if (!email.ok) throw new AppError('invalid_email', EMAIL_PROBLEM_TEXT[email.problem], 422);
      const fields = cleanFields(input.fields ?? {});
      const tags = [...new Set((input.tags ?? []).flatMap((t) => splitTags(t).tags))].slice(0, 50);
      const detail = await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', async (tx, access) => {
        // S09: the workspace quota, counted before the lead is added.
        if ((await countWorkspaceLeads(tx, access.workspaceId)) >= deps.maxLeads) throw leadQuotaReached(deps.maxLeads);
        const result = await createManualLead(tx, {
          workspaceId: access.workspaceId,
          email,
          fields: Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null)),
          priority: (input.priority ?? 0) as Priority,
          tags,
          createdBy: access.userId,
          sourceName: 'Added by hand',
        });
        if (result.kind === 'exists') {
          if (result.deleted)
            throw new AppError(
              'lead_in_recycle_bin',
              'A lead with this address is in the Recycle Bin. Restore it from the Recycle Bin instead of adding it again.',
              409,
            );
          throw new AppError('lead_exists', 'A lead with this address already exists. Open it to add details.', 409);
        }
        await record(tx, request, access, {
          action: 'lead.created',
          reason: activityReason.leadCreated(),
          subjectType: 'lead',
          subjectId: result.id,
          subjectLabel: 'Lead',
        });
        const data = await getLeadDetail(tx, access.workspaceId, result.id);
        if (!data) throw leadNotFound();
        return detailView(data, access.role);
      });
      return reply.status(201).send(detail);
    },
  );

  // -------------------------------------------------------------------------
  // Bulk changes: preview, then apply the same count
  // -------------------------------------------------------------------------

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/bulk/preview`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 1_100_000,
      schema: {
        params: workspaceParams,
        body: jsonInput(bulkPreviewRequest),
        response: { 200: json(bulkResult), ...errors },
      },
    },
    async (request) => {
      const input = bulkPreviewRequest.parse(request.body);
      const action = toAction(input.action);
      onlyChosenLeads(action, input.selection);
      return tools.inWorkspace(request, request.params.workspaceId, ACTION_PERMISSION(action), (tx, access) =>
        conflictToHttp(async () => {
          const selection = toSelection(input.selection);
          const preview = await previewBulk(tx, access.workspaceId, selection, action);
          // Deleting: what it would stop, shown in the confirmation before anything changes.
          return action.type === 'delete'
            ? { ...preview, impact: await deletionImpact(tx, access.workspaceId, selection) }
            : preview;
        }),
      );
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/bulk`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 1_100_000,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: { params: workspaceParams, body: jsonInput(bulkRequest), response: { 200: json(bulkResult), ...errors } },
    },
    async (request) => {
      const input = bulkRequest.parse(request.body);
      const action = toAction(input.action);
      onlyChosenLeads(action, input.selection);
      return tools.inWorkspace(request, request.params.workspaceId, ACTION_PERMISSION(action), (tx, access) =>
        conflictToHttp(async () => {
          const result = await applyBulk(tx, {
            workspaceId: access.workspaceId,
            selection: toSelection(input.selection),
            action,
            expectedMatched: input.expectedMatched,
            selectionKey: input.selectionKey,
            actorUserId: access.userId,
          });
          const what = await describeBulkAction(tx, access.workspaceId, action);
          const eventId = await record(tx, request, access, {
            action:
              action.type === 'do_not_contact'
                ? 'leads.do_not_contact'
                : action.type === 'delete'
                  ? 'leads.deleted'
                  : action.type === 'restore_deleted'
                    ? 'leads.restored'
                    : 'leads.bulk_changed',
            reason:
              action.type === 'do_not_contact'
                ? activityReason.doNotContact(result.willChange)
                : activityReason.bulkChanged(result.matched, result.willChange, what),
            subjectType: 'leads',
            subjectId: access.workspaceId,
            subjectLabel: counted(result.matched, 'lead'),
            details: {
              action: action.type,
              matched: String(result.matched),
              changed: String(result.willChange),
              ...(result.stopped
                ? {
                    cancelled: String(result.stopped.cancelled),
                    held: String(result.stopped.held),
                    inFlight: String(result.stopped.inFlight),
                  }
                : {}),
            },
          });
          // The same event appears in the history of every lead it changed, in the same transaction.
          await linkLeadsToActivity(tx, access.workspaceId, eventId, result.changedIds);
          return {
            matched: result.matched,
            willChange: result.willChange,
            unchanged: result.unchanged,
            selectionKey: result.selectionKey,
            ...(result.stopped ? { stopped: result.stopped } : {}),
          };
        }),
      );
    },
  );

  // -------------------------------------------------------------------------
  // Export: spreadsheet-safe CSV of exactly the selection on screen
  // -------------------------------------------------------------------------

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/export`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 1_100_000,
      config: { rateLimit: { max: 20, timeWindow: 60_000 } },
      schema: { params: workspaceParams, body: jsonInput(exportRequest) },
    },
    async (request, reply) => {
      const input = exportRequest.parse(request.body);
      // The file is written page by page while it downloads, so memory stays bounded whatever its size.
      // Everything is read from one snapshot, so the header, the rows and the count agree even while
      // others edit. Errors before the first byte (permission, size) are normal error responses;
      // a failure later aborts the download instead of ending it early as if it were complete.
      const body = new PassThrough();
      let started: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      // Wait for the reader, but not forever: a download that stops being read for this long is
      // given up, the transaction rolls back normally and the connection goes back to the pool.
      const write = async (chunk: string) => {
        if (body.destroyed) throw new Error('export download closed');
        if (body.write(chunk)) return;
        await new Promise<void>((resolve, reject) => {
          const done = (error?: Error) => {
            clearTimeout(timer);
            body.off('drain', onDrain);
            body.off('close', onClose);
            if (error) reject(error);
            else resolve();
          };
          const onDrain = () => {
            done();
          };
          const onClose = () => {
            done(new Error('export download closed'));
          };
          const timer = setTimeout(() => {
            done(new Error('export download stalled'));
          }, stallMs);
          body.on('drain', onDrain);
          body.on('close', onClose);
        });
      };
      // Each export holds a database connection while it downloads, so only a few run at once.
      if (activeExports >= MAX_CONCURRENT_EXPORTS) {
        throw new AppError('export_busy', 'Other exports are running. Try again in a moment.', 429);
      }
      activeExports += 1;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          activeExports -= 1;
        }
      };
      const work = tools.inWorkspace(
        request,
        request.params.workspaceId,
        'leads.export',
        async (tx, access) => {
          const selection = toSelection(input.selection);
          const total = await countSelection(tx, access.workspaceId, selection);
          if (total > MAX_EXPORT)
            throw new AppError('too_many', 'Export at most 100,000 leads at once. Narrow the filter.', 422);
          const customLabels = await exportCustomLabels(tx, access.workspaceId, selection);
          const noteColumns = await exportNoteColumns(tx, access.workspaceId, selection);
          const noteHeaders = Array.from({ length: noteColumns }, (_, i) => additionalNotesHeader(i));
          started();
          await write(CSV_BOM + csvLine([...EXPORT_HEADERS, ...noteHeaders, ...customLabels]));
          let written = 0;
          let after: ExportCursor | null = null;
          for (;;) {
            const rows = await exportRows(tx, access.workspaceId, selection, { after, limit: EXPORT_PAGE });
            if (rows.length === 0) break;
            await write(rows.map((r) => exportLine(r, noteColumns, customLabels)).join(''));
            written += rows.length;
            after = rows.at(-1)?.cursor ?? null;
            if (rows.length < EXPORT_PAGE) break;
          }
          await record(tx, request, access, {
            action: 'leads.exported',
            reason: activityReason.exported(written),
            subjectType: 'leads',
            subjectId: access.workspaceId,
            subjectLabel: counted(written, 'lead'),
          });
        },
        { snapshot: true },
      );
      work.finally(release).catch(() => undefined);
      // Until the header is ready, a failure is an ordinary error response.
      await Promise.race([ready, work]);
      work.then(
        () => body.end(),
        (error: unknown) => {
          request.log.warn({ err: error }, 'export stopped before the end');
          body.destroy(error instanceof Error ? error : new Error('export failed'));
        },
      );
      const day = new Date().toISOString().slice(0, 10);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="coldoutbox-leads-${day}.csv"`)
        .send(body);
    },
  );
}

const MAX_EXPORT = 100_000;
/** Exports streaming at the same time in this API process; each holds one database connection. */
const MAX_CONCURRENT_EXPORTS = 2;
let activeExports = 0;
const EXPORT_PAGE = 1_000;
const yes = (v: boolean) => (v ? 'Yes' : 'No');

/** One lead as one spreadsheet-safe CSV line: EXPORT_HEADERS, the preserved-note cells, then the custom labels. */
function exportLine(r: ExportRow, noteColumns: number, customLabels: readonly string[]): string {
  const notes = additionalNotesCells(preservedNotes(r.values.notes, r.noteSources).map((n) => n.text));
  return csvLine([
    r.email,
    ...LEAD_TEXT_FIELDS.map((f) => r.values[f]),
    r.priority > 0 ? PRIORITY_LABELS[r.priority as Priority] : '',
    r.tags.join('; '),
    r.sources.join('; '),
    r.lists.join('; '),
    r.stage,
    r.supplier,
    r.supplierCheckedOn,
    yes(r.suppressed),
    PRIOR_EXPORT_TEXT[r.priorState] ?? '',
    r.priorInitialOn,
    r.priorFollowUp1On,
    r.priorFollowUp2On,
    r.priorEmailsSent !== null && r.priorEmailsSent > 0 ? String(r.priorEmailsSent - 1) : '',
    yes(r.shared),
    yes(r.disposable),
    r.companyMatch,
    r.domainState ? `${r.domainState}/${r.mailRoute ?? ''}` : 'not checked',
    isoText(r.domainCheckedAt),
    yes(r.archived),
    isoText(r.createdAt),
    ...Array.from({ length: noteColumns }, (_, i) => notes[i] ?? ''),
    ...customLabels.map((l) => r.custom[l] ?? ''),
  ]);
}
