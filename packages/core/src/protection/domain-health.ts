import type { MailProvider } from '../mail/sync.ts';
import {
  SPF_LOOKUP_LIMIT,
  SPF_PROVIDER,
  SPF_VOID_LIMIT,
  isSpfError,
  isSpfText,
  isSpfUnread,
  parseSpf,
  type SpfAnalysis,
  type SpfIssue,
} from './spf.ts';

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
  /** `count` is the number of records found, when `hosts` lists only the first few. */
  | { kind: 'mx'; hosts: string[]; count?: number }
  | { kind: 'null_mx' }
  | { kind: 'no_records' }
  | { kind: 'not_found' }
  | { kind: 'failed'; code: string };

export interface DomainDnsEvidence {
  mx: MxLookup;
  /** TXT records at the domain itself. */
  root: TxtLookup;
  /** The domain's SPF record followed through its includes and redirects (analyseSpf). */
  spf: SpfAnalysis;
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
  /**
   * DKIM only, with status "unknown": a key that was read is revoked or unusable and no working one was read, but
   * another selector could not be checked. Real sending treats this like a broken record (sendingDomainNotes).
   */
  unusableKey?: boolean;
  /** SPF only: what following the record found. */
  spf?: SpfDetail;
}

/** How far an SPF answer can be trusted. */
export const SPF_CONFIDENCE = ['confirmed', 'potential', 'inconclusive'] as const;
export type SpfConfidence = (typeof SPF_CONFIDENCE)[number];

