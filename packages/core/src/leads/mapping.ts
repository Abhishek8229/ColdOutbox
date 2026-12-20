import {
  IMPORT_TARGETS,
  MAX_CUSTOM_FIELDS,
  MAX_CUSTOM_LABEL,
  TARGETS,
  type ColumnTarget,
  type ImportTarget,
} from './fields.ts';
import { cleanLine } from './text.ts';

/**
 * Column matching (1.27). Headings are compared after headerKey(), which
 * ignores case, separators and camelCase, so "First Name", "first_name" and
 * "firstName" all match. Suggestions carry a confidence. Anything below
 * "exact" is flagged for the person to check before importing.
 */

export interface ColumnMapping {
  target: ColumnTarget;
  /** Label for a custom field. Required when target is "custom". */
  customLabel?: string;
}

export type Confidence = 'exact' | 'likely' | 'none';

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

function guess(header: string): { target: ImportTarget; confidence: Confidence } | null {
  const key = headerKey(header);
  if (key === '') return null;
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
 * Suggest a destination for every column. Each target is suggested once: when
 * two columns look like the same field, the earlier exact match wins and the
 * other is left out with a reason.
 */
export function suggestMapping(headers: readonly string[]): ColumnSuggestion[] {
  const guesses = headers.map(guess);
  const taken = new Map<ImportTarget, number>();
  // Exact matches claim targets first, then likely ones, each in column order.
  for (const level of ['exact', 'likely'] as const) {
    guesses.forEach((g, index) => {
      if (g?.confidence === level && !taken.has(g.target)) taken.set(g.target, index);
    });
  }
  return headers.map((header, index) => {
    const g = guesses[index];
    if (!g) {
      return {
        target: 'ignore',
        confidence: 'none',
        reason: 'No matching field. Choose one, keep it as a custom field, or leave it out.',
      };
    }
    if (taken.get(g.target) !== index) {
      const winner = headers[taken.get(g.target) ?? 0] ?? '';
      return {
        target: 'ignore',
        confidence: 'none',
        reason: `Also looks like ${TARGETS[g.target].label}, which is already taken by "${winner}".`,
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
 * Stored with each import's options so a later upload knows how to read its mapping.
 */
export const MAPPING_TARGETS_VERSION = 2;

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
  custom_label_missing: 'Give every custom field a name.',
  custom_label_twice: 'Two custom fields have the same name.',
  too_many_custom: `Keep at most ${String(MAX_CUSTOM_FIELDS)} custom fields.`,
};

/** The label a custom field is stored under, tidied. */
export function customFieldLabel(label: string): string {
  return cleanLine(label).slice(0, MAX_CUSTOM_LABEL);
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
    if (columns.length > 1) problems.push({ code: 'target_twice', target, columns });
  }
  for (const [label, n] of labels) if (n > 1) problems.push({ code: 'custom_label_twice', label });
  if (custom > MAX_CUSTOM_FIELDS) problems.push({ code: 'too_many_custom' });
  return problems;
}
