import { headerKey } from '../leads/mapping.ts';
import { nameKey } from '../leads/text.ts';
import { AI_FACT_FIELDS, type AiFactField } from './fact-fields.ts';
import type { RecipientFacts } from './template.ts';

/**
 * What a writer (External AI prompt or the built-in AI) may be told about one
 * person. Saving information in ColdOutbox and sharing it with an AI are two
 * separate decisions: nothing is shared because it was imported, only the
 * fields a person selected for the campaign, and only after these checks:
 *
 * - Field names: contact details, personal attributes, internal notes,
 *   identifiers, verification evidence, outreach history, opt-out state and
 *   secrets are never eligible, whatever the column was called. Hiring
 *   signals are kept in ColdOutbox but never shared (supplier data goes
 *   stale and ColdOutbox never claims that a company is hiring).
 * - Values: email addresses, phone numbers, personal profile links, birth
 *   dates and anything that looks like a credential are removed from every
 *   shared value, including standard fields, before anything leaves the app.
 * - Size: long values are shortened in the prompt only; stored data never changes.
 *
 * The same functions build External AI batches, the built-in AI input, the
 * field picker's coverage and the preview, so what a person sees is what is sent.
 */

export const SHARE_GROUPS = ['essential', 'professional', 'company', 'location', 'extra'] as const;
export type ShareGroup = (typeof SHARE_GROUPS)[number];
export const SHARE_GROUP_LABELS: Record<ShareGroup, string> = {
  essential: 'Essential information',
  professional: 'Professional information',
  company: 'Company information',
  location: 'Location',
  extra: 'Extra Information',
};

export interface StandardShareField {
  key: AiFactField;
  label: string;
  group: ShareGroup;
  /** Personal data that needs an explicit choice and a notice; never part of "select all". */
  personal?: boolean;
}

export const STANDARD_SHARE_FIELDS: readonly StandardShareField[] = [
  { key: 'first_name', label: 'First name', group: 'essential' },
  { key: 'last_name', label: 'Last name', group: 'essential' },
  { key: 'title', label: 'Job title', group: 'essential' },
  { key: 'company', label: 'Company', group: 'essential' },
  { key: 'company_domain', label: 'Company domain', group: 'essential' },
  { key: 'website', label: 'Website', group: 'essential' },
  { key: 'industry', label: 'Industry', group: 'essential' },
  { key: 'full_name', label: 'Full name', group: 'professional' },
  { key: 'category', label: 'Category', group: 'professional' },
  { key: 'linkedin', label: 'Personal LinkedIn', group: 'professional', personal: true },
  { key: 'company_size', label: 'Company size', group: 'company' },
  { key: 'city', label: 'City', group: 'location' },
  { key: 'region', label: 'Region', group: 'location' },
  { key: 'country', label: 'Country', group: 'location' },
  { key: 'location', label: 'Location', group: 'location' },
];

/** The seven essential fields, selected by default for External AI. */
export const ESSENTIAL_SHARE_FIELDS: AiFactField[] = STANDARD_SHARE_FIELDS.filter((f) => f.group === 'essential').map(
  (f) => f.key,
);

/** The fields an External AI batch could carry before batches kept their own snapshot. */
export const LEGACY_EXPORT_FIELDS: readonly AiFactField[] = [
  'first_name',
  'last_name',
  'title',
  'company',
  'company_domain',
  'website',
  'city',
  'country',
  'industry',
];

export const shareFieldLabel = (key: AiFactField): string =>
  STANDARD_SHARE_FIELDS.find((f) => f.key === key)?.label ?? key;

export interface ShareSelection {
  fields: readonly AiFactField[];
  /** Extra Information labels, matched ignoring case and spacing. */
  extraFields: readonly string[];
}

/** Longest value shared, in characters. Longer values are shortened in the prompt only. */
export const SHARE_LIMITS = { standard: 300, extra: 1_000, extraFields: 100 } as const;

