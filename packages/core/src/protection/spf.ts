import type { MailProvider } from '../mail/sync.ts';
import type { MxLookup, TxtLookup } from './domain-health.ts';

/**
 * SPF read the way a receiver reads it (RFC 7208), following includes and redirects.
 *
 * DNS cannot say which server will send, so the count reported is the one for a sender that matches
 * nothing: every term in order, into every include, stopping at "all". No sender needs more. For each
 * connected provider the lookups needed before its include can match are counted separately, so a
 * record that only fails for other senders is not reported as failing that provider's mail.
 *
 * A receiver asks for A or AAAA according to the sending server's address, which is not known in
 * advance, so both are read and empty answers are counted for each.
 *
 * Read-only DNS queries, bounded in number and time. An answer that is reused from memory still counts
 * against the limits, because a receiver counts the term, not the query.
 */

export const SPF_LOOKUP_LIMIT = 10;
export const SPF_VOID_LIMIT = 2;
const SPF_MX_LIMIT = 10;
/** Counting stops here; far past the limit, more detail helps nobody. */
const MAX_TERMS = 30;
const MAX_QUERIES = 40;
const DEADLINE_MS = 20_000;

export type SpfAddressLookup =
  { kind: 'found' } | { kind: 'no_records' } | { kind: 'not_found' } | { kind: 'failed'; code: string };

export interface SpfResolver {
  txt(name: string): Promise<TxtLookup>;
  mx(domain: string): Promise<MxLookup>;
  /** One record type only: A for 4, AAAA for 6. */
  address(domain: string, family: 4 | 6): Promise<SpfAddressLookup>;
}

export const SPF_PROVIDER: Record<MailProvider, { include: string; label: string }> = {
  google: { include: '_spf.google.com', label: 'Google Workspace' },
  microsoft: { include: 'spf.protection.outlook.com', label: 'Microsoft 365' },
};

/** Permanent errors a receiver returns (or, for permissive_include, a record that lets anyone pass). */
const ERROR_CODES = [
  'syntax',
  'multiple_records',
  'missing_record',
  'loop',
  'void_limit',
  'mx_limit',
  'permissive_include',
] as const;
/** Nothing is known to be wrong, but the answer is incomplete. */
const INCONCLUSIVE_CODES = ['dns_failure', 'macro', 'budget'] as const;
/** `void_possible` is an error for some receivers or some sending servers, not all of them. */
export type SpfIssueCode = (typeof ERROR_CODES)[number] | (typeof INCONCLUSIVE_CODES)[number] | 'void_possible';

export interface SpfIssue {
  code: SpfIssueCode;
  /** The record (or name) the problem is in. */
  domain: string;
  message: string;
  fix: string;
}

export const isSpfError = (i: SpfIssue): boolean => (ERROR_CODES as readonly string[]).includes(i.code);
export const isSpfUnread = (i: SpfIssue): boolean => (INCONCLUSIVE_CODES as readonly string[]).includes(i.code);

export interface SpfInclude {
  domain: string;
  via: 'include' | 'redirect';
  /** 1 for a term in the domain's own record. */
  depth: number;
  /** Lookups this term costs, itself included. */
  lookups: number;
}

export interface SpfProviderPath {
  provider: MailProvider;
  /** Lookups up to and including the provider's include: the least its mail needs. */
  min: number;
  /** Lookups after everything inside that include: the most its mail needs. */
  max: number;
  /** Problems found before the include was reached, and after everything inside it. */
  issuesBefore: number;
  issuesThrough: number;
}

export interface SpfAnalysis {
  /** Lookup-causing terms for a sender that matches nothing. A lower bound when not complete. */
  lookups: number;
  /** False when something could not be followed, so the count may be higher. */
  complete: boolean;
  /** A circular include: evaluation would never end, so the limit is always exceeded. */
  circular: boolean;
  /** Empty DNS answers for the IP version that meets the most of them. */
  voidLookups: number;
  voidByFamily: { ipv4: number; ipv6: number };
  includes: SpfInclude[];
  /** Providers the record lets pass, directly or through other records. */
  providers: SpfProviderPath[];
  /** Providers whose mail a "-", "~" or "?" include matches first, so nothing later can let it pass. */
  rejected: MailProvider[];
  /** In the order a receiver would meet them. */
  issues: SpfIssue[];
  usesPtr: boolean;
}

