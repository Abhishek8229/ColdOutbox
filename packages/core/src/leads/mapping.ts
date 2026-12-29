import {
  IMPORT_TARGETS,
  MAX_CUSTOM_FIELDS,
  MAX_CUSTOM_LABEL,
  TARGETS,
  type ColumnTarget,
  type ImportTarget,
} from './fields.ts';
import { cleanLine, presentLine } from './text.ts';
import { classifySupplierResult } from './verification.ts';

/**
 * Column matching (1.27). Headings are compared after headerKey(), which
 * ignores case, separators and camelCase, so "First Name", "first_name" and
 * "firstName" all match. Suggestions carry a confidence. Anything below
 * "exact" is flagged for the person to check before importing.
 *
 * A column that matches no field is kept as Extra Information (a custom field
 * named after its heading). Leaving a column out is always the person's own,
 * explicit choice, so nothing in a file is dropped silently.
 */

export interface ColumnMapping {
  target: ColumnTarget;
  /** Label for a custom field. Required when target is "custom". */
  customLabel?: string;
}

/** "extra": no field matched, so the column is kept as Extra Information. */
export type Confidence = 'exact' | 'likely' | 'extra' | 'none';

export interface ColumnSuggestion extends ColumnMapping {
  confidence: Confidence;
  /** Plain explanation shown next to the suggestion. */
  reason: string;
}

