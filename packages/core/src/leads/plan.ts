import type { EmailProblem } from './email.ts';
import type { ColumnMapping } from './mapping.ts';
import { applyMerge, planMerge, recordFromCandidate, type ConflictPolicy, type LeadRecord } from './merge.ts';
import { priorIsRefusal, priorNeedsReview } from './history.ts';
import { NOTE_NOT_APPENDED_LABEL, keepPreservedNote } from './preserved-notes.ts';
import { assessQuality } from './quality.ts';
import { readRow, type LeadCandidate } from './rows.ts';
import { nameKey } from './text.ts';

/**
 * The import plan: what every row of a file would do to the workspace's
 * leads. The preview and the worker run this same function, so what a person
 * reviews is what the import does (apart from changes made in between, which
 * the worker sees because it plans again inside its own transaction).
 *
 * Nothing is dropped silently. Every row ends with an outcome, and rows that
 * cannot become a lead (no address, an invalid address, an unreadable line)
 * stay in the import's problem report for download and correction.
 */

export const ROW_OUTCOMES = [
  'created',
  'updated',
  'unchanged',
  'repeat',
  'invalid_email',
  'missing_email',
  'unreadable',
] as const;
export type RowOutcome = (typeof ROW_OUTCOMES)[number];

export const ROW_OUTCOME_TEXT: Record<RowOutcome, string> = {
  created: 'New lead',
  updated: 'Added details to an existing lead',
  unchanged: 'Already in ColdOutbox, nothing new',
  repeat: 'Repeats an earlier row in this file, combined with it',
  invalid_email: 'Not imported: the email address is not valid',
  missing_email: 'Not imported: no email address',
  unreadable: 'Not imported: the row could not be read',
};

export const ROW_FLAGS = [
  'suppressed',
  'prior_refusal',
  'prior_contact',
  'conflict',
  'possible_duplicate',
  'archived_lead',
  'archived_in_source',
  'shared',
  'disposable',
  'company_mismatch',
  'personal_address',
  'supplier_invalid',
  'truncated',
  'priority_unrecognised',
  'history_unclear',
  'short_row',
  'long_row',
  'too_many_tags',
  'name_too_long',
  'repeat_conflict',
  'extra_too_large',
  'extra_limit',
  'notes_not_appended',
  'deleted_lead',
] as const;
export type RowFlag = (typeof ROW_FLAGS)[number];

export const ROW_FLAG_TEXT: Record<RowFlag, string> = {
  suppressed: 'Address is on the do-not-contact list. It stays blocked.',
  prior_refusal: 'The file records a refusal. The address goes on the do-not-contact list.',
  prior_contact: 'The file records earlier outreach. The lead is held for review.',
  conflict: 'Some values differ from the existing lead.',
  possible_duplicate: 'Same LinkedIn profile as a lead with a different address.',
  archived_lead: 'Matches an archived lead. It stays archived.',
  archived_in_source: 'Archived in the source file. Imported as archived.',
  shared: 'Shared mailbox such as careers@. Check who reads it.',
  disposable: 'Temporary-inbox service.',
  company_mismatch: 'Email domain differs from the company domain.',
  personal_address: 'Address at a public mail service.',
  supplier_invalid: 'The supplier reported this address as invalid.',
  truncated:
    'A value is longer than ColdOutbox keeps and will be shortened. The preview lists which fields. A shortened note is also kept whole under Additional imported notes.',
  priority_unrecognised:
    'Priority value not recognised. The priority stays unset; the value is kept as written with the source record.',
  history_unclear: 'Outreach history could not be read clearly. Held for review.',
  short_row: 'The row has fewer values than the header.',
  long_row: 'The row has more values than the header. Extra values were left out.',
  too_many_tags: 'More than 50 tags. The rest were left out.',
  name_too_long: 'A stage name over 40 characters or a list name over 80 was left out.',
  repeat_conflict:
    'Repeats an earlier row with different values. The earlier row’s values are kept; the preview lists the differences.',
  extra_too_large: 'This row’s Extra Information is over 100,000 characters. The fields beyond that are left out.',
  extra_limit:
    'The lead already has the most Extra Information it can hold (100 fields or 100,000 characters). Some new fields are left out.',
  notes_not_appended:
    'Notes not appended: together they would pass 10,000 characters. The lead’s notes are unchanged; the new note is kept under Additional imported notes. Shorten the notes, then import again to append it.',
  deleted_lead:
    'This address belongs to a lead in the Recycle Bin. Nothing is changed or added; restore the lead first to import into it.',
};

