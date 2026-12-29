/**
 * The fields a lead has, and every place a spreadsheet column can go during an
 * import. One table drives column suggestions, validation, display labels and
 * exports, so they cannot disagree.
 */

/** Text fields stored on a lead. Email is the identity and is set once. */
export const LEAD_TEXT_FIELDS = [
  'firstName',
  'lastName',
  'fullName',
  'title',
  'company',
  'companyDomain',
  'website',
  'linkedinUrl',
  'phone',
  'location',
  'city',
  'region',
  'country',
  'industry',
  'companySize',
  'category',
  'notes',
] as const;
export type LeadTextField = (typeof LEAD_TEXT_FIELDS)[number];

/** Fields a person can edit on a lead, and an import can fill or update. */
export const LEAD_EDITABLE_FIELDS = [...LEAD_TEXT_FIELDS, 'priority'] as const;
export type LeadEditableField = (typeof LEAD_EDITABLE_FIELDS)[number];

/** Import-only destinations: evidence and history that belong to the source row, not the lead. */
export const IMPORT_EVIDENCE_TARGETS = [
  'tags',
  'stage',
  'lists',
  'source',
  'sourceRecordId',
  'supplierVerification',
  'supplierCheckedOn',
  'originalCreatedAt',
  'originalUpdatedAt',
  'additionalNotes',
] as const;

/** Outreach history from an earlier tool. Preserved as evidence; never schedules anything. */
export const IMPORT_HISTORY_TARGETS = [
  'history.mailed',
  'history.followUp1',
  'history.followUp2',
  'history.interested',
  'history.notInterested',
  'history.status',
  'history.outcome',
  'history.initialDate',
  'history.followUp1Date',
  'history.followUp2Date',
  'history.lastContactDate',
  'history.nextFollowUpDate',
  'history.followUpCount',
  'history.archived',
] as const;
export type HistoryTarget = (typeof IMPORT_HISTORY_TARGETS)[number];

export const IMPORT_TARGETS = [
  'email',
  ...LEAD_EDITABLE_FIELDS,
  ...IMPORT_EVIDENCE_TARGETS,
  ...IMPORT_HISTORY_TARGETS,
] as const;
export type ImportTarget = (typeof IMPORT_TARGETS)[number];

/** A column either goes to a target, becomes a custom field, or is left out. */
export type ColumnTarget = ImportTarget | 'custom' | 'ignore';

export type FieldGroup = 'person' | 'company' | 'context' | 'evidence' | 'history';

export interface TargetDefinition {
  label: string;
  group: FieldGroup;
  /** Longest value kept, in characters. Longer values are cut and the row says so. */
  max: number;
  /** Heading spellings that suggest this target. Compared after headerKey(). */
  aliases: readonly string[];
  /** Shown beside the choice when mapping columns. */
  hint?: string;
}

const line = 300;

