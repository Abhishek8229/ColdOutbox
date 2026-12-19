/**
 * Synthetic lead files. Every person, company and address is generated, and
 * every domain is reserved for testing (.example), so no fixture can name a
 * real person or cause a lookup of a real domain.
 *
 * - legacyExport(): the 34-column shape of the owner's earlier tracker export,
 *   with the counts PRD.md section 6 requires the import to reconcile.
 * - leadFile(): larger files in three header styles (supplier-like, a
 *   campaign-tool export and a semicolon file), with malformed rows,
 *   repeats, shared and disposable addresses, domain differences, quoted
 *   commas and newlines, non-Latin names and formula-looking values.
 */
import { csvLine } from '@coldoutbox/core';

/** Small deterministic generator (mulberry32), so every run builds the same files. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const FIRST = [
  'Asha',
  'Bruno',
  'Chen',
  'Dana',
  'Elif',
  'Femi',
  'Grace',
  'Hiro',
  'Ines',
  'Jonas',
  'Kavya',
  'Liam',
  'Maya',
  'Noor',
  'Omar',
  'Priya',
  'Quinn',
  'Rosa',
  'Sven',
  'Tara',
  'Uma',
  'Vikram',
  'Wen',
  'Xavi',
  'Yara',
  'Zoe',
  'Zoë',
  'José',
  'Søren',
  '美咲',
];
const LAST = [
  'Adeyemi',
  'Bose',
  'Castro',
  'Dubois',
  'Eriksen',
  'Fischer',
  'García',
  'Haddad',
  'Iyer',
  'Jensen',
  'Kowalski',
  'Lindqvist',
  'Moreau',
  'Nakamura',
  'Okafor',
  'Petrov',
  'Quispe',
  'Rossi',
  'Sato',
  'Tanaka',
  'Novák',
  'Müller',
  "O'Brien",
  'Wójcik',
];
const TITLES = [
  'Software Engineer',
  'Senior Backend Engineer',
  'Engineering Manager',
  'CTO',
  'Head of Talent',
  'Technical Recruiter',
  'Staff Engineer',
  'VP Engineering',
  'Founder',
  'Data Engineer',
  'Platform Lead',
];
const INDUSTRIES = ['Software', 'Fintech', 'Healthcare', 'E-commerce', 'Logistics', 'Education', 'Gaming'];
const COUNTRIES = [
  ['India', 'Bengaluru'],
  ['India', 'Pune'],
  ['Germany', 'Berlin'],
  ['United States', 'Austin'],
  ['United Kingdom', 'London'],
  ['Netherlands', 'Amsterdam'],
  ['Japan', 'Tokyo'],
  ['Brazil', 'São Paulo'],
] as const;
const SIZES = ['11-50', '51-200', '201-500', '501-1000', '1001-5000'];

const pick = <T>(rand: () => number, list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
const pad = (n: number, w = 5) => String(n).padStart(w, '0');

export const LEGACY_HEADERS = [
  'ID',
  'Name',
  'First Name',
  'Last Name',
  'Email',
  'LinkedIn',
  'Job Title',
  'Company',
  'Company Domain',
  'Website',
  'Company Size',
  'Industry',
  'Country',
  'City',
  'Category',
  'Technical Area',
  'Hiring Signal',
  'Notes',
  'Source',
  'Priority',
  'Email Verification Status',
  'Created At',
  'Updated At',
  'Mailed',
  'Follow Up',
  'Interested',
  'Not Interested',
  'Status',
  'Outcome',
  'Email Sent Date',
  'Last Contact Date',
  'Next Followup Date',
  'Followup Count',
  'Archived',
] as const;

/** What the legacy fixture must reconcile to (PRD.md section 6). */
export const LEGACY_EXPECTED = {
  rows: 6_225,
  distinctAddresses: 6_224,
  getLeads: 3_317,
  remoteFriendly: 1_365,
  instantly: 708,
  other: 2_200,
  verification: { VALID: 5_839, good: 292, blank: 88, Verifying: 6 },
  mxValidNotes: 2_900,
  domainDifferences: 360,
  // History, chosen for this fixture: initial only, with Follow-up 1, with Follow-up 2, refusals.
  mailedOnly: 120,
  followUp1: 40,
  followUp2: 12,
  notInterested: 9,
  interested: 6,
  archived: 15,
} as const;

export interface LegacyRow {
  values: string[];
  source: 'GetLeads' | 'Instantly' | 'Other';
  remote: boolean;
}

/**
 * 6,225 rows; the last row repeats an earlier "Other" address in upper case.
 * Row groups are laid out in fixed ranges so every count is exact.
 */
