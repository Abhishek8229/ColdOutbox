import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss } from 'pg-boss';
import { MAPPING_TARGETS_VERSION, refreshRememberedMapping, type ColumnMapping } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { LEAD_IMPORT_QUEUE, type LeadImportJobData } from './queue.ts';
import { importRows, imports, type ImportStatus } from './schema.ts';

/**
 * Import records and their staged rows. Callers run these inside
 * withDbContext() with the workspace set, after checking permission.
 */

export type ImportRow = typeof imports.$inferSelect;
export type StoredMapping = { target: string; customLabel?: string }[];

export interface NewImport {
  workspaceId: string;
  fileName: string;
  fileKind: 'csv' | 'xlsx';
  fileBytes: number;
  fileSha256: string;
  encoding: string | null;
  delimiter: string | null;
  sheetName: string | null;
  sheetNames: string[];
  notes: string[];
  headers: string[];
  blankRows: number;
  mapping: StoredMapping;
  createdBy: string;
  rows: { rowNumber: number; line: number; values: string[]; unreadable: boolean }[];
}

const STAGE_CHUNK = 2_000;

/** Store the import and every parsed row in the caller's transaction: all of it, or none. */
export async function createImport(tx: Transaction, input: NewImport): Promise<ImportRow> {
  const { rows, ...meta } = input;
  const [created] = await tx
    .insert(imports)
    .values({ ...meta, rowCount: rows.length })
    .returning();
  if (!created) throw new Error('The import was not stored.');
  for (let i = 0; i < rows.length; i += STAGE_CHUNK) {
    await tx.insert(importRows).values(
      rows.slice(i, i + STAGE_CHUNK).map((r) => ({
        workspaceId: input.workspaceId,
        importId: created.id,
        rowNumber: r.rowNumber,
        line: r.line,
        values: r.values,
        unreadable: r.unreadable,
      })),
    );
  }
  return created;
}

export async function getImport(tx: Transaction, workspaceId: string, importId: string): Promise<ImportRow | null> {
  const [row] = await tx
    .select()
    .from(imports)
    .where(and(eq(imports.workspaceId, workspaceId), eq(imports.id, importId)));
  return row ?? null;
}

export async function lockImport(tx: Transaction, workspaceId: string, importId: string): Promise<ImportRow | null> {
  const [row] = await tx
    .select()
    .from(imports)
    .where(and(eq(imports.workspaceId, workspaceId), eq(imports.id, importId)))
    .for('update');
  return row ?? null;
}

export async function listImports(tx: Transaction, workspaceId: string, limit = 100): Promise<ImportRow[]> {
  return tx
    .select()
    .from(imports)
    .where(eq(imports.workspaceId, workspaceId))
    .orderBy(desc(imports.createdAt), desc(imports.id))
    .limit(limit);
}

/** The latest earlier import of a file with the same SHA-256, to warn before importing it twice. */
export async function findSameFile(
  tx: Transaction,
  workspaceId: string,
  sha256: string,
  exceptId: string,
): Promise<ImportRow | null> {
  const [row] = await tx
    .select()
    .from(imports)
    .where(
      and(
        eq(imports.workspaceId, workspaceId),
        eq(imports.fileSha256, sha256),
        sql`${imports.id} <> ${exceptId}`,
        inArray(imports.status, ['uploaded', 'queued', 'running', 'completed']),
      ),
    )
    .orderBy(desc(imports.createdAt))
    .limit(1);
  return row ?? null;
}

/** The mapping of the latest finished import whose headings were exactly these, to suggest it again. */
export async function findRememberedMapping(
  tx: Transaction,
  workspaceId: string,
  headers: string[],
): Promise<{ mapping: StoredMapping; version: number } | null> {
  const [row] = await tx
    .select({ mapping: imports.mapping, options: imports.options })
    .from(imports)
    .where(
      and(
        eq(imports.workspaceId, workspaceId),
        eq(imports.status, 'completed'),
        sql`${imports.headers} = ${JSON.stringify(headers)}::jsonb`,
      ),
    )
    .orderBy(desc(imports.finishedAt))
    .limit(1);
  if (!row) return null;
  // Imports confirmed before stages and lists could be imported left those columns out because there was
  // nowhere to put them, not because a person chose to; their mappings take the newer suggestions.
  // Version 3 changed only the default for unmatched columns; which of them are ambiguous is decided by
  // ambiguousRememberedColumns(), never by changing the remembered choices here.
  const targets = (row.options as { mappingTargets?: number } | null)?.mappingTargets ?? 1;
  return {
    mapping: targets >= 2 ? row.mapping : refreshRememberedMapping(row.mapping as ColumnMapping[], headers),
    version: Math.min(targets, MAPPING_TARGETS_VERSION),
  };
}