export const TARGETS: Record<ImportTarget, TargetDefinition> = {
  email: {
    label: 'Email',
    group: 'person',
    max: 320,
    aliases: [
      'email',
      'email address',
      'e mail',
      'work email',
      'business email',
      'professional email',
      'person email',
      'contact email',
      'email id',
      'mail',
      'primary email',
    ],
  },
  firstName: {
    label: 'First name',
    group: 'person',
    max: 200,
    aliases: ['first name', 'firstname', 'first', 'given name', 'fname', 'forename'],
  },
  lastName: {
    label: 'Last name',
    group: 'person',
    max: 200,
    aliases: ['last name', 'lastname', 'last', 'surname', 'family name', 'lname'],
  },
  fullName: {
    label: 'Full name',
    group: 'person',
    max: 300,
    aliases: ['name', 'full name', 'fullname', 'contact name', 'person name', 'lead name'],
  },
  title: {
    label: 'Job title',
    group: 'person',
    max: line,
    aliases: ['job title', 'title', 'position', 'designation', 'job', 'role', 'person title', 'headline'],
  },
  company: {
    label: 'Company',
    group: 'company',
    max: line,
    aliases: [
      'company',
      'company name',
      'organization',
      'organisation',
      'organization name',
      'employer',
      'account',
      'account name',
    ],
  },
  companyDomain: {
    label: 'Company domain',
    group: 'company',
    max: 253,
    aliases: ['company domain', 'domain', 'website domain', 'organization domain'],
    hint: 'Compared with the email domain. Both are kept when they differ.',
  },
  website: {
    label: 'Website',
    group: 'company',
    max: 500,
    aliases: ['website', 'company website', 'url', 'web', 'site', 'homepage', 'company url', 'website url'],
  },
  linkedinUrl: {
    label: 'LinkedIn',
    group: 'person',
    max: 500,
    aliases: [
      'linkedin',
      'linked in',
      'linkedin url',
      'linkedin profile',
      'person linkedin url',
      'linkedin profile url',
      'li url',
      'profile url',
    ],
  },
  phone: {
    label: 'Phone',
    group: 'person',
    max: 50,
    aliases: ['phone', 'phone number', 'mobile', 'mobile phone', 'telephone', 'direct phone', 'work phone'],
  },
  location: {
    label: 'Location',
    group: 'company',
    max: line,
    aliases: ['location', 'address', 'person location', 'company location', 'geo', 'place'],
  },
  city: { label: 'City', group: 'company', max: 200, aliases: ['city', 'town', 'person city', 'company city'] },
  region: {
    label: 'State or region',
    group: 'company',
    max: 200,
    aliases: ['state', 'region', 'province', 'county', 'person state', 'company state'],
  },
  country: {
    label: 'Country',
    group: 'company',
    max: 200,
    aliases: ['country', 'nation', 'person country', 'company country', 'country name'],
  },
  industry: { label: 'Industry', group: 'company', max: 200, aliases: ['industry', 'sector', 'vertical'] },
  companySize: {
    label: 'Company size',
    group: 'company',
    max: 100,
    aliases: [
      'company size',
      'employees',
      'employee count',
      'number of employees',
      'headcount',
      'company headcount',
      'size',
      'num employees',
    ],
  },
  category: {
    label: 'Category',
    group: 'context',
    max: 200,
    aliases: ['category', 'lead category', 'segment', 'persona', 'talent pool'],
  },
  priority: {
    label: 'Priority',
    group: 'context',
    max: 50,
    aliases: ['priority', 'lead priority'],
    hint: 'High, medium or low. Other values are kept as written with the source record.',
  },
  notes: {
    label: 'Notes',
    group: 'context',
    max: 10_000,
    aliases: ['notes', 'note', 'comments', 'comment', 'remarks'],
  },
  tags: {
    label: 'Tags',
    group: 'context',
    max: 1_000,
    aliases: ['tags', 'tag', 'labels', 'label', 'keywords'],
    hint: 'Separated by commas or semicolons. Each becomes a tag.',
  },
  stage: {
    label: 'Stage',
    group: 'context',
    max: 200,
    // ColdOutbox's own export heading first. Matched to the workspace's stages by name.
    aliases: ['stage', 'pipeline stage', 'lead stage'],
    hint: 'Matched to your stages by name. A name you do not have yet becomes a new stage; the preview lists it.',
  },
  lists: {
    label: 'Lists',
    group: 'context',
    max: 4_000,
    aliases: ['lists', 'lead lists'],
    hint: 'List names separated by semicolons. Leads are added to them; an import never takes a lead off a list.',
  },
  source: {
    label: 'Source',
    group: 'evidence',
    max: 80,
    aliases: ['source', 'lead source', 'origin', 'list source', 'data source'],
    hint: 'Where each row came from. Blank rows use the source chosen for the whole file.',
  },
  sourceRecordId: {
    label: 'ID in the source',
    group: 'evidence',
    max: 200,
    aliases: ['id', 'lead id', 'record id', 'contact id', 'external id', 'person id'],
    hint: 'Kept as evidence. Never used as the ColdOutbox ID.',
  },
  supplierVerification: {
    label: 'Supplier verification result',
    group: 'evidence',
    max: 100,
    aliases: [
      'email verification status',
      'verification status',
      'email status',
      'email verification',
      'verification',
      'verification result',
      'email validation',
      'validation status',
      'verified',
      'email verified',
      'supplier verification result',
      'supplier result',
    ],
    hint: 'What the list supplier reported. ColdOutbox keeps it as their claim, not its own check.',
  },
  supplierCheckedOn: {
    label: 'Supplier verification date',
    group: 'evidence',
    max: 100,
    aliases: [
      'verified at',
      'verification date',
      'verified on',
      'last verified',
      'email verified at',
      'supplier verification date',
    ],
  },
  originalCreatedAt: {
    label: 'Created in the source',
    group: 'evidence',
    max: 100,
    aliases: ['created at', 'created', 'date added', 'added on', 'created date', 'created on'],
  },
  originalUpdatedAt: {
    label: 'Updated in the source',
    group: 'evidence',
    max: 100,
    aliases: ['updated at', 'updated', 'last updated', 'modified', 'last modified', 'updated on'],
  },
  additionalNotes: {
    label: 'Additional imported notes',
    group: 'evidence',
    // Never shortened; the file reader's cell limit bounds each column.
    max: 20_000,
    aliases: ['additional imported notes'],
    hint: 'Kept whole with the source record and shown on the lead, apart from its Notes.',
  },
  'history.mailed': {
    label: 'History: initial email sent',
    group: 'history',
    max: 100,
    aliases: ['mailed', 'emailed', 'email sent', 'contacted', 'initial sent'],
  },
  'history.followUp1': {
    label: 'History: follow-up 1 sent',
    group: 'history',
    max: 100,
    aliases: [
      'follow up',
      'followup',
      'follow up 1',
      'followup 1',
      'fu1',
      'fu 1',
      'follow up sent',
      'follow up 1 sent',
    ],
  },
  'history.followUp2': {
    label: 'History: follow-up 2 sent',
    group: 'history',
    max: 100,
    aliases: ['follow up 2', 'followup 2', 'fu2', 'fu 2', 'follow up 2 sent', 'second follow up'],
  },
  'history.interested': {
    label: 'History: interested',
    group: 'history',
    max: 100,
    aliases: ['interested'],
  },
  'history.notInterested': {
    label: 'History: not interested',
    group: 'history',
    max: 100,
    // 'on do not contact list' is ColdOutbox's own export heading: an exported block stays a block.
    aliases: ['not interested', 'declined', 'unsubscribed', 'do not contact', 'opted out', 'on do not contact list'],
    hint: 'A "yes" here keeps the address on the do-not-contact list.',
  },
  'history.status': {
    label: 'History: status',
    group: 'history',
    max: 200,
    aliases: ['status', 'lead status', 'crm status', 'outreach before import'],
    hint: 'Kept as history. A refusal keeps the address blocked; nothing else changes.',
  },
  'history.outcome': {
    label: 'History: outcome',
    group: 'history',
    max: 200,
    aliases: ['outcome', 'result', 'reply status'],
  },
  'history.initialDate': {
    label: 'History: initial email date',
    group: 'history',
    max: 100,
    aliases: ['email sent date', 'sent date', 'date sent', 'first email date', 'mailed date', 'mailed on', 'sent on'],
  },
  'history.followUp1Date': {
    label: 'History: follow-up 1 date',
    group: 'history',
    max: 100,
    aliases: ['follow up date', 'followup date', 'follow up 1 date', 'followup 1 date', 'fu1 date'],
  },
  'history.followUp2Date': {
    label: 'History: follow-up 2 date',
    group: 'history',
    max: 100,
    aliases: ['follow up 2 date', 'followup 2 date', 'fu2 date'],
  },
  'history.lastContactDate': {
    label: 'History: last contact date',
    group: 'history',
    max: 100,
    aliases: ['last contact date', 'last contacted', 'last contact', 'last contacted at', 'last touch'],
  },
  'history.nextFollowUpDate': {
    label: 'History: next follow-up date',
    group: 'history',
    max: 100,
    aliases: ['next followup date', 'next follow up date', 'next follow up', 'follow up due'],
    hint: 'Kept as text only. ColdOutbox never schedules from it.',
  },
  'history.followUpCount': {
    label: 'History: follow-ups sent',
    group: 'history',
    max: 100,
    aliases: ['followup count', 'follow up count', 'follow ups', 'followups', 'follow ups sent'],
  },
  'history.archived': {
    label: 'History: archived',
    group: 'history',
    max: 100,
    aliases: ['archived', 'in bin', 'deleted', 'archived in coldoutbox'],
    hint: 'A "yes" imports the lead as archived.',
  },
};

