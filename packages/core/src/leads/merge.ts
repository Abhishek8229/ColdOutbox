import {
  LEAD_TEXT_FIELDS,
  MAX_CUSTOM_FIELDS,
  MAX_CUSTOM_TOTAL,
  TARGETS,
  customFieldsSize,
  type LeadTextField,
  type Priority,
} from './fields.ts';
import { mergePriorOutreach, type PriorOutreach } from './history.ts';
import type { LeadCandidate } from './rows.ts';
import { nameKey, sameFact, truncate } from './text.ts';

/**
 * How an incoming row combines with a lead that already has the same address.
 *
 * - A blank incoming cell never erases anything.
 * - An empty field is filled.
 * - When both have a value and they differ, that is a conflict. The default
 *   keeps the existing value; a person can choose, per field, to use the
 *   file's value instead. Either way the conflict is reported.
 * - Notes are never replaced or cut: a different note is appended whole, or, when it does not fit,
 *   not at all, and the plan says so.
 * - Tags, sources and custom fields only grow. History keeps the strongest
 *   state, so a refusal or an earlier send is never lost.
 */

export type MergeField = LeadTextField | 'priority' | 'custom';
export type FieldPolicy = 'keep' | 'replace';
/** Per-field choices for conflicts. "stage" is the lead's stage, handled by the planner. */
export type ConflictPolicy = Partial<Record<MergeField | 'stage', FieldPolicy>>;

export interface LeadRecord {
  values: Record<LeadTextField, string | null>;
  priority: Priority;
  custom: Record<string, string>;
  prior: PriorOutreach;
}

export interface Conflict {
  field: string;
  existing: string;
  incoming: string;
  /** What happened under the chosen policy. */
  resolution: FieldPolicy;
}

export interface MergePlan {
  values: Partial<Record<LeadTextField, string>>;
  priority: Priority | null;
  custom: Record<string, string> | null;
  prior: PriorOutreach | null;
  filled: string[];
  replaced: string[];
  conflicts: Conflict[];
  /** Extra Information fields not added because the lead's limit (100 fields, 100,000 characters) is reached. */
  skipped: string[];
  notesAppended: boolean;
  /** The incoming note that did not fit after the existing notes, or null. */
  notesNotAppended: string | null;
  changed: boolean;
}

const NOTES_MAX = TARGETS.notes.max;

export function planMerge(existing: LeadRecord, incoming: LeadCandidate, policy: ConflictPolicy = {}): MergePlan {
  const plan: MergePlan = {
    values: {},
    priority: null,
    custom: null,
    prior: null,
    filled: [],
    replaced: [],
    conflicts: [],
    skipped: [],
    notesAppended: false,
    notesNotAppended: null,
    changed: false,
  };

  for (const field of LEAD_TEXT_FIELDS) {
    const next = incoming.values[field];
    if (next === undefined) continue;
    const current = existing.values[field];
    if (current === null || current === '') {
      plan.values[field] = next;
      plan.filled.push(field);
      continue;
    }
    if (sameFact(current, next)) continue;
    if (field === 'notes') {
      if (current.includes(next)) continue;
      const joined = `${current}\n\n${next}`;
      if (truncate(joined, NOTES_MAX).truncated) plan.notesNotAppended = next;
      else {
        plan.values.notes = joined;
        plan.notesAppended = true;
      }
      continue;
    }
    const resolution = policy[field] ?? 'keep';
    plan.conflicts.push({ field, existing: current, incoming: next, resolution });
    if (resolution === 'replace') {
      plan.values[field] = next;
      plan.replaced.push(field);
    }
  }

  if (incoming.priority !== null && incoming.priority !== existing.priority) {
    if (existing.priority === 0) {
      plan.priority = incoming.priority;
      plan.filled.push('priority');
    } else {
      const resolution = policy.priority ?? 'keep';
      plan.conflicts.push({
        field: 'priority',
        existing: String(existing.priority),
        incoming: String(incoming.priority),
        resolution,
      });
      if (resolution === 'replace') {
        plan.priority = incoming.priority;
        plan.replaced.push('priority');
      }
    }
  }

  const custom = { ...existing.custom };
  let customChanged = false;
  // Labels match ignoring case and spacing, so "Company size" from one file and "company size" from
  // another are one field; the spelling the lead already has is kept. Different labels never merge.
  const byKey = new Map(Object.keys(custom).map((k) => [nameKey(k), k]));
  let count = Object.keys(custom).length;
  let size = customFieldsSize(custom);
  for (const [incomingLabel, value] of Object.entries(incoming.custom)) {
    const label = byKey.get(nameKey(incomingLabel)) ?? incomingLabel;
    const current = custom[label];
    if (current === undefined || current === '') {
      const grows = current === undefined;
      if (
        (grows && count + 1 > MAX_CUSTOM_FIELDS) ||
        size + (grows ? label.length : 0) + value.length > MAX_CUSTOM_TOTAL
      ) {
        plan.skipped.push(`custom:${label}`);
        continue;
      }
      if (grows) {
        count += 1;
        size += label.length;
        byKey.set(nameKey(label), label);
      }
      size += value.length;
      custom[label] = value;
      customChanged = true;
      plan.filled.push(`custom:${label}`);
    } else if (!sameFact(current, value)) {
      const resolution = policy.custom ?? 'keep';
      if (resolution === 'replace' && size - current.length + value.length > MAX_CUSTOM_TOTAL) {
        plan.skipped.push(`custom:${label}`);
        plan.conflicts.push({ field: `custom:${label}`, existing: current, incoming: value, resolution: 'keep' });
        continue;
      }
      plan.conflicts.push({ field: `custom:${label}`, existing: current, incoming: value, resolution });
      if (resolution === 'replace') {
        size += value.length - current.length;
        custom[label] = value;
        customChanged = true;
        plan.replaced.push(`custom:${label}`);
      }
    }
  }
  if (customChanged) plan.custom = custom;

  const prior = mergePriorOutreach(existing.prior, incoming.prior);
  if (JSON.stringify(prior) !== JSON.stringify(existing.prior)) plan.prior = prior;

  plan.changed =
    Object.keys(plan.values).length > 0 || plan.priority !== null || plan.custom !== null || plan.prior !== null;
  return plan;
}

/** The field values a brand-new lead starts with. */
export function emptyLeadValues(): Record<LeadTextField, string | null> {
  return Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, null])) as Record<LeadTextField, string | null>;
}

/** Apply a merge plan to a record (used for repeats inside one file, before anything is written). */
export function applyMerge(record: LeadRecord, plan: MergePlan): LeadRecord {
  return {
    values: { ...record.values, ...plan.values },
    priority: plan.priority ?? record.priority,
    custom: plan.custom ?? record.custom,
    prior: plan.prior ?? record.prior,
  };
}

export function recordFromCandidate(candidate: LeadCandidate): LeadRecord {
  return {
    values: { ...emptyLeadValues(), ...candidate.values },
    priority: candidate.priority ?? 0,
    custom: { ...candidate.custom },
    prior: candidate.prior,
  };
}