// ---------------------------------------------------------------------------
// Field names
// ---------------------------------------------------------------------------

export type FieldPrivacy = 'ok' | 'blocked' | 'stale';

const BLOCKED_NAME: [RegExp, string][] = [
  [/\b(?:e ?mails?|mail|email address|inbox)\b/, 'Email addresses are never shared.'],
  [
    /\b(?:phones?|mobiles?|cell|cellphone|tel|telephone|fax|whatsapp|sms|direct dial|contact number|landline)\b/,
    'Phone numbers are never shared.',
  ],
  [
    /\b(?:home|residential|personal|street|postal|mailing)\b.*\b(?:address|addr)\b|\b(?:street|zip|zipcode|postcode|postal code|house number)\b/,
    'Personal addresses are never shared.',
  ],
  [
    /\b(?:birth|birthday|birthdate|dob|born|age|gender|sex|religion|religious|ethnicity|ethnic|race|marital|health|medical|disability|pregnan\w*|sexual|political|politics|union membership|nationality)\b/,
    'Sensitive personal details are never shared.',
  ],
  [
    /\b(?:ssn|social security|passport|national id|tax id|driver'?s? licen[cs]e|bank|iban|credit card|salary|income)\b/,
    'Personal identifiers and finances are never shared.',
  ],
  [
    /\b(?:password|passcode|passwd|pin|token|secret|api key|apikey|credential|credentials|auth|cookie|session|private key)\b/,
    'Credentials and secrets are never shared.',
  ],
  [/\b(?:notes?|comments?|remarks?|memo|internal)\b/, 'Private notes are never shared.'],
  [
    /^(?:id|uid|uuid|guid)$|\b(?:id|uid|uuid|guid|record id|lead id|contact id|external id)$/,
    'Internal and supplier IDs are never shared.',
  ],
  [
    /\b(?:verif\w*|valid\w*|deliverab\w*|bounce\w*|catch all|accept all|mx|smtp)\b/,
    'Email verification evidence is never shared.',
  ],
  [
    /\b(?:unsubscrib\w*|opt ?out|opted out|suppress\w*|do not contact|dnc|blocked|blacklist\w*|refus\w*)\b/,
    'Opt-out and do-not-contact information is never shared.',
  ],
  [
    /\b(?:status|outcome|stage|priority|source|owner|assigned|score|tag|tags|list|lists|campaign|sequence|mailed|emailed|sent|follow ?ups?|followup\w*|contacted|last contact|next contact|reply|replied|responded|interested|not interested|opened|opens|clicked|clicks|tracking|archived|deleted|created|updated|modified|imported)\b/,
    'Internal statuses, tracking and campaign history are never shared.',
  ],
];

const STALE_NAME =
  /\b(?:hiring|hires?|job openings?|openings?|vacanc\w*|recruiting|open roles?|open positions?|intent)\b/;
const PERSONAL_PROFILE_NAME = /\b(?:linked ?in|linkedin|twitter|facebook|instagram|github)\b/;
const COMPANY_WORD = /\b(?:company|companies|organi[sz]ation|org|employer|business|firm|page)\b/;

/**
 * Whether an Extra Information field may be offered to an AI, judged from its
 * name. Names are compared after headerKey(), so "E-Mail_2", "MobilePhone" and
 * "home address" are recognised however they are written.
 */
export function classifyFieldLabel(label: string): { privacy: FieldPrivacy; reason: string | null } {
  const key = headerKey(label);
  if (key === '') return { privacy: 'blocked', reason: 'Unnamed fields are never shared.' };
  if (STALE_NAME.test(key))
    return {
      privacy: 'stale',
      reason: 'Kept in ColdOutbox, but never shared with AI: supplier hiring information is often out of date.',
    };
  // A company's own profile or page is professional context; a person's profile is personal data.
  if (PERSONAL_PROFILE_NAME.test(key) && !COMPANY_WORD.test(key))
    return {
      privacy: 'blocked',
      reason: 'Personal profile links are shared only through the Personal LinkedIn field.',
    };
  for (const [pattern, reason] of BLOCKED_NAME) if (pattern.test(key)) return { privacy: 'blocked', reason };
  return { privacy: 'ok', reason: null };
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const EMAIL = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
// Obfuscated addresses: "name [at] example [dot] com".
const EMAIL_SPELLED =
  /[\p{L}\p{N}._%+-]+\s*(?:\[at\]|\(at\)|\{at\})\s*[\p{L}\p{N}-]+\s*(?:\[dot\]|\(dot\)|\{dot\}|\.)\s*\p{L}{2,}/giu;
/** The marker EMAIL_SPELLED cannot match without. */
const SPELLED_AT = /\[at\]|\(at\)|\{at\}/i;
const PHONE = /(?<![\p{L}\p{N}$€£¥₹#/.,])\+?\(?\d[\d\s().\-–]{5,}\d(?![\p{L}\p{N}%])/gu;
const PROFILE_LINK =
  /(?:https?:\/\/)?(?:[a-z]{2,3}\.)?(?:linkedin\.com\/(?:in|pub)|facebook\.com|instagram\.com|twitter\.com|x\.com)\/[^\s,;)]*/gi;
const BIRTH = /\b(?:dob|d\.o\.b\.?|date of birth|born(?: on)?|birthday)\b[\s:]*[^,;\n]{0,30}/gi;
const SECRET =
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA|AIza)[-_A-Za-z0-9]{12,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b|\b[A-Za-z0-9_]{32,}={0,2}(?![A-Za-z0-9_])/g;
/** A long run that mixes digits, capitals and small letters looks generated (a key), not like a word or a path. */
const looksGenerated = (m: string) =>
  !/^(?:sk|pk|rk|gh|xox|AKIA|AIza|eyJ)/.test(m) ? /\d/.test(m) && /[A-Z]/.test(m) && /[a-z]/.test(m) : true;

function isPhone(match: string): boolean {
  const digits = match.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  const t = match.trim();
  // Dates and year ranges are not phone numbers: 2024-01-15, 15.01.2024, 2015 - 2018.
  if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(t) || /^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/.test(t)) return false;
  if (/^(?:19|20)\d{2}\s*[-–]\s*(?:19|20)\d{2}$/.test(t)) return false;
  // Two numbers joined by a dash are a range ("1001-5000 employees"), unless long enough to be a number.
  if (/^\d{1,6}\s*[-–]\s*\d{1,6}$/.test(t) && digits.length < 10) return false;
  // A plain run of digits is a number (revenue, a count), not a phone, unless it is long or starts with +.
  return t.startsWith('+') || /[\s().\-–]/.test(t) || digits.length >= 10;
}

/**
 * A value with contact details and secrets removed. `allowProfile` keeps a
 * profile link (only for the Personal LinkedIn field, which a person selected
 * explicitly with a notice).
 */
export function redactShareValue(
  value: string,
  options: { allowProfile?: boolean } = {},
): {
  value: string;
  redacted: boolean;
} {
  let redacted = false;
  const swap = (text: string, pattern: RegExp, replacement: string, test?: (m: string) => boolean) =>
    text.replace(pattern, (m) => {
      if (test && !test(m)) return m;
      redacted = true;
      return replacement;
    });
  let out = value;
  out = swap(out, SECRET, '[removed]', looksGenerated);
  // Each pattern runs only when the character it needs is there: on a long unbroken run (a pasted token or a
  // URL in a 5,000-character field) the address patterns otherwise backtrack for tens of milliseconds a value.
  if (out.includes('@')) out = swap(out, EMAIL, '[email removed]');
  if (SPELLED_AT.test(out)) out = swap(out, EMAIL_SPELLED, '[email removed]');
  if (!options.allowProfile) out = swap(out, PROFILE_LINK, '[profile link removed]');
  out = swap(out, BIRTH, '[removed]');
  if (/\d/.test(out)) out = swap(out, PHONE, '[phone removed]', isPhone);
  return { value: out, redacted };
}

/** True when nothing but removed-markers and punctuation is left. */
const meaningless = (value: string) =>
  !/[\p{L}\p{N}]/u.test(value.replace(/\[(?:email removed|phone removed|profile link removed|removed)\]/g, ''));

function shorten(value: string, max: number): { value: string; shortened: boolean } {
  const chars = Array.from(value);
  if (chars.length <= max) return { value, shortened: false };
  return {
    value: `${chars
      .slice(0, max - 1)
      .join('')
      .trimEnd()}…`,
    shortened: true,
  };
}

/** One value prepared for sharing, or null when nothing useful is left. */
export function prepareShareValue(
  raw: string | null | undefined,
  max: number,
  options: { allowProfile?: boolean } = {},
): { value: string; redacted: boolean; shortened: boolean } | null {
  if (!raw) return null;
  // One line: line breaks, tabs and control characters become single spaces.
  // eslint-disable-next-line no-control-regex -- removing control characters is the purpose
  const flat = raw.replace(/[\u0000-\u001F\u007F\s]+/g, ' ').trim();
  if (flat === '') return null;
  const r = redactShareValue(flat, options);
  if (meaningless(r.value)) return null;
  const s = shorten(r.value.trim(), max);
  return { value: s.value, redacted: r.redacted, shortened: s.shortened };
}

// ---------------------------------------------------------------------------
// One person's shared facts
// ---------------------------------------------------------------------------

export type ShareFacts = RecipientFacts & { companySize?: string | null; linkedinUrl?: string | null };

export function standardShareRaw(r: ShareFacts, key: AiFactField): string | null {
  const v = (x: string | null | undefined) => (x && x.trim() ? x.trim() : null);
  switch (key) {
    case 'first_name':
      return v(r.firstName) ?? v(r.fullName)?.split(/\s+/)[0] ?? null;
    case 'last_name':
      return v(r.lastName);
    case 'full_name':
      return v(r.fullName) ?? (v([r.firstName ?? '', r.lastName ?? ''].join(' ')) || null);
    case 'title':
      return v(r.title);
    case 'company':
      return v(r.company);
    case 'company_domain':
      return v(r.companyDomain);
    case 'website':
      return v(r.website);
    case 'city':
      return v(r.city);
    case 'region':
      return v(r.region);
    case 'country':
      return v(r.country);
    case 'location':
      return v(r.location) ?? v([r.city, r.region, r.country].filter(Boolean).join(', '));
    case 'industry':
      return v(r.industry);
    case 'category':
      return v(r.category);
    case 'company_size':
      return v(r.companySize);
    case 'linkedin':
      return v(r.linkedinUrl);
  }
}

export interface SharedValue {
  /** A standard key, or the Extra Information label as the person sees it. */
  key: string;
  label: string;
  value: string;
  extra: boolean;
  redacted: boolean;
  shortened: boolean;
}

/** The selection reduced to what may be shared: known keys, eligible extra labels, at most 100 extras. */
export function cleanSelection(input: { fields?: unknown; extraFields?: unknown }): ShareSelection {
  const fields = Array.isArray(input.fields)
    ? AI_FACT_FIELDS.filter((f) => (input.fields as unknown[]).includes(f))
    : [...ESSENTIAL_SHARE_FIELDS];
  const seen = new Set<string>();
  const extraFields: string[] = [];
  for (const raw of Array.isArray(input.extraFields) ? input.extraFields : []) {
    if (typeof raw !== 'string') continue;
    const label = raw.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!label || seen.has(nameKey(label)) || classifyFieldLabel(label).privacy !== 'ok') continue;
    seen.add(nameKey(label));
    extraFields.push(label);
    if (extraFields.length >= SHARE_LIMITS.extraFields) break;
  }
  return { fields, extraFields };
}

/**
 * Everything one person shares under a selection, in a stable order: the
 * standard fields in the picker's order, then Extra Information in the order
 * selected. Empty, blocked and fully redacted values are left out.
 */
export function shareValues(r: ShareFacts, selection: ShareSelection): SharedValue[] {
  const out: SharedValue[] = [];
  for (const f of STANDARD_SHARE_FIELDS) {
    if (!selection.fields.includes(f.key)) continue;
    const p = prepareShareValue(standardShareRaw(r, f.key), SHARE_LIMITS.standard, {
      allowProfile: f.key === 'linkedin',
    });
    if (p) out.push({ key: f.key, label: f.label, extra: false, ...p });
  }
  if (selection.extraFields.length > 0) {
    const byKey = new Map(Object.entries(r.custom).map(([k, v]) => [nameKey(k), v]));
    for (const label of selection.extraFields) {
      if (classifyFieldLabel(label).privacy !== 'ok') continue;
      const p = prepareShareValue(byKey.get(nameKey(label)), SHARE_LIMITS.extra);
      if (p) out.push({ key: label, label, extra: true, ...p });
    }
  }
  return out;
}

/** Values too common to remove from running text without mangling ordinary sentences. Never applied to names. */
const COMMON_VALUE = /^(?:yes|no|true|false|none|n\/a|na|unknown|other|all)$/i;
/** What a name column holds when there is no name. Anything else there is a name, however short. */
const NO_NAME = /^(?:none|n\/a|unknown)$/i;
/** Short names that are also everyday words: matched only as recorded, Capitalised or in capitals. */
const NAME_AND_WORD = /^(?:am|an|as|at|be|by|do|go|he|hi|if|in|is|it|me|my|no|of|oh|ok|on|or|so|to|up|us|we)$/i;
/** Particles inside a name, not removed on their own when recorded in small letters ("van", but not "Le" or a last word). */
const NAME_PARTICLE = /^(?:al|and|bin|da|de|del|den|der|di|du|el|ibn|la|le|of|van|von|y)$/;
/** An Extra Information column (after headerKey) that holds part of a person's name. */
const NAME_LABEL = /\b(?:(?:first|last|middle|full|maiden|family|given|preferred) ?name|surname|nickname)\b/;
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A letter or digit that continues a word. Scripts written without spaces (or with particles attached to
// names) have no such boundary, so their characters never count: privacy wins there.
const WORD_CHAR =
  '(?![\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}])[\\p{L}\\p{M}\\p{N}]';
/** A whole value wherever it stands as its own word, including before a possessive; never inside a word. */
const wholeValue = (value: string, flags: string) =>
  new RegExp(
    `(?<!${WORD_CHAR})${escapePattern(value).replace(/ /g, '\\s+').replace(/['’]/g, "['’]")}(?!${WORD_CHAR})`,
    flags,
  );

/** A title or "Dear": the word after it is a name, in whatever case it was typed. */
const AFTER_HONORIFIC = '(?<=(?<![\\p{L}\\p{N}])(?:mr|mrs|ms|mx|miss|dr|prof|dear)\\.?\\s+)';

/** The patterns that find one value the person did not choose to share. */
function privatePatterns(value: string, name: boolean): RegExp[] {
  if (!/[\p{L}\p{N}]/u.test(value) || (name ? NO_NAME : COMMON_VALUE).test(value)) return [];
  const length = Array.from(value).length;
  if (name) {
    if (!NAME_AND_WORD.test(value) && !/^\p{sc=Latn}$/u.test(value)) return [wholeValue(value, 'giu')];
    const title = value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
    const asName = new RegExp(AFTER_HONORIFIC + wholeValue(value, '').source, 'giu');
    return [...[...new Set([value, title, value.toUpperCase()])].map((v) => wholeValue(v, 'gu')), asName];
  }
  // A short code ("IN", "CA") is matched as written, so the words "in" and "ca" stay.
  return length < 2 ? [] : [wholeValue(value, length === 2 ? 'gu' : 'giu')];
}

/** The words of a name, so a surname kept only inside a full name is found on its own. */
const nameWords = (value: string) =>
  value.split(/[,;()/]+/).flatMap((part) =>
    part
      .split(/[\s-]+/)
      .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, ''))
      .filter((w) => w !== '')
      // A name never ends in a particle: "jordan le" has the surname "le".
      .filter((w, i, all) => !/^\p{sc=Latn}$/u.test(w) && (i === all.length - 1 || !NAME_PARTICLE.test(w))),
  );

