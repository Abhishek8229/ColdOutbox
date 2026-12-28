import type { MailProvider } from '../mail/sync.ts';

/**
 * Domain health for sending domains (1.03): what each domain publishes in DNS
 * for SPF (who may send for it), DKIM (the key that signs its mail), DMARC
 * (what receivers should do when those fail) and MX (where replies go).
 *
 * A published record is not a passing message. DNS shows intent only; whether
 * a real message passed SPF, DKIM and DMARC is known only from a received
 * test message's authentication results, which ColdOutbox records separately
 * (manual placement tests arrive with S06). Nothing here changes DNS.
 */

export type TxtLookup =
  { kind: 'found'; records: string[] } | { kind: 'none' } | { kind: 'not_found' } | { kind: 'failed'; code: string };

export type MxLookup =
  | { kind: 'mx'; hosts: string[] }
  | { kind: 'null_mx' }
  | { kind: 'no_records' }
  | { kind: 'not_found' }
  | { kind: 'failed'; code: string };

export interface DomainDnsEvidence {
  mx: MxLookup;
  /** TXT records at the domain itself. */
  root: TxtLookup;
  /** TXT records at _dmarc.<domain>. */
  dmarc: TxtLookup;
  /** TXT records at <selector>._domainkey.<domain>, per selector checked. */
  dkim: { selector: string; lookup: TxtLookup }[];
}

export const HEALTH_CHECKS = ['spf', 'dkim', 'dmarc', 'mx'] as const;
export type HealthCheck = (typeof HEALTH_CHECKS)[number];

/**
 * - ok: published and complete as far as DNS can show.
 * - warning: published but incomplete (monitoring-only DMARC, a neutral SPF).
 * - missing: nothing published.
 * - incorrect: published but broken (two SPF records, "+all", a revoked key).
 * - unknown: the lookup did not finish, or the check has not run.
 */
export const CHECK_STATUSES = ['ok', 'warning', 'missing', 'incorrect', 'unknown'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export interface CheckResult {
  check: HealthCheck;
  status: CheckStatus;
  /** One plain sentence about what was found. */
  summary: string;
  /** The next step, or null when nothing is needed. */
  recommendation: string | null;
  /** The published values that were read (bounded), for the person to compare. */
  records: string[];
}

export const CHECK_LABELS: Record<HealthCheck, { name: string; meaning: string }> = {
  spf: { name: 'SPF', meaning: 'Lists the servers allowed to send mail for this domain.' },
  dkim: { name: 'DKIM', meaning: 'Publishes the key receivers use to verify the signature on your messages.' },
  dmarc: {
    name: 'DMARC',
    meaning: 'Tells receivers what to do when a message fails SPF and DKIM alignment, and where to send reports.',
  },
  mx: { name: 'MX', meaning: 'Says which servers receive mail for this domain, including replies to you.' },
};

export const CHECK_STATUS_LABELS: Record<CheckStatus, string> = {
  ok: 'Published',
  warning: 'Incomplete',
  missing: 'Missing',
  incorrect: 'Incorrect',
  unknown: 'Unknown',
};

const PROVIDER_SPF: Record<MailProvider, { include: string; label: string }> = {
  google: { include: '_spf.google.com', label: 'Google Workspace' },
  microsoft: { include: 'spf.protection.outlook.com', label: 'Microsoft 365' },
};

/** Selectors the providers publish by default; a workspace can add its own. */
export const DEFAULT_DKIM_SELECTORS: Record<MailProvider, string[]> = {
  google: ['google'],
  microsoft: ['selector1', 'selector2'],
};

export const MAX_DKIM_SELECTORS = 10;
const SELECTOR = /^[a-z0-9](?:[a-z0-9-_]{0,62})(?:\.[a-z0-9](?:[a-z0-9-_]{0,62}))*$/;

export function isDkimSelector(value: string): boolean {
  return value.length <= 120 && SELECTOR.test(value);
}

export function dkimSelectorsFor(providers: readonly MailProvider[], custom: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of [...custom, ...providers.flatMap((p) => DEFAULT_DKIM_SELECTORS[p])]) {
    const v = s.trim().toLowerCase();
    if (isDkimSelector(v) && !out.includes(v)) out.push(v);
  }
  return out.slice(0, MAX_DKIM_SELECTORS + 3);
}

/** DNS text is untrusted: printable characters only, bounded. */
export function cleanRecord(value: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the purpose
  return value.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').slice(0, 500);
}

