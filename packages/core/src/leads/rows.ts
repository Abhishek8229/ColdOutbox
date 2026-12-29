import {
  LEAD_TEXT_FIELDS,
  MAX_CUSTOM_TOTAL,
  MAX_CUSTOM_VALUE,
  MAX_LIST_NAME,
  MAX_LISTS_PER_LEAD,
  MAX_STAGE_NAME,
  MAX_TAG_LENGTH,
  MAX_TAGS_PER_LEAD,
  TARGETS,
  parsePriority,
  type HistoryTarget,
  type LeadTextField,
  type Priority,
} from './fields.ts';
import { hostFromInput } from './host.ts';
import { parseEmail, type ParsedEmail } from './email.ts';
import { readPriorOutreach, type PriorOutreach } from './history.ts';
import { customFieldLabel, headerKey, type ColumnMapping } from './mapping.ts';
import { ADDITIONAL_NOTE_LABEL, FULL_NOTE_LABEL, keepPreservedNote, splitAdditionalNotes } from './preserved-notes.ts';
import { cleanLine, nameKey, presentLine, presentText, truncate, unguardCell } from './text.ts';
import { classifySupplierResult, parseDateOnly, type SupplierClass } from './verification.ts';

/**
 * One spreadsheet row read through a column mapping. The result holds only
 * cleaned values that are present: a blank cell is "unknown", never an
 * instruction to erase what a lead already has.
 */

export type RowWarning =
  | `truncated:${string}`
  | 'priority_unrecognised'
  | 'history_unclear'
  | 'too_many_tags'
  | 'extra_too_large'
  | 'short_row'
  | 'long_row'
  | 'name_too_long';

export interface SourceEvidence {
  sourceRecordId: string | null;
  supplierLabel: string | null;
  supplierClass: SupplierClass;
  /** Only a date the supplier gave. An import date is never a check date (1.24). */
  supplierCheckedOn: string | null;
  originalCreatedAt: string | null;
  originalUpdatedAt: string | null;
}

export interface LeadCandidate {
  email: ParsedEmail;
  values: Partial<Record<LeadTextField, string>>;
  priority: Priority | null;
  tags: string[];
  /** The stage named in the file, matched to the workspace's stages by name; null when blank. */
  stageName: string | null;
  /** Lists named in the file. A lead is added to them; an import never removes a lead from a list. */
  listNames: string[];
  sourceName: string | null;
  evidence: SourceEvidence;
  /** History columns exactly as written (cleaned), for the source record. */
  history: Partial<Record<HistoryTarget, string>>;
  prior: PriorOutreach;
  custom: Record<string, string>;
  /** A priority value that is not high, medium or low, exactly as written. Kept with the source record. */
  priorityRaw: string | null;
  /** Unmapped columns kept with the source row when the person asked for it. */
  retained: Record<string, string>;
  linkedinKey: string | null;
  warnings: RowWarning[];
}

/** linkedin.com/in/some-person, lowercased, or null when the value is not a LinkedIn profile or page address. */
export function linkedinKey(value: string | null | undefined): string | null {
  const raw = presentLine(value);
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const kind = parts[0]?.toLowerCase();
  const slug = parts[1];
  if (!slug || !kind || !['in', 'pub', 'company', 'school'].includes(kind)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(slug);
  } catch {
    decoded = slug;
  }
  return `linkedin.com/${kind}/${decoded.toLowerCase()}`;
}

/**
 * List names from one cell. ColdOutbox's export joins them with "; ", so only
 * semicolons, vertical bars and line breaks separate them (a comma can be part
 * of a list name). Names that differ only in case or spacing are one list.
 */
export function splitLists(value: string | null | undefined): { lists: string[]; dropped: boolean } {
  const raw = presentText(value);
  if (!raw) return { lists: [], dropped: false };
  const seen = new Map<string, string>();
  let dropped = false;
  for (const part of raw.split(/[;|\n]+/)) {
    const name = cleanLine(part);
    if (name === '') continue;
    if (name.length > MAX_LIST_NAME) {
      dropped = true;
      continue;
    }
    if (!seen.has(nameKey(name))) seen.set(nameKey(name), name);
  }
  const lists = [...seen.values()];
  return { lists: lists.slice(0, MAX_LISTS_PER_LEAD), dropped: dropped || lists.length > MAX_LISTS_PER_LEAD };
}

export function splitTags(value: string | null | undefined): { tags: string[]; dropped: boolean } {
  const raw = presentText(value);
  if (!raw) return { tags: [], dropped: false };
  const seen = new Map<string, string>();
  for (const part of raw.split(/[,;|\n]+/)) {
    const tag = cleanLine(part);
    if (tag === '' || tag.length > MAX_TAG_LENGTH) continue;
    if (!seen.has(nameKey(tag))) seen.set(nameKey(tag), tag);
  }
  const tags = [...seen.values()];
  return { tags: tags.slice(0, MAX_TAGS_PER_LEAD), dropped: tags.length > MAX_TAGS_PER_LEAD };
}