/**
 * Earlier message text prepared for a writer (a first email quoted for a follow-up). The text was written for
 * this person and may contain any of their details, so every value the person did not select to share is
 * removed wherever it stands as a whole word, then contact details and secrets as for any shared value.
 * A shared value stays intact even when a private one is part of it. Line breaks are kept.
 */
export function scrubEarlierText(
  text: string,
  r: ShareFacts,
  shared: readonly SharedValue[],
): { value: string; removed: boolean } {
  const base = text.normalize('NFC');
  const clean = (v: string | null | undefined) => v?.normalize('NFC').replace(/\s+/g, ' ').trim() ?? '';
  const fields = [
    ...STANDARD_SHARE_FIELDS.map((f) => ({
      value: clean(standardShareRaw(r, f.key)),
      name: f.key === 'first_name' || f.key === 'last_name' || f.key === 'full_name',
      selected: shared.some((s) => !s.extra && s.key === f.key),
    })),
    ...Object.entries(r.custom).map(([label, v]) => ({
      value: clean(v),
      name: NAME_LABEL.test(headerKey(label)),
      selected: shared.some((s) => s.extra && nameKey(s.key) === nameKey(label)),
    })),
  ];
  const spans = (pattern: RegExp): [number, number][] =>
    [...base.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]);
  // Shared values stay. Addresses are left whole for the contact check below, which removes all of them.
  const kept = [
    ...shared.flatMap((v) => spans(wholeValue(clean(v.value), 'giu'))),
    // Only when the character they need is there, as in redactShareValue (long runs backtrack otherwise).
    ...(base.includes('@') ? spans(EMAIL) : []),
    ...(SPELLED_AT.test(base) ? spans(EMAIL_SPELLED) : []),
  ];
  const found = fields
    .filter((f) => f.value !== '')
    .flatMap((f) => [f.value, ...(f.name && !f.selected ? nameWords(f.value) : [])].map((v) => [v, f.name] as const))
    .flatMap(([v, name]) => privatePatterns(v, name))
    .flatMap(spans)
    .filter(([start, end]) => !kept.some(([a, b]) => a <= start && end <= b))
    .sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let at = 0;
  for (const [start, end] of found) {
    if (start >= at) out += `${base.slice(at, start)}[not shared]`;
    at = Math.max(at, end);
  }
  out += base.slice(at);
  const contacts = redactShareValue(out);
  return { value: contacts.value, removed: out !== base || contacts.redacted };
}