/** "First_Name", "firstName", "FIRST-NAME " → "first name". */
export function headerKey(header: string): string {
  return cleanLine(header)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[_\-./\\:()[\]#*]+/g, ' ')
    .replace(/[^\p{L}\p{N} ]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const compact = (key: string) => key.replace(/ /g, '');

const EXACT = new Map<string, ImportTarget>();
const COMPACT = new Map<string, ImportTarget>();
for (const target of IMPORT_TARGETS) {
  for (const alias of TARGETS[target].aliases) {
    const key = headerKey(alias);
    if (!EXACT.has(key)) EXACT.set(key, target);
    if (!COMPACT.has(compact(key))) COMPACT.set(compact(key), target);
  }
}

function guess(header: string): { target: ImportTarget; confidence: 'exact' | 'likely' } | null {
  const key = headerKey(header);
  if (key === '') return null;
  // "Additional imported notes (2)": a long export splits them over numbered columns.
  if (/^additional imported notes \d+$/.test(key)) return { target: 'additionalNotes', confidence: 'exact' };
  const exact = EXACT.get(key);
  if (exact) return { target: exact, confidence: 'exact' };
  const loose = COMPACT.get(compact(key));
  if (loose) return { target: loose, confidence: 'likely' };
  // "Email (work)", "Primary Email Address": an email column that is not about status or dates.
  if (/\bemail\b|\be mail\b/.test(key) && !/status|verif|valid|date|sent|count|domain|opt|bounce/.test(key))
    return { target: 'email', confidence: 'likely' };
  return null;
}

/**
 * Columns called "Status" or "Outcome" usually hold outreach history, but some
 * suppliers use them for their email check ("Valid", "Catch-all"). When most
 * sampled values read as verification results, the column is the supplier's
 * claim, not history: reading "Invalid" as history would hold or block people
 * for the wrong reason.
 */
function looksLikeVerification(values: readonly string[]): boolean {
  const present = values.map((v) => presentLine(v)).filter((v): v is string => v !== null);
  if (present.length < 3) return false;
  const known = present.filter((v) => classifySupplierResult(v) !== 'unknown').length;
  return known / present.length >= 0.8;
}

/**
 * Columns of ColdOutbox's own lead export that it works out itself (checks, dates, source names).
 * Re-importing an export leaves them out, with that reason, instead of saving them as Extra Information.
 */
const COLDOUTBOX_COMPUTED = new Set(
  [
    'Sources',
    'Shared mailbox',
    'Temporary inbox',
    'Company domain check',
    'Domain result',
    'Domain checked at',
    'Added to ColdOutbox',
  ].map(headerKey),
);

/** The Extra Information label a heading becomes: tidied, at most 60 characters. */
export function extraLabelFor(header: string): string {
  return customFieldLabel(header) || 'Extra';
}

/** Make labels unique ignoring case: the second "Department" becomes "Department (2)". */
function uniqueLabels(labels: (string | null)[]): (string | null)[] {
  const seen = new Set<string>();
  return labels.map((label) => {
    if (label === null) return null;
    let candidate = label;
    for (let n = 2; seen.has(candidate.toLowerCase()); n += 1) {
      const suffix = ` (${String(n)})`;
      candidate = `${label.slice(0, MAX_CUSTOM_LABEL - suffix.length)}${suffix}`;
    }
    seen.add(candidate.toLowerCase());
    return candidate;
  });
}

/** Targets that several columns may fill; their values are joined, not chosen between. */
export const SHARED_TARGETS: ReadonlySet<ImportTarget> = new Set(['additionalNotes']);

/**
 * Suggest a destination for every column. Each target is suggested once: when
 * two columns look like the same field, the earlier exact match wins and the
 * other is kept as Extra Information with a reason, so neither value is lost
 * and no two columns are merged into one field. `samples` (optional rows) let
 * a "Status" column of verification results go to the supplier result.
 */
export function suggestMapping(
  headers: readonly string[],
  samples: readonly (readonly string[])[] = [],
): ColumnSuggestion[] {
  const guesses = headers.map((header, index) => {
    const g = guess(header);
    if (
      g &&
      (g.target === 'history.status' || g.target === 'history.outcome') &&
      looksLikeVerification(samples.map((row) => row[index] ?? ''))
    )
      return { target: 'supplierVerification' as const, confidence: 'likely' as const, statusLike: true };
    return g ? { ...g, statusLike: false } : null;
  });
  const taken = new Map<ImportTarget, number>();
  // Exact matches claim targets first, then likely ones, each in column order.
  for (const level of ['exact', 'likely'] as const) {
    guesses.forEach((g, index) => {
      if (g?.confidence === level && !taken.has(g.target)) taken.set(g.target, index);
    });
  }
  const extra = uniqueLabels(
    headers.map((header, index) => {
      const g = guesses[index];
      return !g || (!SHARED_TARGETS.has(g.target) && taken.get(g.target) !== index) ? extraLabelFor(header) : null;
    }),
  );
  return headers.map((header, index) => {
    const g = guesses[index];
    const label = extra[index] ?? extraLabelFor(header);
    if (!g && COLDOUTBOX_COMPUTED.has(headerKey(header))) {
      return {
        target: 'ignore',
        confidence: 'exact',
        reason: 'ColdOutbox works this out itself, so this column from a ColdOutbox export is not imported again.',
      };
    }
    if (!g) {
      return {
        target: 'custom',
        customLabel: label,
        confidence: 'extra',
        reason: 'No standard field matches.',
      };
    }
    if (!SHARED_TARGETS.has(g.target) && taken.get(g.target) !== index) {
      const winner = headers[taken.get(g.target) ?? 0] ?? '';
      return {
        target: 'custom',
        customLabel: label,
        confidence: 'extra',
        reason: `Also looks like ${TARGETS[g.target].label}, which "${winner}" already fills. Kept separately so neither value is lost.`,
      };
    }
    if (g.statusLike) {
      return {
        target: g.target,
        confidence: g.confidence,
        reason:
          'The values look like email check results (such as "Valid"), so this is the supplier result, not outreach history. Check the sample values.',
      };
    }
    return {
      target: g.target,
      confidence: g.confidence,
      reason:
        g.confidence === 'exact'
          ? `The heading matches ${TARGETS[g.target].label}.`
          : `The heading looks like ${TARGETS[g.target].label}. Check the sample values.`,
    };
  });
}

/**
 * Which set of import targets a confirmed import was mapped with. 2 added stage and lists.
 * 3: unmatched columns default to Extra Information, so "Leave out" is always a person's choice.
 * Stored with each import's options so a later upload knows how to read its mapping.
 */
export const MAPPING_TARGETS_VERSION = 3;

/** Targets added after mappings were first remembered (S02 cleanup). */
const LATER_TARGETS: ReadonlySet<string> = new Set(['stage', 'lists']);

/**
 * A remembered mapping, brought up to date: a column it left out that is now an
 * exact match for a target added since (stage, lists) takes that target, unless
 * the mapping already uses it. Every other remembered choice is kept as it was.
 */
export function refreshRememberedMapping(
  remembered: readonly ColumnMapping[],
  headers: readonly string[],
): ColumnMapping[] {
  const suggestions = suggestMapping(headers);
  const used = new Set(remembered.map((m) => m.target));
  return remembered.map((m, i) => {
    const s = suggestions[i];
    if (m.target === 'ignore' && s && s.confidence === 'exact' && LATER_TARGETS.has(s.target) && !used.has(s.target)) {
      used.add(s.target);
      return { target: s.target };
    }
    return m;
  });
}

/**
 * Columns of a remembered mapping that need a person's decision. Before
 * version 3 an unmatched column was left out automatically, so a remembered
 * "Leave out" from then may be a default nobody chose, or a deliberate choice.
 * Neither is guessed: those columns are listed for review instead.
 */
export function ambiguousRememberedColumns(
  mapping: readonly ColumnMapping[],
  headers: readonly string[],
  rememberedVersion: number,
): number[] {
  if (rememberedVersion >= MAPPING_TARGETS_VERSION) return [];
  const suggestions = suggestMapping(headers);
  return mapping.flatMap((m, i) => (m.target === 'ignore' && suggestions[i]?.target !== 'ignore' ? [i] : []));
}

export interface MappingSummary {
  columns: number;
  /** Columns going to a standard lead field (name, company, title and so on). */
  standard: number;
  /** Source evidence and outreach history (ID, supplier result, Mailed, Status...). */
  history: number;
  extra: number;
  discarded: number;
}

/** What a mapping does with a file's columns, for the summary above the mapping table. */
export function summarizeMapping(mapping: readonly ColumnMapping[]): MappingSummary {
  const out: MappingSummary = { columns: mapping.length, standard: 0, history: 0, extra: 0, discarded: 0 };
  for (const m of mapping) {
    if (m.target === 'ignore') out.discarded += 1;
    else if (m.target === 'custom') out.extra += 1;
    else if (m.target === 'email' || ['person', 'company', 'context'].includes(TARGETS[m.target].group))
      out.standard += 1;
    else out.history += 1;
  }
  return out;
}

export type MappingProblem =
  | { code: 'wrong_length' }
  | { code: 'no_email' }
  | { code: 'target_twice'; target: ImportTarget; columns: number[] }
  | { code: 'custom_label_missing'; column: number }
  | { code: 'custom_label_twice'; label: string }
  | { code: 'too_many_custom' };

export const MAPPING_PROBLEM_TEXT: Record<MappingProblem['code'], string> = {
  wrong_length: 'The mapping does not match the columns in this file. Reload the page and try again.',
  no_email: 'Choose which column holds the email address.',
  target_twice: 'Two columns point to the same field. Choose a different field for one of them.',
  custom_label_missing: 'Give every Extra Information field a name.',
  custom_label_twice: 'Two Extra Information fields have the same name.',
  too_many_custom: `Keep at most ${String(MAX_CUSTOM_FIELDS)} Extra Information fields. Leave out the ones you do not need.`,
};

/** The label a custom field is stored under, tidied. */
export function customFieldLabel(label: string): string {
  return cleanLine(label).slice(0, MAX_CUSTOM_LABEL).trim();
}

export function validateMapping(mapping: readonly ColumnMapping[], columnCount: number): MappingProblem[] {
  const problems: MappingProblem[] = [];
  if (mapping.length !== columnCount) return [{ code: 'wrong_length' }];
  const byTarget = new Map<ImportTarget, number[]>();
  const labels = new Map<string, number>();
  let custom = 0;
  mapping.forEach((m, column) => {
    if (m.target === 'ignore') return;
    if (m.target === 'custom') {
      custom += 1;
      const label = customFieldLabel(m.customLabel ?? '');
      if (label === '') problems.push({ code: 'custom_label_missing', column });
      else {
        const key = label.toLowerCase();
        labels.set(key, (labels.get(key) ?? 0) + 1);
      }
      return;
    }
    byTarget.set(m.target, [...(byTarget.get(m.target) ?? []), column]);
  });
  if (!byTarget.has('email')) problems.push({ code: 'no_email' });
  for (const [target, columns] of byTarget) {
    if (columns.length > 1 && !SHARED_TARGETS.has(target)) problems.push({ code: 'target_twice', target, columns });
  }
  for (const [label, n] of labels) if (n > 1) problems.push({ code: 'custom_label_twice', label });
  if (custom > MAX_CUSTOM_FIELDS) problems.push({ code: 'too_many_custom' });
  return problems;
}