export const FIELD_LABELS: Record<LeadEditableField | 'email', string> = Object.fromEntries(
  (['email', ...LEAD_EDITABLE_FIELDS] as const).map((key) => [key, TARGETS[key].label]),
) as Record<LeadEditableField | 'email', string>;

/**
 * Extra Information (stored as custom fields, `leads.custom_fields`): at most
 * this many per import and per lead, each label 1–60 characters, each value up
 * to 5,000 characters, and all labels and values of one lead together up to
 * 100,000 characters. A value or field beyond a limit is reported before an
 * import runs, never dropped silently.
 */
export const MAX_CUSTOM_FIELDS = 100;
export const MAX_CUSTOM_LABEL = 60;
export const MAX_CUSTOM_VALUE = 5_000;
export const MAX_CUSTOM_TOTAL = 100_000;

/** Characters one lead's Extra Information uses: every label and value. */
export function customFieldsSize(custom: Readonly<Record<string, string>>): number {
  let n = 0;
  for (const [k, v] of Object.entries(custom)) n += k.length + v.length;
  return n;
}
export const MAX_TAGS_PER_LEAD = 50;
export const MAX_TAG_LENGTH = 50;
export const MAX_STAGE_NAME = 40;
export const MAX_LIST_NAME = 80;
export const MAX_LISTS_PER_LEAD = 50;

export const PRIORITIES = [0, 1, 2, 3] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_LABELS: Record<Priority, string> = { 0: 'None', 1: 'Low', 2: 'Medium', 3: 'High' };

const PRIORITY_WORDS: Record<string, Priority> = {
  high: 3,
  h: 3,
  urgent: 3,
  hot: 3,
  top: 3,
  p1: 3,
  '1': 3,
  a: 3,
  medium: 2,
  med: 2,
  m: 2,
  normal: 2,
  warm: 2,
  p2: 2,
  '2': 2,
  b: 2,
  low: 1,
  l: 1,
  cold: 1,
  p3: 1,
  '3': 1,
  c: 1,
};

/** A priority word or number. Null when the value is not recognised (kept with the source row). */
export function parsePriority(value: string): Priority | null {
  const key = value
    .trim()
    .toLowerCase()
    .replace(/\s+priority$/, '');
  return PRIORITY_WORDS[key] ?? null;
}