/** The recipient object a prompt carries: standard keys, then an "extra_information" object. */
export function shareObject(ref: string, values: readonly SharedValue[]): Record<string, unknown> {
  const o: Record<string, unknown> = { ref };
  const extra: Record<string, string> = {};
  for (const v of values) {
    if (v.extra) extra[v.label] = v.value;
    else o[v.key] = v.value;
  }
  if (Object.keys(extra).length > 0) o.extra_information = extra;
  return o;
}

// ---------------------------------------------------------------------------
// Field picker: grouping and coverage
// ---------------------------------------------------------------------------

/** A group for an Extra Information field, from its name. Only for display; it never changes what is shared. */
export function extraFieldGroup(label: string): ShareGroup {
  const key = headerKey(label);
  if (/\b(?:city|country|region|state|province|location|territory|time ?zone|hq|headquarters)\b/.test(key))
    return 'location';
  if (
    /\b(?:company|organi[sz]ation|employer|employees?|headcount|revenue|founded|founding|funding|industry|sector|technolog\w*|tech stack|stack|tools?|products?|customers?|market|description|about)\b/.test(
      key,
    )
  )
    return 'company';
  if (
    /\b(?:department|seniority|level|role|function|team|skills?|speciali[sz]\w*|expertise|technical|area|experience|years|education|degree|certification\w*|bio|biography|summary|headline|focus)\b/.test(
      key,
    )
  )
    return 'professional';
  return 'extra';
}

