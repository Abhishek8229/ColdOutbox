import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  API_PREFIX,
  confirmImportRequest,
  errorBody,
  importDetail,
  importList,
  importPreview,
  updateMappingRequest,
  type ImportDetail,
  type ImportListItem,
} from '@coldoutbox/contracts';
import {
  LEAD_TEXT_FIELDS,
  MAPPING_PROBLEM_TEXT,
  ROW_FLAGS,
  ROW_FLAG_TEXT,
  ROW_OUTCOME_TEXT,
  EMAIL_PROBLEM_TEXT,
  activityReason,
  cleanLine,
  csvLine,
  CSV_BOM,
  splitTags,
  MAPPING_TARGETS_VERSION,
  ambiguousRememberedColumns,
  suggestMapping,
  tooManyNewNames,
  validateMapping,
  type ColumnMapping,
  type ConflictPolicy,
  type EmailProblem,
  type RowFlag,
  type RowOutcome,
} from '@coldoutbox/core';
import {
  countActiveImports,
  countWorkspaceLeads,
  cancelImport,
  confirmImport,
  createImport,
  findRememberedMapping,
  findSameFile,
  getCampaign,
  getImport,
  namesById,
  listImports,
  loadStagedRows,
  purgeFinishedImportRows,
  recordActivity,
  retryImport,
  updateMapping,
  type ImportRow,
  type PgBoss,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import { sql } from 'drizzle-orm';
import type { ApiApp } from './app.ts';
import type { ApiConfig } from './config.ts';
import { FileRejected } from './imports/errors.ts';
import { buildPreview, planFromStaged } from './imports/preview.ts';
import { readSpreadsheet, safeFileName } from './imports/read-file.ts';
import { workspaceNotFound, type SessionTools } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';
import { leadQuotaReached } from './limits.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema };

const importParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, importId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'importId'],
} as const;

type ImportParams = { workspaceId: string; importId: string };

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const SAMPLE_ROWS = 8;

const importNotFound = () => new AppError('import_not_found', 'This import does not exist in this workspace.', 404);

async function userName(tx: Transaction, userId: string | null): Promise<string> {
  if (!userId) return 'ColdOutbox';
  const rows = await tx.execute<{ display_name: string }>(
    sql`select display_name from coldoutbox.users where id = ${userId}`,
  );
  return rows.rows[0]?.display_name ?? 'A former member';
}

function isStalled(row: ImportRow, stalledMinutes: number): boolean {
  if (row.status !== 'queued' && row.status !== 'running') return false;
  const last = row.progressAt ?? row.startedAt ?? row.confirmedAt ?? row.updatedAt;
  return Date.now() - last.getTime() > stalledMinutes * 60_000;
}

/** Rows read to judge what a column holds (a "Status" of check results is not history). */
const SUGGESTION_ROWS = 100;

/**
 * Columns a person must decide on before importing: a remembered mapping from before unmatched
 * columns were kept left them out, and nobody has reviewed this import's mapping yet.
 */
export function reviewColumnsFor(
  row: Pick<ImportRow, 'mapping' | 'headers' | 'mappingVersion'>,
  remembered: { mapping: unknown; version: number } | null,
): number[] {
  if (row.mappingVersion !== 1 || !remembered) return [];
  if (JSON.stringify(remembered.mapping) !== JSON.stringify(row.mapping)) return [];
  return ambiguousRememberedColumns(row.mapping as ColumnMapping[], row.headers, remembered.version);
}