export interface StagedRow {
  rowNumber: number;
  values: readonly string[];
  /** Set when the file reader could not split this line into values. */
  unreadable?: boolean;
}

export interface ExistingLead {
  id: string;
  key: string;
  record: LeadRecord;
  archived: boolean;
  /** In the Recycle Bin: an import never changes it and never adds it anywhere. */
  deleted: boolean;
  /** Name keys of the tags the lead already has. */
  tagKeys: ReadonlySet<string>;
  /** The lead's stage now, or null. */
  stage: { key: string; name: string } | null;
  /** Name keys of the lists the lead is on. */
  listKeys: ReadonlySet<string>;
}

export interface PlanLookup {
  /** Leads in the workspace with the same address, by comparison key. */
  existing: ReadonlyMap<string, ExistingLead>;
  /** Comparison keys on the do-not-contact list. */
  suppressed: ReadonlySet<string>;
  /** LinkedIn key → comparison key of an existing lead with that profile. */
  linkedin: ReadonlyMap<string, string>;
  /** The workspace's stages and lists, name key → name, to tell which names an import would create. */
  stages: ReadonlyMap<string, string>;
  lists: ReadonlyMap<string, string>;
}

export interface PlannedRow {
  rowNumber: number;
  outcome: RowOutcome;
  flags: RowFlag[];
  problem: EmailProblem | null;
  key: string | null;
  candidate: LeadCandidate | null;
}

export interface PlannedLead {
  key: string;
  /** Existing lead ID, or null for a lead this import creates. */
  existingId: string | null;
  email: string;
  domain: string;
  localPart: string;
  record: LeadRecord;
  original: LeadRecord | null;
  changed: boolean;
  archived: boolean;
  /** An existing lead in the Recycle Bin: nothing is written to it, only a recorded refusal is honoured. */
  deleted: boolean;
  tags: Set<string>;
  linkedinKey: string | null;
  refusal: boolean;
  /** Stage name to set on the lead, or null to leave its stage as it is. */
  stage: string | null;
  /** Lists to add the lead to, name key → name. Only lists it is not on yet. */
  lists: Map<string, string>;
}

export interface ConflictSummary {
  field: string;
  count: number;
  samples: { rowNumber: number; email: string; existing: string; incoming: string }[];
}

export interface PlanCounts {
  rows: number;
  created: number;
  updated: number;
  unchanged: number;
  repeat: number;
  invalid_email: number;
  missing_email: number;
  unreadable: number;
  /** Distinct leads this file touches (new plus existing). */
  leads: number;
  flags: Record<RowFlag, number>;
}

export interface ImportPlan {
  rows: PlannedRow[];
  leads: Map<string, PlannedLead>;
  counts: PlanCounts;
  conflicts: ConflictSummary[];
  /** Differences between repeated rows of this file. The earlier row's values are kept; nothing is asked. */
  repeatConflicts: ConflictSummary[];
  /**
   * Fields shortened to ColdOutbox's limits, and Extra Information left out or notes not appended at a lead's
   * limit, with row counts.
   */
  shortened: { field: string; count: number }[];
  skipped: { field: string; count: number }[];
  /** Stage and list names in the file that the workspace does not have; the import creates them. */
  newStages: string[];
  newLists: string[];
}

export interface PlanOptions {
  headers: readonly string[];
  mapping: readonly ColumnMapping[];
  retainUnmapped: boolean;
  policy: ConflictPolicy;
}

const SAMPLES = 5;