export function readRow(
  values: readonly string[],
  headers: readonly string[],
  mapping: readonly ColumnMapping[],
  options: { retainUnmapped?: boolean } = {},
): LeadCandidate {
  const warnings: RowWarning[] = [];
  const out: Partial<Record<LeadTextField, string>> = {};
  const history: Partial<Record<HistoryTarget, string>> = {};
  const custom: Record<string, string> = {};
  let retained: Record<string, string> = {};
  // A second notes-like column (kept as Extra Information) must not lose text to that field's limit.
  const keepLongNote = (header: string, text: string) => {
    if (text.length > MAX_CUSTOM_VALUE && TARGETS.notes.aliases.includes(headerKey(header)))
      retained = keepPreservedNote(retained, `${FULL_NOTE_LABEL} (${header})`, text);
  };
  const additionalCells: string[] = [];
  let emailRaw = '';
  let priority: Priority | null = null;
  let priorityRaw: string | null = null;
  let customUsed = 0;
  let tags: string[] = [];
  let sourceName: string | null = null;
  let stageName: string | null = null;
  let listNames: string[] = [];
  const evidenceRaw: Record<string, string | null> = {};

  if (values.length < headers.length) warnings.push('short_row');
  if (values.length > headers.length) warnings.push('long_row');

  mapping.forEach((m, column) => {
    // The apostrophe ColdOutbox's own export adds to formula-looking cells comes off here, and only here.
    const cell = unguardCell(values[column] ?? '');
    if (m.target === 'ignore') {
      if (options.retainUnmapped) {
        const v = presentText(cell);
        const header = headers[column];
        if (v && header) {
          const t = truncate(v, MAX_CUSTOM_VALUE);
          if (t.truncated) warnings.push(`truncated:${header}`);
          retained[header] = t.value;
          keepLongNote(header, v);
        }
      }
      return;
    }
    if (m.target === 'custom') {
      const v = presentText(cell);
      const label = customFieldLabel(m.customLabel ?? '');
      if (v && label) {
        const t = truncate(v, MAX_CUSTOM_VALUE);
        if (t.truncated) warnings.push(`truncated:custom:${label}`);
        keepLongNote(headers[column] ?? label, v);
        // One lead's Extra Information is bounded in size; a field beyond it is reported, not kept silently.
        if (customUsed + label.length + t.value.length > MAX_CUSTOM_TOTAL) {
          if (!warnings.includes('extra_too_large')) warnings.push('extra_too_large');
          return;
        }
        customUsed += label.length + t.value.length;
        custom[label] = t.value;
      }
      return;
    }
    const target = m.target;
    if (target === 'email') {
      emailRaw = cell;
      return;
    }
    if (target === 'additionalNotes') {
      // Possibly one note split over several columns, so it is cleaned only after joining.
      additionalCells.push(cell);
      return;
    }
    const multiline = target === 'notes' || target === 'tags' || target === 'lists';
    const present = multiline ? presentText(cell) : presentLine(cell);
    if (present === null) return;
    const { value, truncated } = truncate(present, TARGETS[target].max);
    if (truncated) warnings.push(`truncated:${target}`);
    if (truncated && target === 'notes') retained = keepPreservedNote(retained, FULL_NOTE_LABEL, present);
    if ((LEAD_TEXT_FIELDS as readonly string[]).includes(target)) {
      out[target as LeadTextField] = value;
    } else if (target === 'priority') {
      priority = parsePriority(value);
      if (priority === null) {
        warnings.push('priority_unrecognised');
        priorityRaw = value;
      }
    } else if (target === 'tags') {
      const split = splitTags(value);
      tags = split.tags;
      if (split.dropped) warnings.push('too_many_tags');
    } else if (target === 'stage') {
      if (value.length > MAX_STAGE_NAME) warnings.push('name_too_long');
      else stageName = value;
    } else if (target === 'lists') {
      const split = splitLists(value);
      listNames = split.lists;
      if (split.dropped) warnings.push('name_too_long');
    } else if (target === 'source') {
      if (value.length > 80) warnings.push('truncated:source');
      sourceName = value.slice(0, 80).trim();
    } else if (target.startsWith('history.')) {
      history[target as HistoryTarget] = value;
    } else {
      evidenceRaw[target] = value;
    }
  });

  for (const part of splitAdditionalNotes(additionalCells)) {
    const text = presentText(part);
    if (text) retained = keepPreservedNote(retained, ADDITIONAL_NOTE_LABEL, text);
  }

  if (!out.fullName && (out.firstName || out.lastName)) {
    out.fullName = [out.firstName, out.lastName].filter(Boolean).join(' ');
  }
  if (out.companyDomain) {
    const host = hostFromInput(out.companyDomain);
    if (host) out.companyDomain = host;
  }

  const prior = readPriorOutreach(history);
  if (prior.problems.length > 0) warnings.push('history_unclear');
  const supplierLabel = evidenceRaw.supplierVerification ?? null;

  return {
    email: parseEmail(emailRaw),
    values: out,
    priority,
    tags,
    stageName,
    listNames,
    sourceName,
    evidence: {
      sourceRecordId: evidenceRaw.sourceRecordId ?? null,
      supplierLabel,
      supplierClass: classifySupplierResult(supplierLabel),
      supplierCheckedOn: parseDateOnly(evidenceRaw.supplierCheckedOn ?? null),
      originalCreatedAt: evidenceRaw.originalCreatedAt ?? null,
      originalUpdatedAt: evidenceRaw.originalUpdatedAt ?? null,
    },
    history,
    prior,
    custom,
    priorityRaw,
    retained,
    linkedinKey: linkedinKey(out.linkedinUrl),
    warnings,
  };
}