export type MappingUpdate =
  | { kind: 'updated'; row: ImportRow }
  | { kind: 'stale'; row: ImportRow }
  | { kind: 'locked'; row: ImportRow }
  | { kind: 'not_found' };

/** Save a reviewed mapping. Only an uploaded import can change, and only from the version the person saw. */
export async function updateMapping(
  tx: Transaction,
  input: {
    workspaceId: string;
    importId: string;
    expectedVersion: number;
    mapping: StoredMapping;
    retainUnmapped: boolean;
  },
): Promise<MappingUpdate> {
  const row = await lockImport(tx, input.workspaceId, input.importId);
  if (!row) return { kind: 'not_found' };
  if (row.status !== 'uploaded') return { kind: 'locked', row };
  if (row.mappingVersion !== input.expectedVersion) return { kind: 'stale', row };
  const [updated] = await tx
    .update(imports)
    .set({
      mapping: input.mapping,
      retainUnmapped: input.retainUnmapped,
      mappingVersion: row.mappingVersion + 1,
      updatedAt: sql`now()`,
    })
    .where(eq(imports.id, row.id))
    .returning();
  return { kind: 'updated', row: updated ?? row };
}

export interface StagedImportRow {
  rowNumber: number;
  line: number;
  values: string[];
  unreadable: boolean;
  outcome: string | null;
  flags: string[] | null;
  problem: string | null;
  leadId: string | null;
}

export async function loadStagedRows(
  tx: Transaction,
  workspaceId: string,
  importId: string,
  options: { onlyProblems?: boolean } = {},
): Promise<StagedImportRow[]> {
  return tx
    .select({
      rowNumber: importRows.rowNumber,
      line: importRows.line,
      values: importRows.values,
      unreadable: importRows.unreadable,
      outcome: importRows.outcome,
      flags: importRows.flags,
      problem: importRows.problem,
      leadId: importRows.leadId,
    })
    .from(importRows)
    .where(
      and(
        eq(importRows.workspaceId, workspaceId),
        eq(importRows.importId, importId),
        options.onlyProblems
          ? sql`(${importRows.outcome} in ('invalid_email', 'missing_email', 'unreadable') or jsonb_array_length(coalesce(${importRows.flags}, '[]'::jsonb)) > 0)`
          : undefined,
      ),
    )
    .orderBy(asc(importRows.rowNumber));
}

export type ConfirmResult =
  | { kind: 'queued'; row: ImportRow }
  | { kind: 'already'; row: ImportRow }
  | { kind: 'stale'; row: ImportRow }
  | { kind: 'locked'; row: ImportRow }
  | { kind: 'not_found' };

/**
 * Move a reviewed import to the queue and create its job in the same
 * transaction. Confirming twice with the same mapping version returns the
 * existing state, so a double click cannot start two imports.
 */