// ---------------------------------------------------------------------------
// Record syntax
// ---------------------------------------------------------------------------

type Mechanism = 'all' | 'include' | 'a' | 'mx' | 'ptr' | 'ip4' | 'ip6' | 'exists';
export interface SpfDirective {
  qualifier: '+' | '-' | '~' | '?';
  mechanism: Mechanism;
  /** The domain or address named, lower-cased without a trailing dot, or null for the current domain. */
  target: string | null;
}

export interface SpfRecord {
  directives: SpfDirective[];
  redirect: string | null;
  /** The first term that is not valid SPF; the whole record is then an error. */
  invalid: string | null;
}

export const isSpfText = (value: string): boolean => /^v=spf1(\s|$)/i.test(value.trim());

const hasMacro = (value: string) => value.includes('%');

function domainSpec(value: string): string | null {
  if (value === '' || value.length > 253) return null;
  if (hasMacro(value))
    return /^(?:[\x21-\x24\x26-\x7e]|%%|%_|%-|%\{[slodiphcrtv]\d*r?[.\-+,/_=]*\})+$/i.test(value)
      ? value.toLowerCase()
      : null;
  const name = value.replace(/\.$/, '').toLowerCase();
  const labels = name.split('.');
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9_-]{1,63}$/.test(l))) return null;
  return /^\d+$/.test(labels.at(-1) ?? '') ? null : name;
}

const isIpv4 = (v: string) => /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(v);

function isIpv6(value: string): boolean {
  let v = value;
  const v4 = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(v)?.[1];
  if (v4) {
    if (!isIpv4(v4)) return false;
    v = `${v.slice(0, -v4.length)}0:0`;
  }
  const halves = v.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap((h) => (h === '' ? [] : h.split(':')));
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return false;
  return halves.length === 2 ? groups.length <= 7 : groups.length === 8;
}

const within = (bits: string | undefined, max: number) => bits === undefined || Number(bits) <= max;

function directive(term: string): SpfDirective | null {
  const m = /^([+?~-])?(all|include|a|mx|ptr|ip4|ip6|exists)(?=$|[:/])(.*)$/i.exec(term);
  if (!m) return null;
  const qualifier = (m[1] ?? '+') as SpfDirective['qualifier'];
  const mechanism = (m[2] ?? '').toLowerCase() as Mechanism;
  const rest = m[3] ?? '';
  const made = (target: string | null): SpfDirective => ({ qualifier, mechanism, target });
  if (mechanism === 'all') return rest === '' ? made(null) : null;
  if (mechanism === 'ip4') {
    const ip = /^:([^/]+)(?:\/(\d{1,2}))?$/.exec(rest);
    return ip && isIpv4(ip[1] ?? '') && within(ip[2], 32) ? made(ip[1] ?? '') : null;
  }
  if (mechanism === 'ip6') {
    const ip = /^:([^/]+)(?:\/(\d{1,3}))?$/.exec(rest);
    return ip && isIpv6(ip[1] ?? '') && within(ip[2], 128) ? made((ip[1] ?? '').toLowerCase()) : null;
  }
  let spec = rest;
  if (mechanism === 'a' || mechanism === 'mx') {
    const cidr = /(?:\/(\d{1,2}))?(?:\/\/(\d{1,3}))?$/.exec(spec);
    if (cidr && cidr[0] !== '') {
      if (!within(cidr[1], 32) || !within(cidr[2], 128)) return null;
      spec = spec.slice(0, cidr.index);
    }
  }
  if (spec === '') return mechanism === 'include' || mechanism === 'exists' ? null : made(null);
  if (!spec.startsWith(':')) return null;
  const target = domainSpec(spec.slice(1));
  return target === null ? null : made(target);
}