export function emptyCounts(): PlanCounts {
  return {
    rows: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    repeat: 0,
    invalid_email: 0,
    missing_email: 0,
    unreadable: 0,
    leads: 0,
    flags: Object.fromEntries(ROW_FLAGS.map((f) => [f, 0])) as Record<RowFlag, number>,
  };
}

/** Read every staged row, without looking at existing leads. Used to know which keys to look up. */
export function readStagedRows(rows: readonly StagedRow[], options: PlanOptions): (LeadCandidate | null)[] {
  return rows.map((row) =>
    row.unreadable
      ? null
      : readRow(row.values, options.headers, options.mapping, { retainUnmapped: options.retainUnmapped }),
  );
}

export function planImport(
  rows: readonly StagedRow[],
  candidates: readonly (LeadCandidate | null)[],
  lookup: PlanLookup,
  options: PlanOptions,
): ImportPlan {
  const counts = emptyCounts();
  const leads = new Map<string, PlannedLead>();
  const conflicts = new Map<string, ConflictSummary>();
  const repeatConflicts = new Map<string, ConflictSummary>();
  const shortened = new Map<string, number>();
  const skipped = new Map<string, number>();
  const planned: PlannedRow[] = [];
  const linkedinSeen = new Map<string, string>(lookup.linkedin);
  const note = (
    into: Map<string, ConflictSummary>,
    field: string,
    sample: { rowNumber: number; email: string; existing: string; incoming: string },
  ) => {
    const summary = into.get(field) ?? { field, count: 0, samples: [] };
    summary.count += 1;
    if (summary.samples.length < SAMPLES) summary.samples.push(sample);
    into.set(field, summary);
  };

  rows.forEach((row, index) => {
    counts.rows += 1;
    const candidate = candidates[index] ?? null;
    if (!candidate) {
      counts.unreadable += 1;
      planned.push({ rowNumber: row.rowNumber, outcome: 'unreadable', flags: [], problem: null, key: null, candidate });
      return;
    }
    const flags = new Set<RowFlag>();
    for (const w of candidate.warnings) {
      if (w.startsWith('truncated:')) {
        flags.add('truncated');
        const field = w.slice('truncated:'.length);
        shortened.set(field, (shortened.get(field) ?? 0) + 1);
      } else flags.add(w as RowFlag);
    }
    if (!candidate.email.ok) {
      const outcome: RowOutcome = candidate.email.problem === 'missing' ? 'missing_email' : 'invalid_email';
      counts[outcome] += 1;
      for (const f of flags) counts.flags[f] += 1;
      planned.push({
        rowNumber: row.rowNumber,
        outcome,
        flags: [...flags],
        problem: candidate.email.problem,
        key: null,
        candidate,
      });
      return;
    }

    const { key, email, domain, localPart } = candidate.email;
    const quality = assessQuality({
      localPart,
      emailDomain: domain,
      companyDomain: candidate.values.companyDomain ?? null,
      website: candidate.values.website ?? null,
    });
    if (quality.shared) flags.add('shared');
    if (quality.disposable) flags.add('disposable');
    if (quality.companyMatch === 'mismatch') flags.add('company_mismatch');
    if (quality.companyMatch === 'personal') flags.add('personal_address');
    if (candidate.evidence.supplierClass === 'invalid') flags.add('supplier_invalid');
    if (lookup.suppressed.has(key)) flags.add('suppressed');
    if (priorIsRefusal(candidate.prior.state)) flags.add('prior_refusal');
    else if (priorNeedsReview(candidate.prior.state)) flags.add('prior_contact');
    if (candidate.linkedinKey) {
      const owner = linkedinSeen.get(candidate.linkedinKey);
      if (owner && owner !== key) flags.add('possible_duplicate');
      else if (!owner) linkedinSeen.set(candidate.linkedinKey, key);
    }
    const countSkipped = (fields: readonly string[]) => {
      if (fields.length === 0) return;
      flags.add('extra_limit');
      for (const f of fields) skipped.set(f, (skipped.get(f) ?? 0) + 1);
    };

    // A note that does not fit stays with this row's source record, which outlives the staged file.
    let kept = candidate;
    const keepNote = (value: string | null) => {
      if (value === null) return;
      flags.add('notes_not_appended');
      skipped.set('notes', (skipped.get('notes') ?? 0) + 1);
      // A shortened note is already retained whole (readRow); its cut copy is not kept again.
      if (candidate.warnings.includes('truncated:notes')) return;
      kept = { ...candidate, retained: keepPreservedNote(candidate.retained, NOTE_NOT_APPENDED_LABEL, value) };
    };

    let outcome: RowOutcome;
    const seen = leads.get(key);
    if (seen?.deleted) {
      // The same Recycle Bin address again: still nothing is written, only a refusal counts.
      seen.refusal ||= priorIsRefusal(candidate.prior.state);
      flags.add('deleted_lead');
      outcome = 'unchanged';
    } else if (seen) {
      // A repeat inside this file: combine, keeping the earlier row's values when they differ,
      // and report every difference so no value disappears unseen.
      const merge = planMerge(seen.record, candidate, {});
      for (const c of merge.conflicts) {
        flags.add('repeat_conflict');
        note(repeatConflicts, c.field, { rowNumber: row.rowNumber, email, existing: c.existing, incoming: c.incoming });
      }
      countSkipped(merge.skipped);
      keepNote(merge.notesNotAppended);
      seen.record = applyMerge(seen.record, merge);
      seen.changed ||= merge.changed;
      for (const t of candidate.tags) seen.tags.add(t);
      seen.refusal ||= priorIsRefusal(candidate.prior.state);
      // A repeat keeps the earlier row's stage; lists only grow.
      const existingLead = lookup.existing.get(key);
      if (candidate.stageName && seen.stage === null && !existingLead?.stage) seen.stage = candidate.stageName;
      for (const name of candidate.listNames) {
        const k = nameKey(name);
        if (!existingLead?.listKeys.has(k) && !seen.lists.has(k)) seen.lists.set(k, name);
      }
      outcome = 'repeat';
    } else {
      const existing = lookup.existing.get(key);
      if (existing?.deleted) {
        // A lead in the Recycle Bin is never changed, re-listed or duplicated by an import. A refusal
        // in the file still reaches the do-not-contact list: protections never wait for a restore.
        flags.add('deleted_lead');
        leads.set(key, {
          key,
          existingId: existing.id,
          email,
          domain,
          localPart,
          record: existing.record,
          original: existing.record,
          changed: false,
          archived: existing.archived,
          deleted: true,
          tags: new Set(),
          linkedinKey: null,
          refusal: priorIsRefusal(candidate.prior.state),
          stage: null,
          lists: new Map(),
        });
        outcome = 'unchanged';
      } else if (existing) {
        const merge = planMerge(existing.record, candidate, options.policy);
        for (const c of merge.conflicts) {
          flags.add('conflict');
          note(conflicts, c.field, { rowNumber: row.rowNumber, email, existing: c.existing, incoming: c.incoming });
        }
        countSkipped(merge.skipped);
        keepNote(merge.notesNotAppended);
        if (existing.archived) flags.add('archived_lead');
        // Stage: one per lead. An empty stage is filled; a different one is a conflict like any field.
        let stage: string | null = null;
        if (candidate.stageName) {
          const incomingKey = nameKey(candidate.stageName);
          if (!existing.stage) stage = candidate.stageName;
          else if (existing.stage.key !== incomingKey) {
            const resolution = options.policy.stage ?? 'keep';
            flags.add('conflict');
            note(conflicts, 'stage', {
              rowNumber: row.rowNumber,
              email,
              existing: existing.stage.name,
              incoming: candidate.stageName,
            });
            if (resolution === 'replace') stage = candidate.stageName;
          }
        }
        const lists = new Map<string, string>();
        for (const name of candidate.listNames) {
          const k = nameKey(name);
          if (!existing.listKeys.has(k)) lists.set(k, name);
        }
        leads.set(key, {
          key,
          existingId: existing.id,
          email,
          domain,
          localPart,
          record: applyMerge(existing.record, merge),
          original: existing.record,
          changed: merge.changed,
          archived: existing.archived,
          deleted: false,
          tags: new Set(candidate.tags),
          linkedinKey: candidate.linkedinKey,
          refusal: priorIsRefusal(candidate.prior.state),
          stage,
          lists,
        });
        const newTags = candidate.tags.some((t) => !existing.tagKeys.has(nameKey(t)));
        outcome = merge.changed || newTags || stage !== null || lists.size > 0 ? 'updated' : 'unchanged';
      } else {
        if (candidate.prior.archived) flags.add('archived_in_source');
        leads.set(key, {
          key,
          existingId: null,
          email,
          domain,
          localPart,
          record: recordFromCandidate(candidate),
          original: null,
          changed: true,
          archived: candidate.prior.archived,
          deleted: false,
          tags: new Set(candidate.tags),
          linkedinKey: candidate.linkedinKey,
          refusal: priorIsRefusal(candidate.prior.state),
          stage: candidate.stageName,
          lists: new Map(candidate.listNames.map((name) => [nameKey(name), name])),
        });
        outcome = 'created';
      }
    }
    counts[outcome] += 1;
    for (const f of flags) counts.flags[f] += 1;
    planned.push({ rowNumber: row.rowNumber, outcome, flags: [...flags], problem: null, key, candidate: kept });
  });

  counts.leads = leads.size;
  const newStages = new Map<string, string>();
  const newLists = new Map<string, string>();
  for (const lead of leads.values()) {
    if (lead.stage && !lookup.stages.has(nameKey(lead.stage))) newStages.set(nameKey(lead.stage), lead.stage);
    for (const [k, name] of lead.lists) if (!lookup.lists.has(k)) newLists.set(k, name);
  }
  const byCount = (a: ConflictSummary, b: ConflictSummary) => b.count - a.count || a.field.localeCompare(b.field);
  const tally = (m: Map<string, number>) =>
    [...m.entries()]
      .map(([field, count]) => ({ field, count }))
      .sort((a, b) => b.count - a.count || a.field.localeCompare(b.field));
  return {
    rows: planned,
    leads,
    counts,
    newStages: [...newStages.values()].sort((a, b) => a.localeCompare(b)),
    newLists: [...newLists.values()].sort((a, b) => a.localeCompare(b)),
    conflicts: [...conflicts.values()].sort(byCount),
    repeatConflicts: [...repeatConflicts.values()].sort(byCount),
    shortened: tally(shortened),
    skipped: tally(skipped),
  };
}