export async function confirmImport(
  tx: Transaction,
  boss: PgBoss,
  input: {
    workspaceId: string;
    importId: string;
    expectedVersion: number;
    confirmedBy: string;
    options: Record<string, unknown>;
  },
): Promise<ConfirmResult> {
  const row = await lockImport(tx, input.workspaceId, input.importId);
  if (!row) return { kind: 'not_found' };
  if (row.mappingVersion !== input.expectedVersion) return { kind: 'stale', row };
  if (row.status === 'queued' || row.status === 'running' || row.status === 'completed')
    return { kind: 'already', row };
  if (row.status !== 'uploaded') return { kind: 'locked', row };
  const [updated] = await tx
    .update(imports)
    .set({
      status: 'queued',
      options: input.options,
      confirmedBy: input.confirmedBy,
      confirmedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(eq(imports.id, row.id))
    .returning();
  await enqueueImport(tx, boss, { workspaceId: input.workspaceId, importId: row.id });
  return { kind: 'queued', row: updated ?? row };
}

export async function enqueueImport(tx: Transaction, boss: PgBoss, data: LeadImportJobData): Promise<void> {
  const jobId = await boss.send(LEAD_IMPORT_QUEUE, data, { db: fromDrizzle(tx, sql) });
  if (!jobId) throw new Error('The import job was not created.');
}

/** Requeue a failed or stalled import. Nothing from a failed attempt is kept, so running it again is safe. */
export async function retryImport(
  tx: Transaction,
  boss: PgBoss,
  input: { workspaceId: string; importId: string; stalledAfterSeconds: number },
): Promise<{ kind: 'queued' | 'not_retryable'; row: ImportRow } | { kind: 'not_found' }> {
  const row = await lockImport(tx, input.workspaceId, input.importId);
  if (!row) return { kind: 'not_found' };
  const stalled =
    (row.status === 'running' || row.status === 'queued') &&
    Date.now() - (row.progressAt ?? row.startedAt ?? row.confirmedAt ?? row.updatedAt).getTime() >
      input.stalledAfterSeconds * 1000;
  if (row.status !== 'failed' && !stalled) return { kind: 'not_retryable', row };
  const [updated] = await tx
    .update(imports)
    .set({ status: 'queued', failureMessage: null, processedRows: 0, updatedAt: sql`now()` })
    .where(eq(imports.id, row.id))
    .returning();
  await enqueueImport(tx, boss, { workspaceId: input.workspaceId, importId: row.id });
  return { kind: 'queued', row: updated ?? row };
}

/** Cancel an import that has not started, and remove its staged rows. */
export async function cancelImport(
  tx: Transaction,
  input: { workspaceId: string; importId: string },
): Promise<{ kind: 'cancelled' | 'not_cancellable'; row: ImportRow } | { kind: 'not_found' }> {
  const row = await lockImport(tx, input.workspaceId, input.importId);
  if (!row) return { kind: 'not_found' };
  if (row.status === 'cancelled') return { kind: 'cancelled', row };
  if (row.status !== 'uploaded' && row.status !== 'failed') return { kind: 'not_cancellable', row };
  await tx
    .delete(importRows)
    .where(and(eq(importRows.workspaceId, input.workspaceId), eq(importRows.importId, row.id)));
  const [updated] = await tx
    .update(imports)
    .set({ status: 'cancelled', finishedAt: sql`now()`, rowsPurgedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(imports.id, row.id))
    .returning();
  return { kind: 'cancelled', row: updated ?? row };
}

// ---------------------------------------------------------------------------
// Worker side
// ---------------------------------------------------------------------------

export async function setImportStatus(
  tx: Transaction,
  input: {
    workspaceId: string;
    importId: string;
    status: ImportStatus;
    failureMessage?: string | null;
    summary?: Record<string, unknown>;
    processedRows?: number;
    started?: boolean;
    finished?: boolean;
    countAttempt?: boolean;
  },
): Promise<void> {
  await tx
    .update(imports)
    .set({
      status: input.status,
      updatedAt: sql`now()`,
      ...(input.failureMessage !== undefined ? { failureMessage: input.failureMessage } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.processedRows !== undefined ? { processedRows: input.processedRows, progressAt: sql`now()` } : {}),
      ...(input.started ? { startedAt: sql`now()`, progressAt: sql`now()` } : {}),
      ...(input.finished ? { finishedAt: sql`now()` } : {}),
      ...(input.countAttempt ? { attempts: sql`${imports.attempts} + 1` } : {}),
    })
    .where(and(eq(imports.workspaceId, input.workspaceId), eq(imports.id, input.importId)));
}

/** Record progress from a separate short transaction while the import's own transaction runs. */
export async function recordImportProgress(
  tx: Transaction,
  input: { workspaceId: string; importId: string; processedRows: number },
): Promise<void> {
  await tx
    .update(imports)
    .set({ processedRows: input.processedRows, progressAt: sql`now()` })
    .where(
      and(eq(imports.workspaceId, input.workspaceId), eq(imports.id, input.importId), eq(imports.status, 'running')),
    );
}

/** Remove staged rows of imports that finished more than `hours` ago. Returns how many imports were purged. */
export async function purgeFinishedImportRows(tx: Transaction, workspaceId: string, hours: number): Promise<number> {
  const due = await tx
    .select({ id: imports.id })
    .from(imports)
    .where(
      and(
        eq(imports.workspaceId, workspaceId),
        isNotNull(imports.finishedAt),
        sql`${imports.rowsPurgedAt} is null`,
        sql`${imports.finishedAt} < now() - make_interval(hours => ${hours})`,
      ),
    );
  for (const { id } of due) {
    await tx.delete(importRows).where(and(eq(importRows.workspaceId, workspaceId), eq(importRows.importId, id)));
    await tx
      .update(imports)
      .set({ rowsPurgedAt: sql`now()` })
      .where(eq(imports.id, id));
  }
  return due.length;
}

/**
 * Enforce the 24-hour retention without waiting for another upload: remove the staged rows of finished imports,
 * and cancel uploads never confirmed within that time (their rows go too). Saved leads are not touched.
 */
export async function purgeStaleImports(tx: Transaction, workspaceId: string, hours = 24): Promise<number> {
  const abandoned = await tx
    .select({ id: imports.id })
    .from(imports)
    .where(
      and(
        eq(imports.workspaceId, workspaceId),
        eq(imports.status, 'uploaded'),
        sql`${imports.updatedAt} < now() - make_interval(hours => ${hours})`,
      ),
    )
    .for('update', { skipLocked: true });
  for (const { id } of abandoned) {
    await tx.delete(importRows).where(and(eq(importRows.workspaceId, workspaceId), eq(importRows.importId, id)));
    await tx
      .update(imports)
      .set({ status: 'cancelled', finishedAt: sql`now()`, rowsPurgedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(imports.workspaceId, workspaceId), eq(imports.id, id)));
  }
  return abandoned.length + (await purgeFinishedImportRows(tx, workspaceId, hours));
}