const unknown = (check: HealthCheck, code?: string): CheckResult => ({
  check,
  status: 'unknown',
  summary: `The DNS lookup did not finish${code ? ` (${code})` : ''}, so ColdOutbox cannot say what is published.`,
  recommendation: 'Check again later. A lookup that keeps failing can mean the domain’s DNS servers are unreachable.',
  records: [],
});

export function evaluateSpf(root: TxtLookup, providers: readonly MailProvider[]): CheckResult {
  if (root.kind === 'failed') return unknown('spf', root.code);
  if (root.kind === 'not_found') {
    return {
      check: 'spf',
      status: 'incorrect',
      summary: 'The domain does not exist in DNS.',
      recommendation: 'Check the domain name and its registration.',
      records: [],
    };
  }
  const spf = (root.kind === 'found' ? root.records : []).filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));
  if (spf.length === 0) {
    const include = providers.map((p) => `include:${PROVIDER_SPF[p].include}`).join(' ');
    return {
      check: 'spf',
      status: 'missing',
      summary: 'No SPF record is published, so receivers cannot tell which servers may send for this domain.',
      recommendation: `Publish one TXT record at the domain, for example "v=spf1 ${include || 'include:<your provider>'} ~all".`,
      records: [],
    };
  }
  const records = spf.map(cleanRecord);
  if (spf.length > 1) {
    return {
      check: 'spf',
      status: 'incorrect',
      summary: 'More than one SPF record is published. Receivers treat that as an error and SPF fails.',
      recommendation: 'Merge them into a single TXT record that starts with v=spf1.',
      records,
    };
  }
  const terms = (spf[0] ?? '').trim().toLowerCase().split(/\s+/).slice(1);
  const all = terms.find((t) => /^[+?~-]?all$/.test(t));
  const lookups = terms.filter((t) =>
    /^[+?~-]?(include:|a\b|a:|a\/|mx\b|mx:|mx\/|ptr|exists:|redirect=)/.test(t),
  ).length;
  // Only a passing include ("+" or no qualifier) authorizes the provider; "-", "~" and "?" do not.
  const missingProviders = providers.filter(
    (p) => !terms.some((t) => t.replace(/^\+/, '') === `include:${PROVIDER_SPF[p].include}`),
  );
  const redirect = terms.some((t) => t.startsWith('redirect='));
  if (all === 'all' || all === '+all') {
    return {
      check: 'spf',
      status: 'incorrect',
      summary: 'The SPF record ends in "+all", which allows any server in the world to send as this domain.',
      recommendation: 'End the record with "~all" or "-all" instead.',
      records,
    };
  }
  if (lookups > 10) {
    return {
      check: 'spf',
      status: 'incorrect',
      summary: `The record needs at least ${String(lookups)} DNS lookups. SPF allows 10, so receivers report an error.`,
      recommendation: 'Remove includes you no longer use, or replace them with the addresses they stand for.',
      records,
    };
  }
  if (missingProviders.length > 0 && redirect) {
    return {
      check: 'spf',
      status: 'unknown',
      summary:
        'The record hands its rules to another domain with "redirect", which ColdOutbox does not follow, so it cannot say whether your mail is authorized.',
      recommendation: 'Confirm with a test message that SPF passes, or list the provider include directly.',
      records,
    };
  }
  if (missingProviders.length > 0) {
    return {
      check: 'spf',
      status: 'incorrect',
      summary: `The record does not authorize ${missingProviders.map((p) => PROVIDER_SPF[p].label).join(' or ')}, where this domain’s connected mailboxes send from.`,
      recommendation: `Add ${missingProviders.map((p) => `"include:${PROVIDER_SPF[p].include}"`).join(' and ')} before the final "all" term, unless all mail goes through a different relay.`,
      records,
    };
  }
  if (!all && !redirect) {
    return {
      check: 'spf',
      status: 'warning',
      summary: 'The record has no final "all" term, so it does not say what happens to other servers.',
      recommendation: 'End the record with "~all" (soft fail) or "-all" (fail).',
      records,
    };
  }
  if (all === '?all') {
    return {
      check: 'spf',
      status: 'warning',
      summary: 'The record ends in "?all" (neutral), so receivers learn nothing about other servers.',
      recommendation: 'End the record with "~all" or "-all" once every sending service is listed.',
      records,
    };
  }
  return {
    check: 'spf',
    status: 'ok',
    summary: `One SPF record is published${all ? ` ending in "${all}"` : ' with a redirect'}${providers.length > 0 ? `, authorizing ${providers.map((p) => PROVIDER_SPF[p].label).join(' and ')}` : ''}.${lookups > 0 ? ' Lookups inside included records are not checked.' : ''}`,
    recommendation: null,
    records,
  };
}