async function detailView(tx: Transaction, row: ImportRow, config: ApiConfig): Promise<ImportDetail> {
  const sample = await tx.execute<{ values: string[] }>(sql`
    select values from coldoutbox.import_rows
     where workspace_id = ${row.workspaceId} and import_id = ${row.id} and not unreadable
     order by row_number limit ${SUGGESTION_ROWS}`);
  const same = await findSameFile(tx, row.workspaceId, row.fileSha256, row.id);
  const remembered = await findRememberedMapping(tx, row.workspaceId, row.headers);
  const options = row.options as ImportDetail['options'];
  return {
    id: row.id,
    fileName: row.fileName,
    fileKind: row.fileKind,
    fileBytes: row.fileBytes,
    encoding: row.encoding,
    delimiter: row.delimiter,
    sheetName: row.sheetName,
    sheetNames: row.sheetNames,
    notes: row.notes,
    headers: row.headers,
    rowCount: row.rowCount,
    blankRows: row.blankRows,
    status: row.status,
    mapping: row.mapping as ImportDetail['mapping'],
    suggestions: suggestMapping(
      row.headers,
      sample.rows.map((r) => r.values),
    ).map((s) => ({
      target: s.target,
      ...(s.customLabel ? { customLabel: s.customLabel } : {}),
      confidence: s.confidence,
      reason: s.reason,
    })),
    reviewColumns: row.status === 'uploaded' ? reviewColumnsFor(row, remembered) : [],
    mappingVersion: row.mappingVersion,
    retainUnmapped: row.retainUnmapped,
    rememberedMapping: remembered !== null && JSON.stringify(remembered.mapping) === JSON.stringify(row.mapping),
    sample: sample.rows.slice(0, SAMPLE_ROWS).map((r) => r.values.slice(0, row.headers.length)),
    sameFile: same
      ? { id: same.id, fileName: same.fileName, createdAt: same.createdAt.toISOString(), status: same.status }
      : null,
    options: options ?? null,
    summary: summaryView(row.summary),
    processedRows: row.processedRows,
    failureMessage: row.failureMessage,
    createdAt: row.createdAt.toISOString(),
    createdBy: await userName(tx, row.createdBy),
    confirmedAt: iso(row.confirmedAt),
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    stalled: isStalled(row, config.IMPORT_STALLED_MINUTES),
    rowsAvailable: row.rowsPurgedAt === null,
  };
}

/** Policies may only name fields a merge can change. */
/**
 * A stored import summary as the API returns it. Summaries are written once, when an import
 * finishes, with the row flags that existed then; a flag added later (such as name_too_long in
 * the S02 cleanup) could not have been raised, so it reads as 0. The stored record is not changed.
 */
export function summaryView(stored: unknown): ImportDetail['summary'] {
  if (stored === null || stored === undefined) return null;
  const summary = stored as NonNullable<ImportDetail['summary']>;
  // Every version wrote a flags object; reading one without it as no flags costs nothing.
  const flags = (stored as { flags?: Partial<Record<RowFlag, number>> }).flags ?? {};
  return { ...summary, flags: Object.fromEntries(ROW_FLAGS.map((f) => [f, flags[f] ?? 0])) as Record<RowFlag, number> };
}

const POLICY_FIELDS = new Set<string>([
  ...LEAD_TEXT_FIELDS.filter((f) => f !== 'notes'),
  'priority',
  'custom',
  'stage',
]);

function cleanPolicy(input: Record<string, 'keep' | 'replace'>): ConflictPolicy {
  const policy: ConflictPolicy = {};
  for (const [field, choice] of Object.entries(input)) {
    if (!POLICY_FIELDS.has(field))
      throw new AppError('invalid_policy', 'One of the conflict choices names an unknown field.', 422);
    (policy as Record<string, 'keep' | 'replace'>)[field] = choice;
  }
  return policy;
}

export interface ImportRouteDeps {
  config: ApiConfig;
  boss: PgBoss;
  tools: SessionTools;
}