export function legacyExport(): { csv: string; rows: LegacyRow[] } {
  const rand = random(20261219);
  const e = LEGACY_EXPECTED;
  const rows: LegacyRow[] = [];
  const otherSources = ['Referral', 'Conference', 'Manual research'];
  for (let i = 0; i < e.rows - 1; i += 1) {
    const n = i + 1;
    const source: LegacyRow['source'] =
      i < e.getLeads ? 'GetLeads' : i < e.getLeads + e.instantly ? 'Instantly' : 'Other';
    const remote = i < e.remoteFriendly;
    const first = pick(rand, FIRST);
    const last = pick(rand, LAST);
    const company = `Company ${pad(Math.floor(i / 3), 4)}`;
    const domain = `company${pad(Math.floor(i / 3), 4)}.example`;
    const emailDomain = domain;
    // Domain differences: the company's listed domain differs from the address's.
    const companyDomain =
      i >= 4_000 && i < 4_000 + e.domainDifferences ? `company${pad(Math.floor(i / 3), 4)}-group.example` : domain;
    const email = `${first.toLowerCase().replace(/[^a-z]/g, '') || 'p'}.${last.toLowerCase().replace(/[^a-z]/g, '') || 'q'}.${pad(n)}@${emailDomain}`;
    const verification =
      i < e.verification.VALID
        ? 'VALID'
        : i < e.verification.VALID + e.verification.good
          ? 'good'
          : i < e.verification.VALID + e.verification.good + e.verification.blank
            ? ''
            : 'Verifying';
    const [country, city] = pick(rand, COUNTRIES);
    let mailed = 'No';
    let followUp = 'No';
    let interested = 'No';
    let notInterested = 'No';
    let status = 'NEW';
    let outcome = 'NONE';
    let sent = '';
    let lastContact = '';
    let next = '';
    let count = '0';
    const h = i - 200;
    if (h >= 0 && h < e.mailedOnly) {
      mailed = 'Yes';
      status = 'EMAIL SENT';
      sent = '2026-10-01';
      lastContact = '2026-10-01';
      next = '2026-10-05';
    } else if (h >= e.mailedOnly && h < e.mailedOnly + e.followUp1) {
      mailed = 'Yes';
      followUp = 'Yes';
      status = 'FOLLOW-UP SENT';
      sent = '2026-10-01';
      lastContact = '2026-10-06';
      count = '1';
    } else if (h >= e.mailedOnly + e.followUp1 && h < e.mailedOnly + e.followUp1 + e.followUp2) {
      mailed = 'Yes';
      followUp = 'Yes';
      status = 'FOLLOW-UP SENT';
      sent = '2026-10-01';
      lastContact = '2026-10-11';
      count = '2';
    } else if (h >= 200 && h < 200 + e.notInterested) {
      mailed = 'Yes';
      notInterested = 'Yes';
      outcome = 'NOT INTERESTED';
      sent = '2026-09-20';
    } else if (h >= 220 && h < 220 + e.interested) {
      mailed = 'Yes';
      interested = 'Yes';
      status = 'REPLIED';
      outcome = 'INTERESTED';
      sent = '2026-09-22';
    }
    const values = [
      `LEG-${pad(n)}`,
      `${first} ${last}`,
      first,
      last,
      email,
      `https://www.linkedin.com/in/${first.toLowerCase().replace(/[^a-z]/g, 'x')}-${pad(n)}`,
      pick(rand, TITLES),
      company,
      companyDomain,
      `https://www.${domain}`,
      pick(rand, SIZES),
      pick(rand, INDUSTRIES),
      country,
      city,
      remote ? 'Remote-friendly' : pick(rand, ['Backend', 'Full stack', 'Platform']),
      pick(rand, ['Backend', 'Cloud', 'AI', 'DevOps']),
      rand() < 0.3 ? 'Hiring backend engineers (seen 2026-08)' : '',
      i < e.mxValidNotes ? 'MX_VALID' : rand() < 0.1 ? 'Met at a meetup, prefers email' : '',
      source === 'Other' ? (otherSources[i % otherSources.length] ?? 'Referral') : source,
      pick(rand, ['HIGH', 'MEDIUM', 'LOW']),
      verification,
      '2026-09-15T10:00:00Z',
      '2026-10-20T10:00:00Z',
      mailed,
      followUp,
      interested,
      notInterested,
      status,
      outcome,
      sent,
      lastContact,
      next,
      count,
      i >= 5_000 && i < 5_000 + e.archived ? '1' : '0',
    ];
    rows.push({ values, source, remote });
  }
  // The repeat: an "Other" address again, in capitals, with one more detail.
  const original = rows[e.rows - 2];
  if (!original) throw new Error('fixture too small');
  const repeat = [...original.values];
  repeat[0] = `LEG-${pad(e.rows)}`;
  repeat[4] = (repeat[4] ?? '').toUpperCase();
  repeat[17] = 'Second row for the same person';
  rows.push({ values: repeat, source: original.source, remote: false });

  let csv = csvLine(LEGACY_HEADERS);
  for (const row of rows) csv += csvLine(row.values);
  return { csv, rows };
}