function dmarcTags(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const [key, ...rest] = part.split('=');
    const k = (key ?? '').trim().toLowerCase();
    if (k) tags.set(k, rest.join('=').trim());
  }
  return tags;
}

export function evaluateDmarc(lookup: TxtLookup): CheckResult {
  if (lookup.kind === 'failed') return unknown('dmarc', lookup.code);
  const dmarc = (lookup.kind === 'found' ? lookup.records : []).filter((r) => /^v=dmarc1\s*(;|$)/i.test(r.trim()));
  if (dmarc.length === 0) {
    return {
      check: 'dmarc',
      status: 'missing',
      summary: 'No DMARC record is published at _dmarc. Gmail and Yahoo expect one from bulk senders.',
      recommendation:
        'Publish a TXT record at _dmarc.<domain> such as "v=DMARC1; p=none; rua=mailto:<reports address>", then tighten the policy once reports look right.',
      records: [],
    };
  }
  const records = dmarc.map(cleanRecord);
  if (dmarc.length > 1) {
    return {
      check: 'dmarc',
      status: 'incorrect',
      summary: 'More than one DMARC record is published, so receivers ignore DMARC for this domain.',
      recommendation: 'Keep a single TXT record at _dmarc.',
      records,
    };
  }
  const tags = dmarcTags(dmarc[0] ?? '');
  const policy = (tags.get('p') ?? '').toLowerCase();
  if (!['none', 'quarantine', 'reject'].includes(policy)) {
    return {
      check: 'dmarc',
      status: 'incorrect',
      summary: 'The DMARC record has no valid policy (p=none, quarantine or reject).',
      recommendation: 'Add "p=none" to start, then move to quarantine or reject.',
      records,
    };
  }
  const pct = Number(tags.get('pct') ?? '100');
  const rua = tags.has('rua');
  if (policy === 'none') {
    return {
      check: 'dmarc',
      status: 'warning',
      summary: `DMARC is published in monitoring mode (p=none)${rua ? ' with aggregate reports' : ' without a report address'}. It meets the minimum but does not protect the domain from spoofing.`,
      recommendation: rua
        ? 'Once reports show your own mail passing, move to p=quarantine and later p=reject.'
        : 'Add rua=mailto:<reports address> to receive reports, then move to p=quarantine.',
      records,
    };
  }
  if (Number.isFinite(pct) && pct < 100) {
    return {
      check: 'dmarc',
      status: 'warning',
      summary: `DMARC policy "${policy}" applies to only ${String(pct)}% of failing mail.`,
      recommendation: 'Raise pct to 100, or remove the tag.',
      records,
    };
  }
  return {
    check: 'dmarc',
    status: 'ok',
    summary: `DMARC is published with policy "${policy}"${rua ? ' and aggregate reports' : ''}.`,
    recommendation: rua ? null : 'Add rua=mailto:<reports address> to see who sends as your domain.',
    records,
  };
}

export function evaluateDkim(entries: DomainDnsEvidence['dkim']): CheckResult {
  if (entries.length === 0) {
    return {
      check: 'dkim',
      status: 'unknown',
      summary: 'No DKIM selector is known for this domain, so nothing could be looked up.',
      recommendation: 'Add the selector your provider shows in its DKIM settings.',
      records: [],
    };
  }
  const found: string[] = [];
  const revoked: string[] = [];
  const keyless: string[] = [];
  let failed = 0;
  for (const e of entries) {
    if (e.lookup.kind === 'failed') {
      failed += 1;
      continue;
    }
    if (e.lookup.kind !== 'found') continue;
    const key = e.lookup.records.find((r) => /(^|;)\s*(v=dkim1|p=)/i.test(r));
    if (!key) continue;
    if (/(^|;)\s*p=\s*(;|$)/i.test(key)) revoked.push(e.selector);
    else if (/(^|;)\s*p=\s*[A-Za-z0-9+/]/i.test(key)) found.push(e.selector);
    else keyless.push(e.selector);
  }
  const checked = entries.map((e) => e.selector).join(', ');
  if (found.length > 0) {
    return {
      check: 'dkim',
      status: 'ok',
      summary: `A DKIM key is published for selector ${found.join(', ')}. Whether messages are actually signed shows only in a test message.`,
      recommendation: null,
      records: found.map((s) => `${s}._domainkey`),
    };
  }
  if (revoked.length > 0) {
    return {
      check: 'dkim',
      status: 'incorrect',
      summary: `The DKIM key for selector ${revoked.join(', ')} is empty (revoked), so signatures with it fail.`,
      recommendation: 'Generate a new key in your provider’s admin console and publish it.',
      records: revoked.map((s) => `${s}._domainkey`),
    };
  }
  if (keyless.length > 0) {
    return {
      check: 'dkim',
      status: 'incorrect',
      summary: `The DKIM record for selector ${keyless.join(', ')} has no public key (p=), so signatures cannot be verified with it.`,
      recommendation: 'Publish the complete record your provider shows, including the p= value.',
      records: keyless.map((s) => `${s}._domainkey`),
    };
  }
  if (failed === entries.length) return unknown('dkim');
  return {
    check: 'dkim',
    status: 'missing',
    summary: `No DKIM key was found for the selectors checked (${checked}). DNS cannot list selectors, so a key under another name would not be seen.`,
    recommendation:
      'Turn on DKIM signing in Google Admin (Apps, Gmail, Authenticate email) or Microsoft Defender (Email authentication, DKIM), publish the record it gives you, or add your own selector here.',
    records: [],
  };
}