export function parseSpf(text: string): SpfRecord {
  const out: SpfRecord = { directives: [], redirect: null, invalid: null };
  let exp = false;
  for (const term of text.trim().split(/\s+/).slice(1)) {
    const modifier = /^([a-z][a-z0-9_.-]*)=(.*)$/i.exec(term);
    let valid = true;
    if (modifier) {
      const name = (modifier[1] ?? '').toLowerCase();
      if (name === 'redirect') {
        const target = domainSpec(modifier[2] ?? '');
        valid = out.redirect === null && target !== null;
        out.redirect ??= target;
      } else if (name === 'exp') {
        valid = !exp && domainSpec(modifier[2] ?? '') !== null;
        exp = true;
      }
    } else {
      const d = directive(term);
      if (d) out.directives.push(d);
      else valid = false;
    }
    if (!valid) out.invalid ??= term.slice(0, 80);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

const FAMILIES = ['ipv4', 'ipv6'] as const;
type Family = (typeof FAMILIES)[number];
/** Null when the query or time budget ran out before the answer. */
type Addresses = Record<Family, SpfAddressLookup | null>;

/**
 * What a record does with a provider's own mail: the first term that matches it decides
 * (RFC 7208 4.6.2). `path` is null when "all" was that term.
 */
type Verdicts = Map<MailProvider, { qualifier: SpfDirective['qualifier']; path: SpfProviderPath | null }>;

/** DNS names and terms are untrusted text: printable characters only, bounded. */
const shown = (v: string) => v.replace(/[^\x21-\x7e]/g, '').slice(0, 120);

/**
 * Follow a domain's SPF record the way a receiver would for a sender that matches nothing. `root`
 * is the TXT answer already read for the domain itself.
 */
export async function analyseSpf(
  domain: string,
  root: TxtLookup,
  dns: SpfResolver,
  providers: readonly MailProvider[],
  options: { now?: () => number } = {},
): Promise<SpfAnalysis> {
  const now = options.now ?? Date.now;
  const started = now();
  const out: SpfAnalysis = {
    lookups: 0,
    complete: true,
    circular: false,
    voidLookups: 0,
    voidByFamily: { ipv4: 0, ipv6: 0 },
    includes: [],
    providers: [],
    rejected: [],
    issues: [],
    usesPtr: false,
  };
  const top = domain.toLowerCase().replace(/\.$/, '');
  const records = root.kind === 'found' ? root.records.filter(isSpfText) : [];
  // No record, or more than one, is judged from the domain's own answer.
  if (records.length !== 1) return out;

  let queries = 0;
  let stopped = false;
  const memo = new Map<string, Promise<unknown>>();
  /** One query per name and type; null when the query or time budget is used up. */
  const query = async <T>(key: string, run: () => Promise<T>): Promise<T | null> => {
    const known = memo.get(key);
    if (known) return (await known) as T;
    if (queries >= MAX_QUERIES || now() - started >= DEADLINE_MS) return null;
    queries += 1;
    const answer = run();
    memo.set(key, answer);
    return answer;
  };

  const problem = (code: SpfIssueCode, at: string, message: string, fix: string) => {
    if ((INCONCLUSIVE_CODES as readonly string[]).includes(code)) out.complete = false;
    if (!out.issues.some((i) => i.code === code && i.domain === at && i.message === message))
      out.issues.push({ code, domain: at, message, fix });
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    problem(
      'budget',
      top,
      'Checking stopped before every record was read, because the records need too many queries or too long.',
      'Simplify the SPF record, then check again.',
    );
  };
  const failed = (name: string, code: string) => {
    problem(
      'dns_failure',
      name,
      `The DNS lookup of ${name} did not finish (${shown(code)}).`,
      'Check again later. A lookup that keeps failing needs the owner of that name to fix its DNS.',
    );
  };

  // RFC 7208 4.6.4 limits "terms" whose lookups find nothing; some receivers count every empty
  // answer instead. A term that finds nothing at all is an error for both, so only that is confirmed.
  const emptyTerms = { ipv4: 0, ipv6: 0 };
  /** The name of the first empty answer over the limit, per IP version. */
  const overAt: { ipv4?: string; ipv6?: string } = {};
  const voidConfirmed = () => out.issues.some((i) => i.code === 'void_limit');
  const emptyAnswer = (family: Family, name: string) => {
    out.voidByFamily[family] += 1;
    if (out.voidByFamily[family] === SPF_VOID_LIMIT + 1) overAt[family] = shown(name);
    out.voidLookups = Math.max(out.voidByFamily.ipv4, out.voidByFamily.ipv6);
  };
  const emptyTerm = (family: Family, name: string) => {
    emptyTerms[family] += 1;
    if (voidConfirmed() || Math.min(emptyTerms.ipv4, emptyTerms.ipv6) <= SPF_VOID_LIMIT) return;
    problem(
      'void_limit',
      shown(name),
      `More than ${String(SPF_VOID_LIMIT)} lookups find nothing (the third is ${shown(name)}). Receivers then report an SPF error.`,
      'Remove the SPF terms that point at names with no records.',
    );
  };
  /** A TXT or MX answer with nothing in it is empty for every sending server. */
  const nothing = (name: string) => {
    for (const family of FAMILIES) {
      emptyAnswer(family, name);
      emptyTerm(family, name);
    }
  };

  /** A and AAAA for one name. A name that does not exist or cannot be read is not asked twice. */
  const addresses = async (name: string): Promise<Addresses> => {
    const v4 = await query(`a:${name}`, () => dns.address(name, 4));
    if (v4 === null || v4.kind === 'failed' || v4.kind === 'not_found') return { ipv4: v4, ipv6: v4 };
    return { ipv4: v4, ipv6: await query(`aaaa:${name}`, () => dns.address(name, 6)) };
  };
  /** Report what did not finish, count the empty answers and say for which IP versions there were any. */
  const judge = (name: string, answers: Addresses) => {
    const empty = { ipv4: false, ipv6: false };
    for (const family of FAMILIES) {
      const answer = answers[family];
      if (answer === null) stop();
      else if (answer.kind === 'failed') failed(shown(name), answer.code);
      else if (answer.kind !== 'found') {
        empty[family] = true;
        emptyAnswer(family, name);
      }
    }
    return empty;
  };
  const addressOf = async (name: string) => {
    const empty = judge(name, await addresses(name));
    for (const family of FAMILIES) if (empty[family]) emptyTerm(family, name);
  };
  /** "exists" asks for A records whichever IP version the sender uses (RFC 7208 5.7). */
  const existenceOf = async (name: string) => {
    const answer = await query(`a:${name}`, () => dns.address(name, 4));
    if (answer === null) stop();
    else if (answer.kind === 'failed') failed(shown(name), answer.code);
    else if (answer.kind !== 'found') nothing(name);
  };
  /** The address records of each server an MX answer names, read together. */
  const serverAddresses = async (name: string, hosts: string[]) => {
    const names = [...new Set(hosts.map((h) => h.toLowerCase().replace(/\.$/, '')).filter(Boolean))];
    const answers = await Promise.all(names.map(addresses));
    const allEmpty = { ipv4: names.length > 0, ipv6: names.length > 0 };
    // Judged in MX order, so the result does not depend on which answer arrived first.
    for (const [i, host] of names.entries()) {
      const empty = judge(host, answers[i] ?? { ipv4: null, ipv6: null });
      for (const family of FAMILIES) allEmpty[family] &&= empty[family];
    }
    for (const family of FAMILIES) if (allEmpty[family]) emptyTerm(family, name);
  };
  const mailServersOf = async (name: string) => {
    const answer = await query(`mx:${name}`, () => dns.mx(name));
    if (answer === null) stop();
    else if (answer.kind === 'failed') failed(name, answer.code);
    else if (answer.kind === 'not_found' || answer.kind === 'no_records') nothing(name);
    else if (answer.kind === 'mx') {
      const found = answer.count ?? answer.hosts.length;
      if (found > SPF_MX_LIMIT)
        problem(
          'mx_limit',
          name,
          `The "mx" term for ${name} finds ${String(found)} mail servers. SPF allows ${String(SPF_MX_LIMIT)}.`,
          'Replace the "mx" term with the sending addresses themselves (ip4 or ip6).',
        );
      // Past the lookup limit a receiver has already stopped, so no more addresses are read.
      else if (out.lookups <= SPF_LOOKUP_LIMIT) await serverAddresses(name, answer.hosts);
    }
  };

  const count = (): boolean => {
    if (out.lookups >= MAX_TERMS) {
      stop();
      return false;
    }
    out.lookups += 1;
    return true;
  };

  /** A later term never replaces an earlier decision about the same provider's mail. */
  const decide: (into: Verdicts, from: Verdicts) => void = (into, from) => {
    for (const [provider, verdict] of from) if (!into.has(provider)) into.set(provider, verdict);
  };

  /**
   * Follow an include or redirect and return what the record there does with each provider's mail.
   * `passes`: a match inside it still passes the sender.
   */
  const follow = async (
    target: string,
    via: SpfInclude['via'],
    stack: string[],
    passes: boolean,
  ): Promise<Verdicts> => {
    const verdicts: Verdicts = new Map();
    const name = shown(target);
    const term = via === 'include' ? `include:${name}` : `redirect=${name}`;
    const from = shown(stack.at(-1) ?? top);
    if (!count()) return verdicts;
    const node: SpfInclude = { domain: name, via, depth: stack.length, lookups: 1 };
    out.includes.push(node);
    const before = out.lookups;
    const provider = providers.find((p) => SPF_PROVIDER[p].include === target);
    const path = provider
      ? { provider, min: before, max: before, issuesBefore: out.issues.length, issuesThrough: out.issues.length }
      : null;
    // The provider's own include matches its mail, whatever following it finds.
    if (provider) verdicts.set(provider, { qualifier: '+', path });
    try {
      if (hasMacro(target)) {
        problem(
          'macro',
          from,
          `${term} in ${from} depends on who is sending, so it cannot be checked in advance.`,
          'Check with a test message that SPF passes.',
        );
        return verdicts;
      }
      if (stack.includes(target)) {
        out.circular = true;
        problem(
          'loop',
          from,
          `${term} in ${from} leads back to a record already being read, so receivers never finish and report an error.`,
          `Remove ${term} from ${from}.`,
        );
        return verdicts;
      }
      const answer = await query(`txt:${target}`, () => dns.txt(target));
      if (answer === null) {
        stop();
        return verdicts;
      }
      if (answer.kind === 'failed') {
        failed(name, answer.code);
        return verdicts;
      }
      const found = answer.kind === 'found' ? answer.records.filter(isSpfText) : [];
      if (answer.kind !== 'found') nothing(name);
      /** The provider's own record is unusable: its mail meets the error, whichever server sends. */
      const certain = () => {
        if (path) path.issuesBefore = out.issues.length;
      };
      if (found.length === 0) {
        problem(
          'missing_record',
          from,
          `${term} in ${from} points at ${name}, which publishes no SPF record. Receivers report an error.`,
          `Remove ${term} from ${from}, or correct the name with the service it belongs to.`,
        );
        certain();
        return verdicts;
      }
      if (found.length > 1) {
        problem(
          'multiple_records',
          name,
          `${name} publishes more than one SPF record. Receivers report an error.`,
          `The owner of ${name} must merge them. Until then, remove ${term} from ${from}.`,
        );
        certain();
        return verdicts;
      }
      const inner = await evaluate(found[0] ?? '', [...stack, target], passes);
      if (inner === null) certain();
      else decide(verdicts, inner);
      return verdicts;
    } finally {
      node.lookups = out.lookups - before + 1;
      if (path) {
        path.max = out.lookups;
        path.issuesThrough = out.issues.length;
      }
    }
  };

  /** Null when the record is rejected for its syntax. */
  const evaluate = async (text: string, stack: string[], passes: boolean): Promise<Verdicts | null> => {
    const verdicts: Verdicts = new Map();
    const here = stack.at(-1) ?? top;
    const record = parseSpf(text);
    // A receiver rejects the whole record before reading any of it.
    if (record.invalid !== null) {
      problem(
        'syntax',
        shown(here),
        `The SPF record of ${shown(here)} has a term that is not valid SPF: "${shown(record.invalid)}". Receivers report an error.`,
        `Correct or remove that term in the record of ${shown(here)}.`,
      );
      return null;
    }
    for (const d of record.directives) {
      if (stopped) return verdicts;
      if (d.mechanism === 'all') {
        if (d.qualifier === '+' && stack.length > 1 && passes)
          problem(
            'permissive_include',
            shown(here),
            `The record of ${shown(here)}, which yours points to, ends in "+all", so any server in the world can send as your domain.`,
            `Remove the term that leads to ${shown(here)}.`,
          );
        for (const p of providers) if (!verdicts.has(p)) verdicts.set(p, { qualifier: d.qualifier, path: null });
        // Nothing after "all" is ever read.
        break;
      }
      const target = d.target ?? here;
      if (d.mechanism === 'include') {
        // An include matches only on a pass inside it; fail, softfail and neutral there mean "no match" (5.2).
        for (const [provider, inner] of await follow(target, 'include', stack, passes && d.qualifier === '+'))
          if (inner.qualifier === '+' && !verdicts.has(provider))
            verdicts.set(provider, { qualifier: d.qualifier, path: inner.path });
      } else if (d.mechanism === 'a' || d.mechanism === 'mx' || d.mechanism === 'exists' || d.mechanism === 'ptr') {
        if (!count()) return verdicts;
        // "ptr" and macros depend on the sender: they cost a lookup, but whether it finds anything is unknown.
        if (d.mechanism === 'ptr') out.usesPtr = true;
        else if (hasMacro(target)) continue;
        else if (d.mechanism === 'mx') await mailServersOf(target);
        // Past the lookup limit a receiver has already stopped, so no more addresses are read.
        else if (out.lookups <= SPF_LOOKUP_LIMIT) await (d.mechanism === 'a' ? addressOf(target) : existenceOf(target));
      }
    }
    // "redirect" is used only when the record has no "all" anywhere.
    if (!stopped && record.redirect !== null && !record.directives.some((d) => d.mechanism === 'all'))
      decide(verdicts, await follow(record.redirect, 'redirect', stack, passes));
    return verdicts;
  };

  for (const [provider, { qualifier, path }] of (await evaluate(records[0] ?? '', [top], true)) ?? []) {
    if (!path) continue;
    if (qualifier === '+') out.providers.push(path);
    // A record that could not be read before that term might already have let the mail pass.
    else if (!out.issues.slice(0, path.issuesBefore).some(isSpfUnread)) out.rejected.push(provider);
  }
  out.providers.sort((a, b) => a.min - b.min);

  const over = FAMILIES.filter((family) => out.voidByFamily[family] > SPF_VOID_LIMIT);
  if (!voidConfirmed() && over.length > 0) {
    const family = over[0] ?? 'ipv4';
    const sender = over.length > 1 ? '' : ` when the sending server uses ${family === 'ipv4' ? 'IPv4' : 'IPv6'}`;
    const name = overAt[family] ?? shown(top);
    problem(
      'void_possible',
      name,
      `Some receivers can report an SPF error${sender}: more than ${String(SPF_VOID_LIMIT)} DNS lookups find nothing (the third is ${name}). Mail not matched before then gets the error.`,
      'Replace the "a" and "mx" terms with the sending addresses themselves (ip4 or ip6), or publish the missing A or AAAA records.',
    );
  }
  return out;
}