export interface SpfDetail {
  confidence: SpfConfidence;
  /** Lookups for a sender that matches nothing; a lower bound when not complete. */
  lookups: number;
  lookupLimit: number;
  complete: boolean;
  circular: boolean;
  voidLookups: number;
  voidByFamily: SpfAnalysis['voidByFamily'];
  voidLimit: number;
  /**
   * `authorized`: the include is there and no earlier term rejects any of the provider's addresses.
   * `coverage` is set when the include is there but that does not hold: 'partial' when some addresses
   * are rejected first, 'unknown' when it cannot be told.
   */
  providers: {
    provider: MailProvider;
    authorized: boolean;
    coverage?: 'partial' | 'unknown';
    min: number;
    max: number;
  }[];
  includes: SpfAnalysis['includes'];
  problems: string[];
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

const labels = (providers: readonly MailProvider[], join: 'and' | 'or') =>
  providers.map((p) => SPF_PROVIDER[p].label).join(` ${join} `);

const FEWER_LOOKUPS =
  'Remove services you no longer send through, or ask a service for its sending addresses and list those (ip4 or ip6) instead of an include. The includes listed here show where the lookups go.';

/**
 * The SPF answer for a domain: its own record, judged with what following it found. A problem a
 * receiver meets before it can match the connected provider is confirmed for that mail. One that only
 * other senders or some of the provider's addresses would meet is potential. Anything that could not
 * be followed is inconclusive and never reads as healthy.
 */
export function evaluateSpf(root: TxtLookup, providers: readonly MailProvider[], analysis: SpfAnalysis): CheckResult {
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
  const spf = (root.kind === 'found' ? root.records : []).filter(isSpfText);
  if (spf.length === 0) {
    const include = providers.map((p) => `include:${SPF_PROVIDER[p].include}`).join(' ');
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

  const record = parseSpf(spf[0] ?? '');
  const all = record.directives.find((d) => d.mechanism === 'all');
  const lookups = analysis.lookups;
  const over = analysis.circular || lookups > SPF_LOOKUP_LIMIT;
  const needed = analysis.circular
    ? 'more DNS lookups than SPF allows, because it includes itself'
    : `${analysis.complete ? '' : 'at least '}${String(lookups)} DNS lookups`;
  const paths = providers.map((provider) => {
    const found = (list: SpfAnalysis['providers']) => list.find((p) => p.provider === provider);
    const whole = found(analysis.providers);
    const partial = found(analysis.partial);
    const unsettled = found(analysis.undetermined);
    return {
      provider,
      path: whole ?? partial ?? unsettled,
      authorized: whole !== undefined,
      coverage: partial ? ('partial' as const) : unsettled ? ('unknown' as const) : undefined,
    };
  });
  const detail: SpfDetail = {
    confidence: 'confirmed',
    lookups,
    lookupLimit: SPF_LOOKUP_LIMIT,
    complete: analysis.complete,
    circular: analysis.circular,
    voidLookups: analysis.voidLookups,
    voidByFamily: analysis.voidByFamily,
    voidLimit: SPF_VOID_LIMIT,
    providers: paths.map(({ provider, path, authorized, coverage }) => ({
      provider,
      authorized,
      ...(coverage ? { coverage } : {}),
      min: path?.min ?? 0,
      max: path?.max ?? 0,
    })),
    includes: analysis.includes,
    problems: analysis.issues.slice(0, 10).map((i) => i.message),
  };
  const result = (
    status: CheckStatus,
    confidence: SpfConfidence,
    summary: string,
    recommendation: string | null,
  ): CheckResult => ({
    check: 'spf',
    status,
    summary,
    recommendation,
    records,
    spf: { ...detail, confidence },
  });

  if (all?.qualifier === '+') {
    return result(
      'incorrect',
      'confirmed',
      'The SPF record ends in "+all", which allows any server in the world to send as this domain.',
      'End the record with "~all" or "-all" instead.',
    );
  }
  const errors = analysis.issues.filter(isSpfError);
  const unread = analysis.issues.find(isSpfUnread);
  const [rejected] = record.invalid === null ? [] : errors;
  // A record rejected for its syntax is never evaluated, so there is no lookup usage to show.
  if (rejected) return { ...result('incorrect', 'confirmed', rejected.message, rejected.fix), spf: undefined };
  const open = errors.find((i) => i.code === 'permissive_include');
  if (open) return result('incorrect', 'confirmed', open.message, open.fix);

  // What a receiver meets before it can match each provider's include.
  const broken: { provider: MailProvider; error: SpfIssue | undefined; min: number }[] = [];
  for (const { provider, path } of paths) {
    if (!path) continue;
    const error = analysis.issues.slice(0, path.issuesBefore).find(isSpfError);
    if (error || path.min > SPF_LOOKUP_LIMIT) broken.push({ provider, error, min: path.min });
  }
  const [first] = broken;
  if (first) {
    const names = labels(
      broken.map((b) => b.provider),
      'and',
    );
    return result(
      'incorrect',
      'confirmed',
      first.error
        ? `${names} mail gets an SPF error. ${first.error.message}`
        : `${names} mail gets an SPF error: it takes ${String(first.min)} DNS lookups to reach ${first.provider === 'google' ? 'Google' : 'Microsoft'}'s include, and SPF allows ${String(SPF_LOOKUP_LIMIT)}.`,
      first.error?.fix ?? `Move the ${names} include nearer the start of the record. ${FEWER_LOOKUPS}`,
    );
  }
  const unauthorized = paths.filter((p) => !p.authorized).map((p) => p.provider);
  if (unauthorized.length > 0) {
    const refused = unauthorized.filter((p) => analysis.rejected.includes(p));
    if (refused.length > 0)
      return result(
        'incorrect',
        'confirmed',
        `The record rejects ${labels(refused, 'and')} mail: the first term that matches it starts with "-", "~" or "?", so no later term can authorize it.`,
        'Remove that rejecting term, or put a plain include for the provider before it.',
      );
    const absent = paths.filter((p) => !p.path).map((p) => p.provider);
    if (absent.length > 0) {
      if (unread)
        return result(
          'unknown',
          'inconclusive',
          `ColdOutbox could not follow the whole record, so it cannot say whether ${labels(absent, 'and')} mail is authorized. ${unread.message}`,
          unread.fix,
        );
      return result(
        'incorrect',
        'confirmed',
        `The record does not authorize ${labels(absent, 'or')}, where this domain's connected mailboxes send from.`,
        `Add ${absent.map((p) => `"include:${SPF_PROVIDER[p].include}"`).join(' and ')} before the final "all" term, unless all mail goes through a different relay.`,
      );
    }
    const partly = paths.filter((p) => p.coverage === 'partial').map((p) => p.provider);
    if (partly.length > 0)
      return result(
        'warning',
        'potential',
        `The record rejects some of ${labels(partly, 'and')}'s sending addresses: a term starting with "-", "~" or "?" matches them before anything lets them pass, so some mail can fail SPF.`,
        'Remove that rejecting term, or put a plain include for the provider before it.',
      );
    const why = unread ?? {
      message: 'What an earlier rejecting term matches is not known in advance.',
      fix: 'Put the include before that term, or check with a test message that SPF passes.',
    };
    return result(
      'unknown',
      'inconclusive',
      `ColdOutbox cannot say whether ${labels(unauthorized, 'and')} mail is authorized: a term ahead of the include may reject it. ${why.message}`,
      why.fix,
    );
  }
  const [error] = errors;
  if (providers.length === 0 && (error || over)) {
    return result(
      'incorrect',
      'confirmed',
      error
        ? error.message
        : `The record needs ${needed}. SPF allows ${String(SPF_LOOKUP_LIMIT)}, so receivers report an error.`,
      error?.fix ?? FEWER_LOOKUPS,
    );
  }
  if (error) {
    return result(
      'warning',
      'potential',
      `Part of the record is broken, and mail that reaches that part gets an SPF error. ${error.message}`,
      error.fix,
    );
  }
  if (over) {
    const within = analysis.providers.every((p) => p.max <= SPF_LOOKUP_LIMIT);
    return result(
      'warning',
      'potential',
      `The record needs up to ${needed}, and SPF allows ${String(SPF_LOOKUP_LIMIT)}. ${
        within
          ? `${labels(providers, 'and')} mail is matched within the limit, but senders checked after that get an SPF error.`
          : `Some ${labels(providers, 'or')} mail can get an SPF error, depending on which of its servers sends.`
      }`,
      FEWER_LOOKUPS,
    );
  }
  const possible = analysis.issues.find((i) => i.code === 'void_possible');
  if (possible) return result('warning', 'potential', possible.message, possible.fix);
  if (unread)
    return result('unknown', 'inconclusive', `SPF could not be checked completely. ${unread.message}`, unread.fix);
  if (!all && record.redirect === null) {
    return result(
      'warning',
      'confirmed',
      'The record has no final "all" term, so it does not say what happens to other servers.',
      'End the record with "~all" (soft fail) or "-all" (fail).',
    );
  }
  if (all?.qualifier === '?') {
    return result(
      'warning',
      'confirmed',
      'The record ends in "?all" (neutral), so receivers learn nothing about other servers.',
      'End the record with "~all" or "-all" once every sending service is listed.',
    );
  }
  return result(
    'ok',
    'confirmed',
    `One SPF record is published${all ? ` ending in "${all.qualifier}all"` : ' with a redirect'}${providers.length > 0 ? `, authorizing ${labels(providers, 'and')}` : ''}. It uses ${String(lookups)} of the ${String(SPF_LOOKUP_LIMIT)} DNS lookups SPF allows.`,
    analysis.usesPtr ? 'Replace the "ptr" term: it is slow and receivers are advised against it.' : null,
  );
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
  const unread: string[] = [];
  let failed: string | null = null;
  for (const e of entries) {
    if (e.lookup.kind === 'failed') {
      failed ??= e.lookup.code;
      unread.push(e.selector);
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
  const broken =
    revoked.length > 0
      ? {
          selectors: revoked,
          summary: `The DKIM key for selector ${revoked.join(', ')} is empty (revoked), so signatures with it fail.`,
          recommendation: 'Generate a new key in your provider’s admin console and publish it.',
        }
      : keyless.length > 0
        ? {
            selectors: keyless,
            summary: `The DKIM record for selector ${keyless.join(', ')} has no readable public key (p=), so signatures cannot be verified with it.`,
            recommendation: 'Publish the complete record your provider shows, including the p= value.',
          }
        : null;
  if (broken) {
    const records = broken.selectors.map((s) => `${s}._domainkey`);
    if (failed === null)
      return {
        check: 'dkim',
        status: 'incorrect',
        summary: broken.summary,
        recommendation: broken.recommendation,
        records,
      };
    // An unread selector may hold a working key, so the domain's DKIM is not known to be broken.
    return {
      check: 'dkim',
      status: 'unknown',
      summary: `${broken.summary} Selector ${unread.join(', ')} could not be checked (${failed}) and may hold a working key, so this check is inconclusive.`,
      recommendation: `Check again later. ${broken.recommendation} Until a working key is confirmed, real sending is refused if SPF is also missing or incorrect.`,
      records,
      unusableKey: true,
    };
  }
  // A selector that could not be read may hold the key, so "missing" is not established.
  if (failed !== null) return unknown('dkim', failed);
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
    evaluateSpf(evidence.root, providers, evidence.spf),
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