const MX_PROVIDER: { provider: MailProvider; pattern: RegExp }[] = [
  { provider: 'google', pattern: /(^|\.)(google\.com|googlemail\.com)\.?$/i },
  { provider: 'microsoft', pattern: /\.mail\.protection\.outlook\.com\.?$/i },
];

export function evaluateMx(mx: MxLookup, providers: readonly MailProvider[]): CheckResult {
  if (mx.kind === 'failed') return unknown('mx', mx.code);
  if (mx.kind === 'not_found') {
    return {
      check: 'mx',
      status: 'incorrect',
      summary: 'The domain does not exist in DNS, so replies cannot reach it.',
      recommendation: 'Check the domain name and its registration.',
      records: [],
    };
  }
  if (mx.kind === 'null_mx') {
    return {
      check: 'mx',
      status: 'incorrect',
      summary: 'The domain publishes a null MX record: it says it receives no mail, so replies to you bounce.',
      recommendation: 'Publish your provider’s MX records instead.',
      records: ['0 .'],
    };
  }
  if (mx.kind === 'no_records') {
    return {
      check: 'mx',
      status: 'missing',
      summary: 'No MX record is published. Replies depend on a fallback to the domain’s address record.',
      recommendation: 'Publish the MX records your provider gives you.',
      records: [],
    };
  }
  const hosts = mx.hosts.map(cleanRecord).slice(0, 5);
  const seen = new Set(hosts.flatMap((h) => MX_PROVIDER.filter((p) => p.pattern.test(h)).map((p) => p.provider)));
  const elsewhere = providers.filter((p) => !seen.has(p));
  if (providers.length > 0 && seen.size > 0 && elsewhere.length === providers.length) {
    return {
      check: 'mx',
      status: 'warning',
      summary: 'Mail for this domain is received by a different provider than the one its connected mailboxes use.',
      recommendation: 'Make sure replies reach the mailboxes you connected, or ColdOutbox cannot see them.',
      records: hosts,
    };
  }
  return {
    check: 'mx',
    status: 'ok',
    summary: `Mail for this domain is received by ${hosts.length === 1 ? 'one server' : `${String(hosts.length)} servers`}.`,
    recommendation: null,
    records: hosts,
  };
}

export interface DomainHealth {
  checks: CheckResult[];
  worst: CheckStatus;
}

const RANK: Record<CheckStatus, number> = { ok: 0, unknown: 1, warning: 2, missing: 3, incorrect: 4 };

export function worstStatus(statuses: readonly CheckStatus[]): CheckStatus {
  return statuses.reduce<CheckStatus>((w, s) => (RANK[s] > RANK[w] ? s : w), 'ok');
}

export function evaluateDomainHealth(evidence: DomainDnsEvidence, providers: readonly MailProvider[]): DomainHealth {
  const checks = [
    evaluateSpf(evidence.root, providers),
    evaluateDkim(evidence.dkim),
    evaluateDmarc(evidence.dmarc),
    evaluateMx(evidence.mx, providers),
  ];
  return { checks, worst: worstStatus(checks.map((c) => c.status)) };
}

/** Shown beside every DNS result: a published record is not a passing message (1.03). */
export const AUTHENTICATION_EVIDENCE_TEXT =
  'These are the records the domain publishes. They do not prove that a real message passed SPF, DKIM or DMARC. That is shown only by the authentication results of a test message received by a mailbox you control. No test result is recorded yet; record one with a manual placement test.';

/** How long a domain health result is considered current. */
export const DOMAIN_HEALTH_TTL_HOURS = 24;