/** Comparison keys and LinkedIn keys a set of candidates needs looked up. */
export function lookupKeys(candidates: readonly (LeadCandidate | null)[]): { keys: string[]; linkedin: string[] } {
  const keys = new Set<string>();
  const linkedin = new Set<string>();
  for (const c of candidates) {
    if (c?.email.ok) keys.add(c.email.key);
    if (c?.linkedinKey) linkedin.add(c.linkedinKey);
  }
  return { keys: [...keys], linkedin: [...linkedin] };
}

/** One file may add at most this many stages and lists; more is almost always a mismatched column. */
export const MAX_NEW_STAGES = 20;
export const MAX_NEW_LISTS = 100;

/** A plain reason when a plan would create more stages or lists than allowed, else null. */
export function tooManyNewNames(plan: ImportPlan): string | null {
  if (plan.newStages.length > MAX_NEW_STAGES)
    return `This file names ${String(plan.newStages.length)} stages you do not have. One import can add at most ${String(MAX_NEW_STAGES)}. Check the Stage column, or set it to Leave out.`;
  if (plan.newLists.length > MAX_NEW_LISTS)
    return `This file names ${String(plan.newLists.length)} lists you do not have. One import can add at most ${String(MAX_NEW_LISTS)}. Check the Lists column, or set it to Leave out.`;
  return null;
}
