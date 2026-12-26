import {
  EMAIL_PROBLEM_TEXT,
  MAPPING_PROBLEM_TEXT,
  ROW_FLAG_TEXT,
  ROW_OUTCOME_TEXT,
  TARGETS,
  lookupKeys,
  planImport,
  readStagedRows,
  tooManyNewNames,
  validateMapping,
  type ColumnMapping,
  type ConflictPolicy,
  type ImportPlan,
  type ImportTarget,
  type PlanOptions,
  type StagedRow,
} from '@coldoutbox/core';
import type { ImportPreview } from '@coldoutbox/contracts';
import { loadStagedRows, lookupForImport, type ImportRow, type Transaction } from '@coldoutbox/db';

/**
 * The preview runs the same planner as the worker, without locks or writes,
 * against the workspace as it is now.
 */

export function planOptionsFor(row: ImportRow, policy: ConflictPolicy = {}): PlanOptions {
  return {
    headers: row.headers,
    mapping: row.mapping as ColumnMapping[],
    retainUnmapped: row.retainUnmapped,
    policy,
  };
}

export function fieldLabel(field: string): string {
  if (field.startsWith('custom:')) return `Extra Information: ${field.slice(7)}`;
  return (
    (TARGETS as Record<string, { label: string } | undefined>)[field as ImportTarget]?.label ?? `Column "${field}"`
  );
}

const labelled = (items: readonly { field: string; count: number }[]) =>
  items.slice(0, 50).map((s) => ({ ...s, label: fieldLabel(s.field) }));

export async function planFromStaged(
  tx: Transaction,
  row: ImportRow,
  policy: ConflictPolicy,
): Promise<{ plan: ImportPlan; staged: StagedRow[]; lines: Map<number, number>; emails: Map<number, string> }> {
  const stored = await loadStagedRows(tx, row.workspaceId, row.id);
  const staged: StagedRow[] = stored.map((r) => ({
    rowNumber: r.rowNumber,
    values: r.values,
    unreadable: r.unreadable,
  }));
  const options = planOptionsFor(row, policy);
  const candidates = readStagedRows(staged, options);
  const keys = lookupKeys(candidates);
  const lookup = await lookupForImport(tx, row.workspaceId, keys.keys, keys.linkedin, { lock: false });
  const plan = planImport(staged, candidates, lookup, options);
  const emailColumn = options.mapping.findIndex((m) => m.target === 'email');
  return {
    plan,
    staged,
    lines: new Map(stored.map((r) => [r.rowNumber, r.line])),
    emails: new Map(stored.map((r) => [r.rowNumber, emailColumn >= 0 ? (r.values[emailColumn] ?? '') : ''])),
  };
}

const MAX_PROBLEM_ROWS = 100;

export async function buildPreview(
  tx: Transaction,
  row: ImportRow,
  policy: ConflictPolicy = {},
): Promise<ImportPreview> {
  const problems = validateMapping(row.mapping as ColumnMapping[], row.headers.length);
  if (problems.length > 0) {
    return {
      mappingVersion: row.mappingVersion,
      mappingProblems: problems.map((p) => ({ code: p.code, message: MAPPING_PROBLEM_TEXT[p.code] })),
      counts: null,
      shortened: [],
      skipped: [],
      repeatConflicts: [],
      conflicts: [],
      problemRows: [],
      sourceNames: [],
      newStages: [],
      newLists: [],
      newStageCount: 0,
      newListCount: 0,
    };
  }
  const { plan, lines, emails } = await planFromStaged(tx, row, policy);
  const tooMany = tooManyNewNames(plan);
  if (tooMany) {
    return {
      mappingVersion: row.mappingVersion,
      mappingProblems: [{ code: 'too_many_new_names', message: tooMany }],
      counts: null,
      shortened: [],
      skipped: [],
      repeatConflicts: [],
      conflicts: [],
      problemRows: [],
      sourceNames: [],
      newStages: plan.newStages.slice(0, 50),
      newLists: plan.newLists.slice(0, 50),
      newStageCount: plan.newStages.length,
      newListCount: plan.newLists.length,
    };
  }
  const notImported = plan.rows.filter((r) => ['invalid_email', 'missing_email', 'unreadable'].includes(r.outcome));
  const flagged = plan.rows.filter((r) => !notImported.includes(r) && r.flags.length > 0);
  const problemRows = [...notImported, ...flagged].slice(0, MAX_PROBLEM_ROWS).map((r) => ({
    rowNumber: r.rowNumber,
    line: lines.get(r.rowNumber) ?? r.rowNumber,
    outcome: r.outcome,
    flags: r.flags,
    email: (emails.get(r.rowNumber) ?? '').slice(0, 320),
    message:
      r.problem !== null
        ? EMAIL_PROBLEM_TEXT[r.problem]
        : r.outcome === 'unreadable'
          ? ROW_OUTCOME_TEXT.unreadable
          : r.flags.map((f) => ROW_FLAG_TEXT[f]).join(' '),
  }));
  const sourceCounts = new Map<string, number>();
  for (const r of plan.rows) {
    const name = r.candidate?.sourceName;
    if (name) sourceCounts.set(name, (sourceCounts.get(name) ?? 0) + 1);
  }
  return {
    mappingVersion: row.mappingVersion,
    mappingProblems: [],
    counts: plan.counts,
    shortened: labelled(plan.shortened),
    skipped: labelled(plan.skipped),
    repeatConflicts: plan.repeatConflicts.slice(0, 50).map((c) => ({ ...c, label: fieldLabel(c.field) })),
    conflicts: plan.conflicts.map((c) => ({ ...c, label: fieldLabel(c.field) })),
    problemRows,
    sourceNames: [...sourceCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([name]) => name),
    newStages: plan.newStages.slice(0, 50),
    newLists: plan.newLists.slice(0, 50),
    newStageCount: plan.newStages.length,
    newListCount: plan.newLists.length,
  };
}