export function registerImportRoutes(app: ApiApp, deps: ImportRouteDeps): void {
  const { config, boss, tools } = deps;
  const maxBytes = config.IMPORT_MAX_MB * 1_048_576;

  // Upload. Session, CSRF and permission are checked before the body is read,
  // so nobody can make the server buffer a large file without the right to import.
  void app.register((scope, _options, registered) => {
    scope.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: maxBytes + 1 },
      (_request, body, done) => {
        done(null, body);
      },
    );
    scope.post<{ Params: { workspaceId: string }; Querystring: { name?: string; sheet?: string } }>(
      `${API_PREFIX}/workspaces/:workspaceId/imports`,
      {
        bodyLimit: maxBytes + 1,
        onRequest: async (request, reply) => {
          await tools.requireSession(request, reply);
          const workspaceId = (request.params as { workspaceId?: string }).workspaceId ?? '';
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId))
            throw workspaceNotFound();
          await tools.inWorkspace(request, workspaceId, 'leads.import', () => Promise.resolve());
        },
        config: { rateLimit: { max: 30, timeWindow: 60_000 } },
        schema: {
          params: workspaceParams,
          querystring: {
            type: 'object',
            properties: { name: { type: 'string', maxLength: 500 }, sheet: { type: 'string', maxLength: 200 } },
            additionalProperties: false,
          },
          response: { 201: json(importDetail), 413: errorSchema, 422: errorSchema, ...errors },
        },
      },
      async (request, reply) => {
        const body = request.body;
        if (!Buffer.isBuffer(body)) {
          throw new AppError('invalid_upload', 'Choose a CSV or .xlsx file to upload.', 422);
        }
        const fileName = safeFileName(request.query.name ?? 'upload.csv');
        let parsed;
        try {
          parsed = await readSpreadsheet(body, fileName, {
            limits: { maxBytes, maxRows: config.IMPORT_MAX_ROWS },
            ...(request.query.sheet ? { sheet: request.query.sheet } : {}),
          });
        } catch (error) {
          if (error instanceof FileRejected) throw new AppError(error.code, error.message, 422);
          throw error;
        }
        const sha = createHash('sha256').update(body).digest('hex');
        const suggestions = suggestMapping(
          parsed.headers,
          parsed.rows.slice(0, SUGGESTION_ROWS).map((r) => r.values),
        );
        const actor = request.auth;
        const detail = await tools.inWorkspace(
          request,
          request.params.workspaceId,
          'leads.import',
          async (tx, access) => {
            // Housekeeping for this workspace only: staged rows of finished imports go after a day.
            await purgeFinishedImportRows(tx, access.workspaceId, 24);
            const remembered = await findRememberedMapping(tx, access.workspaceId, parsed.headers);
            const mapping =
              remembered && validateMapping(remembered.mapping as ColumnMapping[], parsed.headers.length).length === 0
                ? remembered.mapping
                : suggestions.map((s) =>
                    s.target === 'custom'
                      ? { target: s.target, customLabel: s.customLabel ?? '' }
                      : { target: s.target },
                  );
            const row = await createImport(tx, {
              workspaceId: access.workspaceId,
              fileName,
              fileKind: parsed.kind,
              fileBytes: body.length,
              fileSha256: sha,
              encoding: parsed.encoding,
              delimiter: parsed.delimiter,
              sheetName: parsed.sheetName,
              sheetNames: parsed.sheetNames,
              notes: parsed.notes,
              headers: parsed.headers,
              blankRows: parsed.blankRows,
              mapping,
              createdBy: access.userId,
              rows: parsed.rows,
            });
            await recordActivity(tx, {
              workspaceId: access.workspaceId,
              actorUserId: access.userId,
              actorName: actor?.session.displayName ?? 'Member',
              action: 'import.uploaded',
              reason: activityReason.importUploaded(parsed.rows.length),
              subjectType: 'import',
              subjectId: row.id,
              subjectLabel: fileName,
              correlationId: request.id,
            });
            return detailView(tx, row, config);
          },
        );
        request.log.info({ importId: detail.id, rows: detail.rowCount, kind: detail.fileKind }, 'import uploaded');
        return reply.status(201).send(detail);
      },
    );
    registered();
  });

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(importList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const rows = await listImports(tx, access.workspaceId);
        const names = new Map<string, string>();
        const items: ImportListItem[] = [];
        for (const row of rows) {
          if (!names.has(row.createdBy)) names.set(row.createdBy, await userName(tx, row.createdBy));
          items.push({
            id: row.id,
            fileName: row.fileName,
            fileKind: row.fileKind,
            status: row.status,
            rowCount: row.rowCount,
            createdAt: row.createdAt.toISOString(),
            createdBy: names.get(row.createdBy) ?? '',
            finishedAt: iso(row.finishedAt),
            sourceName: (row.options as { sourceName?: string } | null)?.sourceName ?? null,
            summary: summaryView(row.summary),
          });
        }
        return { imports: items };
      }),
  );

  app.get<{ Params: ImportParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports/:importId`,
    {
      preHandler: tools.requireSession,
      schema: { params: importParams, response: { 200: json(importDetail), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const row = await getImport(tx, access.workspaceId, request.params.importId);
        if (!row) throw importNotFound();
        return detailView(tx, row, config);
      }),
  );

  app.put<{ Params: ImportParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports/:importId/mapping`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 256 * 1024,
      schema: {
        params: importParams,
        body: jsonInput(updateMappingRequest),
        response: { 200: json(importDetail), 409: errorSchema, 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const input = updateMappingRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.import', async (tx, access) => {
        const current = await getImport(tx, access.workspaceId, request.params.importId);
        if (!current) throw importNotFound();
        if (input.mapping.length !== current.headers.length) {
          throw new AppError('mapping_mismatch', MAPPING_PROBLEM_TEXT.wrong_length, 422);
        }
        const mapping = input.mapping.map((m) =>
          m.target === 'custom'
            ? { target: m.target, customLabel: cleanLine(m.customLabel ?? '').slice(0, 60) }
            : { target: m.target },
        );
        const result = await updateMapping(tx, {
          workspaceId: access.workspaceId,
          importId: current.id,
          expectedVersion: input.mappingVersion,
          mapping,
          retainUnmapped: input.retainUnmapped,
        });
        if (result.kind === 'not_found') throw importNotFound();
        if (result.kind === 'stale') {
          throw new AppError(
            'mapping_changed',
            'Someone changed this mapping a moment ago. Review the latest version.',
            409,
          );
        }
        if (result.kind === 'locked') {
          throw new AppError(
            'import_started',
            'This import has already started, so its mapping can no longer change.',
            409,
          );
        }
        return detailView(tx, result.row, config);
      });
    },
  );

  app.get<{ Params: ImportParams; Querystring: { policy?: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports/:importId/preview`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: importParams,
        querystring: {
          type: 'object',
          properties: { policy: { type: 'string', maxLength: 2000 } },
          additionalProperties: false,
        },
        response: { 200: json(importPreview), 409: errorSchema, ...errors },
      },
    },
    async (request) => {
      let policy: ConflictPolicy = {};
      if (request.query.policy) {
        try {
          policy = cleanPolicy(
            z.record(z.string(), z.enum(['keep', 'replace'])).parse(JSON.parse(request.query.policy)),
          );
        } catch (error) {
          if (error instanceof AppError) throw error;
          throw new AppError('invalid_policy', 'The conflict choices could not be read.', 422);
        }
      }
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.import', async (tx, access) => {
        const row = await getImport(tx, access.workspaceId, request.params.importId);
        if (!row) throw importNotFound();
        if (row.rowsPurgedAt) {
          throw new AppError('rows_purged', 'The rows of this import were removed after it finished.', 409);
        }
        return buildPreview(tx, row, policy);
      });
    },
  );

  app.post<{ Params: ImportParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports/:importId/confirm`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: importParams,
        body: jsonInput(confirmImportRequest),
        response: { 202: json(importDetail), 200: json(importDetail), 409: errorSchema, 422: errorSchema, ...errors },
      },
    },
    async (request, reply) => {
      const input = confirmImportRequest.parse(request.body);
      // Spaces and invisible characters alone are not a source; the web app applies the same rule.
      const sourceName = cleanLine(input.sourceName);
      if (sourceName === '') {
        throw new AppError(
          'source_required',
          'Source name is required. Please enter where these leads came from before proceeding with the import.',
          422,
        );
      }
      if (sourceName.length > 80) {
        throw new AppError('source_too_long', 'Use 80 characters or fewer for the lead source.', 422);
      }
      const tags = [...new Set(input.tags.flatMap((t) => splitTags(t).tags))].slice(0, 20);
      const policy = cleanPolicy(input.policy);
      const actor = request.auth;
      const result = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'leads.import',
        async (tx, access) => {
          const row = await getImport(tx, access.workspaceId, request.params.importId);
          if (!row) throw importNotFound();
          if (row.mappingVersion !== input.mappingVersion && row.status === 'uploaded') {
            throw new AppError(
              'mapping_changed',
              'The mapping changed after you reviewed it. Review the preview again.',
              409,
            );
          }
          const problems = validateMapping(row.mapping as ColumnMapping[], row.headers.length);
          if (problems.length > 0 && row.status === 'uploaded') {
            throw new AppError('mapping_invalid', MAPPING_PROBLEM_TEXT[problems[0]?.code ?? 'no_email'], 422);
          }
          if (
            row.status === 'uploaded' &&
            reviewColumnsFor(row, await findRememberedMapping(tx, access.workspaceId, row.headers)).length > 0
          ) {
            throw new AppError(
              'mapping_review_needed',
              'Your last import with these columns left some of them out. Choose whether to keep them as Extra Information or leave them out again, then import.',
              409,
            );
          }
          if (row.status === 'uploaded') {
            // The same cap the preview shows, checked again here so a stale preview cannot get past it.
            const { plan } = await planFromStaged(tx, row, policy);
            const tooMany = tooManyNewNames(plan);
            if (tooMany) throw new AppError('too_many_new_names', tooMany, 422);
            // S09: the workspace's lead quota, and one workspace cannot fill the import queue.
            if ((await countWorkspaceLeads(tx, access.workspaceId)) + plan.counts.created > config.WORKSPACE_MAX_LEADS)
              throw leadQuotaReached(config.WORKSPACE_MAX_LEADS, plan.counts.created);
            if ((await countActiveImports(tx, access.workspaceId)) >= config.WORKSPACE_MAX_ACTIVE_IMPORTS)
              throw new AppError(
                'imports_busy',
                `This workspace already has ${String(config.WORKSPACE_MAX_ACTIVE_IMPORTS)} imports waiting or running. Import this file when one of them finishes.`,
                429,
              );
          }
          // Where the import was started from. Both must exist in this workspace; names are kept as they are now.
          let destination = null;
          if (input.destination?.listId || input.destination?.campaignId) {
            const listId = input.destination.listId ?? null;
            const campaignId = input.destination.campaignId ?? null;
            const listName = listId
              ? ((await namesById(tx, access.workspaceId, 'lead_lists', [listId])).get(listId) ?? null)
              : null;
            if (listId && listName === null)
              throw new AppError('list_not_found', 'That list no longer exists. Choose another list.', 422);
            const campaign = campaignId ? await getCampaign(tx, access.workspaceId, campaignId) : null;
            if (campaignId && !campaign)
              throw new AppError('campaign_not_found', 'That campaign does not exist in this workspace.', 422);
            destination = { listId, listName, campaignId, campaignName: campaign?.name ?? null };
          }
          const confirmed = await confirmImport(tx, boss, {
            workspaceId: access.workspaceId,
            importId: row.id,
            expectedVersion: input.mappingVersion,
            confirmedBy: access.userId,
            options: {
              sourceName,
              tags,
              policy,
              mappingTargets: MAPPING_TARGETS_VERSION,
              ...(destination ? { destination } : {}),
            },
          });
          if (confirmed.kind === 'not_found') throw importNotFound();
          if (confirmed.kind === 'stale') {
            throw new AppError(
              'mapping_changed',
              'The mapping changed after you reviewed it. Review the preview again.',
              409,
            );
          }
          if (confirmed.kind === 'locked') {
            throw new AppError(
              'import_closed',
              'This import was cancelled or failed. Upload the file again or retry it.',
              409,
            );
          }
          if (confirmed.kind === 'queued') {
            await recordActivity(tx, {
              workspaceId: access.workspaceId,
              actorUserId: access.userId,
              actorName: actor?.session.displayName ?? 'Member',
              action: 'import.confirmed',
              reason: activityReason.importConfirmed(row.rowCount),
              subjectType: 'import',
              subjectId: row.id,
              subjectLabel: row.fileName,
              correlationId: request.id,
            });
          }
          return { kind: confirmed.kind, detail: await detailView(tx, confirmed.row, config) };
        },
      );
      return reply.status(result.kind === 'queued' ? 202 : 200).send(result.detail);
    },
  );

  app.post<{ Params: ImportParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports/:importId/cancel`,
    {
      preHandler: tools.requireSession,
      schema: { params: importParams, response: { 200: json(importDetail), 409: errorSchema, ...errors } },
    },
    async (request) => {
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.import', async (tx, access) => {
        const result = await cancelImport(tx, { workspaceId: access.workspaceId, importId: request.params.importId });
        if (result.kind === 'not_found') throw importNotFound();
        if (result.kind === 'not_cancellable') {
          throw new AppError(
            'import_running',
            'This import has already started or finished, so it cannot be cancelled.',
            409,
          );
        }
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: actor?.session.displayName ?? 'Member',
          action: 'import.cancelled',
          reason: activityReason.importCancelled(),
          subjectType: 'import',
          subjectId: result.row.id,
          subjectLabel: result.row.fileName,
          correlationId: request.id,
        });
        return detailView(tx, result.row, config);
      });
    },
  );

  app.post<{ Params: ImportParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports/:importId/retry`,
    {
      preHandler: tools.requireSession,
      schema: { params: importParams, response: { 202: json(importDetail), 409: errorSchema, ...errors } },
    },
    async (request, reply) => {
      const actor = request.auth;
      const detail = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'leads.import',
        async (tx, access) => {
          const result = await retryImport(tx, boss, {
            workspaceId: access.workspaceId,
            importId: request.params.importId,
            stalledAfterSeconds: config.IMPORT_STALLED_MINUTES * 60,
          });
          if (result.kind === 'not_found') throw importNotFound();
          if (result.kind === 'not_retryable') {
            throw new AppError('import_not_retryable', 'Only a failed or stuck import can be started again.', 409);
          }
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Member',
            action: 'import.retried',
            reason: activityReason.importRetried(),
            subjectType: 'import',
            subjectId: result.row.id,
            subjectLabel: result.row.fileName,
            correlationId: request.id,
          });
          return detailView(tx, result.row, config);
        },
      );
      return reply.status(202).send(detail);
    },
  );

  // Problem rows as CSV, in the file's own columns plus what went wrong, ready to fix and upload again.
  app.get<{ Params: ImportParams }>(
    `${API_PREFIX}/workspaces/:workspaceId/imports/:importId/problems.csv`,
    { preHandler: tools.requireSession, schema: { params: importParams } },
    async (request, reply) => {
      const csv = await tools.inWorkspace(request, request.params.workspaceId, 'leads.export', async (tx, access) => {
        const row = await getImport(tx, access.workspaceId, request.params.importId);
        if (!row) throw importNotFound();
        if (row.rowsPurgedAt) {
          throw new AppError('rows_purged', 'The rows of this import were removed after it finished.', 409);
        }
        let rows;
        let outcomes: Map<number, { outcome: RowOutcome; flags: RowFlag[]; problem: EmailProblem | null }>;
        if (row.status === 'completed') {
          rows = await loadStagedRows(tx, access.workspaceId, row.id, { onlyProblems: true });
          outcomes = new Map(
            rows.map((r) => [
              r.rowNumber,
              {
                outcome: (r.outcome ?? 'unreadable') as RowOutcome,
                flags: (r.flags ?? []) as RowFlag[],
                problem: r.problem as EmailProblem | null,
              },
            ]),
          );
        } else {
          const preview = await buildPreviewPlanRows(tx, row);
          rows = preview.rows;
          outcomes = preview.outcomes;
        }
        let out = CSV_BOM + csvLine(['Row', 'Line', 'Result', 'What to fix', ...row.headers]);
        for (const r of rows) {
          const o = outcomes.get(r.rowNumber);
          if (!o) continue;
          const message =
            o.problem !== null ? EMAIL_PROBLEM_TEXT[o.problem] : o.flags.map((f) => ROW_FLAG_TEXT[f]).join(' ');
          const cells = r.unreadable ? [r.values[0] ?? ''] : r.values.slice(0, row.headers.length);
          out += csvLine([r.rowNumber, r.line, ROW_OUTCOME_TEXT[o.outcome], message, ...cells]);
        }
        return { out, name: row.fileName };
      });
      const base =
        csv.name
          .replace(/\.[a-z0-9]+$/i, '')
          .replace(/[^\w.-]+/g, '_')
          .slice(0, 80) || 'import';
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${base}-problems.csv"`)
        .send(csv.out);
    },
  );
}

async function buildPreviewPlanRows(tx: Transaction, row: ImportRow) {
  const { plan } = await planFromStaged(tx, row, (row.options as { policy?: ConflictPolicy } | null)?.policy ?? {});
  const stored = await loadStagedRows(tx, row.workspaceId, row.id);
  const outcomes = new Map(
    plan.rows
      .filter((r) => ['invalid_email', 'missing_email', 'unreadable'].includes(r.outcome) || r.flags.length > 0)
      .map((r) => [r.rowNumber, { outcome: r.outcome, flags: r.flags, problem: r.problem }]),
  );
  return { rows: stored.filter((r) => outcomes.has(r.rowNumber)), outcomes };
}