export interface FieldCoverage {
  /** Standard key or Extra Information label. */
  key: string;
  label: string;
  extra: boolean;
  group: ShareGroup;
  privacy: FieldPrivacy | 'personal';
  reason: string | null;
  /** People with something to share in this field, after checks. */
  available: number;
  /** Average shared length in characters, for the size estimate. */
  averageLength: number;
}

/**
 * Coverage of every field across people, computed on the server from facts it
 * already has. Extra Information labels are grouped ignoring case and spacing;
 * the most common spelling is shown. At most `maxExtra` extras are returned,
 * the most available first.
 */
export function fieldCoverage(people: readonly ShareFacts[], maxExtra = 300): FieldCoverage[] {
  const all: ShareSelection = { fields: AI_FACT_FIELDS, extraFields: [] };
  const standard = new Map<AiFactField, { n: number; len: number }>();
  const extras = new Map<string, { n: number; len: number; spellings: Map<string, number> }>();
  // Both checks are pure, and a 12,000-person audience repeats the same labels (and often the same short
  // values) over and over: each distinct one is worked out once per call. Same results, a fraction of the time.
  const labels = new Map<string, { key: string; ok: boolean }>();
  const prepared = new Map<string, number | null>();
  const preparedLength = (raw: string): number | null => {
    const known = prepared.get(raw);
    if (known !== undefined) return known;
    const p = prepareShareValue(raw, SHARE_LIMITS.extra);
    const len = p ? Math.min(p.value.length, SHARE_LIMITS.extra) : null;
    // Bounded: at most 20,000 short values (a few megabytes) are remembered in one call.
    if (raw.length <= 256 && prepared.size < 20_000) prepared.set(raw, len);
    return len;
  };
  for (const r of people) {
    for (const v of shareValues(r, all)) {
      const s = standard.get(v.key as AiFactField) ?? { n: 0, len: 0 };
      s.n += 1;
      s.len += v.value.length;
      standard.set(v.key as AiFactField, s);
    }
    for (const [label, raw] of Object.entries(r.custom)) {
      let l = labels.get(label);
      if (!l) {
        l = { key: nameKey(label), ok: classifyFieldLabel(label).privacy === 'ok' };
        labels.set(label, l);
      }
      if (!l.key) continue;
      const e = extras.get(l.key) ?? { n: 0, len: 0, spellings: new Map<string, number>() };
      e.spellings.set(label, (e.spellings.get(label) ?? 0) + 1);
      const len = l.ok ? preparedLength(raw) : raw.trim() ? Math.min(raw.length, SHARE_LIMITS.extra) : null;
      if (len !== null) {
        e.n += 1;
        e.len += len;
      }
      extras.set(l.key, e);
    }
  }
  const out: FieldCoverage[] = STANDARD_SHARE_FIELDS.map((f) => {
    const s = standard.get(f.key) ?? { n: 0, len: 0 };
    return {
      key: f.key,
      label: f.label,
      extra: false,
      group: f.group,
      privacy: f.personal ? 'personal' : 'ok',
      reason: f.personal ? 'A person’s own profile. Shared only if you select it; the AI provider then sees it.' : null,
      available: s.n,
      averageLength: s.n > 0 ? Math.round(s.len / s.n) : 0,
    };
  });
  const extraRows = [...extras.values()]
    .map((e) => {
      const label = [...e.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '';
      const c = classifyFieldLabel(label);
      return {
        key: label,
        label,
        extra: true,
        group: extraFieldGroup(label),
        privacy: c.privacy,
        reason: c.reason,
        available: e.n,
        averageLength: e.n > 0 ? Math.round(e.len / e.n) : 0,
      } satisfies FieldCoverage;
    })
    .filter((e) => e.label !== '' && e.available > 0)
    .sort((a, b) => b.available - a.available || a.label.localeCompare(b.label))
    .slice(0, maxExtra);
  return [...out, ...extraRows];
}

/**
 * Placeholders in structure text that a selection gives a writer no value for: a lead field that is
 * not selected, or Extra Information that is not selected or never shared. The prompt tells the AI
 * to write around them; the picker shows them so nothing is fabricated to fill a gap.
 */
export function missingPlaceholders(texts: readonly string[], selection: ShareSelection): string[] {
  const out = new Set<string>();
  const extras = new Set(selection.extraFields.map((l) => nameKey(l)));
  for (const text of texts) {
    for (const m of text.matchAll(/\{\{\s*([^{}|]*?)\s*(?:\|[^{}]*)?\}\}/g)) {
      const name = (m[1] ?? '').trim();
      if (name.startsWith('sender_')) continue;
      if (name.startsWith('custom.')) {
        const label = name.slice('custom.'.length).trim();
        if (!extras.has(nameKey(label)) || classifyFieldLabel(label).privacy !== 'ok') out.add(`{{${name}}}`);
        continue;
      }
      if ((AI_FACT_FIELDS as readonly string[]).includes(name) && !selection.fields.includes(name as AiFactField))
        out.add(`{{${name}}}`);
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Size estimates (no model call)
// ---------------------------------------------------------------------------

/** Rough tokens for text: about 3.6 characters per token for JSON-heavy English. Always labelled approximate. */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 3.6);

/** Expected answer tokens per person and step, including the JSON around it. */
export const OUTPUT_TOKENS = { initial: 330, followUp: 190, perRecipient: 25 } as const;

export function estimateOutputTokens(recipients: number, steps: { initial: boolean; followUps: number }): number {
  return (
    recipients *
    ((steps.initial ? OUTPUT_TOKENS.initial : 0) +
      steps.followUps * OUTPUT_TOKENS.followUp +
      OUTPUT_TOKENS.perRecipient)
  );
}

/**
 * Above these an AI chat often stops early or cuts its answer, which makes the
 * whole JSON unreadable. Estimates, chosen to leave room in common chat tools.
 */
export const LARGE_PROMPT = { inputTokens: 30_000, outputTokens: 12_000 } as const;

/** Approximate characters one person adds to a prompt under a selection, from coverage. */
export function perRecipientChars(
  coverage: readonly FieldCoverage[],
  selection: ShareSelection,
  total: number,
): number {
  if (total <= 0) return 40;
  let chars = 40;
  const picked = new Set([...selection.fields, ...selection.extraFields.map((l) => `x:${nameKey(l)}`)]);
  for (const c of coverage) {
    const id = c.extra ? `x:${nameKey(c.key)}` : c.key;
    if (!picked.has(id)) continue;
    chars += (c.available / total) * (c.label.length + c.averageLength + 10);
  }
  return Math.round(chars);
}

/** The largest batch that stays under the large-prompt limits, at least 1. */
export function recommendedBatchSize(input: {
  fixedChars: number;
  perRecipientChars: number;
  steps: { initial: boolean; followUps: number };
  max: number;
}): number {
  const perOut = estimateOutputTokens(1, input.steps);
  const byInput = Math.floor(
    (LARGE_PROMPT.inputTokens - estimateTokens(input.fixedChars)) /
      Math.max(1, estimateTokens(input.perRecipientChars)),
  );
  const byOutput = Math.floor(LARGE_PROMPT.outputTokens / Math.max(1, perOut));
  return Math.max(1, Math.min(input.max, byInput, byOutput));
}