export type LeadFileStyle = 'supplier' | 'campaign' | 'semicolon';

export interface LeadFile {
  text: string;
  headers: string[];
  /** Rows expected to become leads (valid, non-repeat). */
  distinct: number;
  invalid: number;
  missing: number;
  repeats: number;
}

/**
 * A synthetic file of `rows` data rows. About 1% invalid addresses, 0.5%
 * missing, 1% repeats of earlier rows, plus shared, disposable and
 * mismatched addresses. `offset` shifts the address numbering, so two files
 * can overlap on purpose.
 */
export function leadFile(
  rows: number,
  style: LeadFileStyle,
  options: { seed?: number; offset?: number } = {},
): LeadFile {
  const rand = random(options.seed ?? 7);
  const offset = options.offset ?? 0;
  const headers =
    style === 'supplier'
      ? [
          'first_name',
          'last_name',
          'email',
          'email_status',
          'job_title',
          'company_name',
          'company_domain',
          'person_linkedin_url',
          'country',
          'city',
          'industry',
          'company_size',
        ]
      : style === 'campaign'
        ? [
            'Email',
            'First Name',
            'Last Name',
            'Company Name',
            'Website',
            'Title',
            'Location',
            'Phone',
            'Lead Status',
            'Personalization',
            'Tags',
          ]
        : ['Full Name', 'E-mail', 'Organisation', 'Position', 'Country', 'Notes'];
  const delimiter = style === 'semicolon' ? ';' : ',';
  const line = (cells: string[]) =>
    `${cells.map((c) => (/[";,\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(delimiter)}\r\n`;
  let text = line(headers);
  const emitted: string[][] = [];
  let invalid = 0;
  let missing = 0;
  let repeats = 0;
  for (let i = 0; i < rows; i += 1) {
    const n = i + offset;
    const r = rand();
    if (r < 0.01 && emitted.length > 0) {
      // A repeat of an earlier row, with the address in different case.
      const earlier = emitted[Math.floor(rand() * emitted.length)] ?? [];
      const copy = earlier.map((v) => (v.includes('@') ? v.toUpperCase() : v));
      text += line(copy);
      repeats += 1;
      continue;
    }
    const first = pick(rand, FIRST);
    const last = pick(rand, LAST);
    const companyNo = Math.floor(n / 4);
    const domain = `org${pad(companyNo, 5)}.example`;
    let email = `${first.toLowerCase().replace(/[^a-z]/g, '') || 'p'}${pad(n, 6)}@${domain}`;
    if (r > 0.01 && r < 0.02) {
      email = rand() < 0.5 ? `broken${pad(n, 6)}.${domain}` : `two@@${domain}`;
      invalid += 1;
    } else if (r >= 0.02 && r < 0.025) {
      email = '';
      missing += 1;
    } else if (r >= 0.025 && r < 0.035) email = `careers.${String(n)}@${domain}`;
    else if (r >= 0.035 && r < 0.04)
      email = `${first.toLowerCase().replace(/[^a-z]/g, 'x')}${String(n)}@mailinator.com`;
    const companyDomain = r >= 0.04 && r < 0.07 ? `other${pad(companyNo, 5)}.example` : domain;
    const [country, city] = pick(rand, COUNTRIES);
    let cells: string[];
    if (style === 'supplier') {
      cells = [
        first,
        last,
        email,
        pick(rand, ['valid', 'valid', 'valid', 'catch_all', 'unknown', '']),
        pick(rand, TITLES),
        `Org ${pad(companyNo, 5)}, Inc.`,
        companyDomain,
        `linkedin.com/in/p-${String(n)}`,
        country,
        city,
        pick(rand, INDUSTRIES),
        pick(rand, SIZES),
      ];
    } else if (style === 'campaign') {
      const note =
        r > 0.97 ? '=HYPERLINK("http://bad.example","click")' : r > 0.95 ? 'Line one\nline two, with comma' : '';
      cells = [
        email,
        first,
        last,
        `Org ${pad(companyNo, 5)}`,
        `https://www.${companyDomain}/`,
        pick(rand, TITLES),
        `${city}, ${country}`,
        r > 0.9 ? '+44 20 7946 0000' : '',
        r > 0.98 ? 'Not interested' : '',
        note,
        r > 0.5 ? 'remote; backend' : 'onsite',
      ];
    } else {
      cells = [
        `${first} ${last}`,
        email,
        `Org ${pad(companyNo, 5)}`,
        pick(rand, TITLES),
        country,
        r > 0.9 ? 'Café meeting; follow up' : '',
      ];
    }
    if (email.includes('@') && !email.includes('@@')) emitted.push(cells);
    text += line(cells);
  }
  const distinct = rows - invalid - missing - repeats;
  return { text, headers, distinct, invalid, missing, repeats };
}
