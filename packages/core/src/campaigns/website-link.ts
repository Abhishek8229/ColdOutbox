import { ATTRIBUTION_CODE, normalizeSiteHost } from './attribution.ts';
import { isShortenerHost } from './quality.ts';
import { everyLink } from './template.ts';
import type { EmailStructure, StructureCategory } from './writing.ts';

/**
 * Mailbox-specific website links (optional, two-level opt-in).
 *
 * 1. Under Mailboxes, an owner may give a sending mailbox one direct HTTPS
 *    link to their own website with one static reference code, for example
 *    https://portfolio.example/?ref=m1. Off for every mailbox until set up.
 * 2. A campaign separately chooses to use these links. Its drafts then use
 *    the placeholder {{portfolio_link}}, which the mailbox that actually sends
 *    the message fills with its own link before the person approves it.
 *
 * The code names the mailbox, never the recipient: no per-recipient value,
 * no redirect, no shortener, no pixel, no other parameter. Visits to the
 * website are aggregate and indirect; they never prove inbox placement or
 * that a particular person read or clicked anything.
 */

// A literal, not built from template.ts: this module is part of an import cycle (settings, writing).
export const WEBSITE_LINK_PLACEHOLDER = '{{portfolio_link}}';
export const WEBSITE_LINK_MAX = 300;

// Redirect and link-wrapping services, in addition to shorteners: the destination must be the website itself.
const REDIRECT_HOSTS = new Set([
  'l.facebook.com',
  'lm.facebook.com',
  'l.instagram.com',
  'out.reddit.com',
  'href.li',
  'safelinks.protection.outlook.com',
  'urldefense.com',
  'urldefense.proofpoint.com',
  't.umblr.com',
  'click.redditmail.com',
  'away.vk.com',
  'r.search.yahoo.com',
  'googleadservices.com',
  'doubleclick.net',
]);
const REDIRECT_PATH = /^\/(?:url|redirect|redir|out|away|goto|click|track|tracking|r|l)(?:[/.]|$)/i;
// Anything that would make the link differ per person: placeholders, notes, email addresses.
const PER_PERSON = /\{\{|\}\}|\[\[|\]\]|\{|\}|@|%40|%7b|%7d/i;

export type WebsiteLinkError =
  | 'empty'
  | 'too_long'
  | 'invalid'
  | 'https'
  | 'credentials'
  | 'port'
  | 'host'
  | 'redirect'
  | 'per_person'
  | 'other_site'
  | 'fragment'
  | 'ref_missing'
  | 'ref_repeated'
  | 'ref_invalid'
  | 'other_params';

export const WEBSITE_LINK_ERROR_TEXT: Record<WebsiteLinkError, string> = {
  empty: 'Enter the full website link, for example https://portfolio.example/?ref=m1.',
  too_long: 'The link is too long. Use at most 300 characters.',
  invalid: 'This is not a valid web address. Check for spaces or missing parts.',
  https: 'Use a secure link that starts with https://.',
  credentials: 'Remove the user name or password from the link.',
  port: 'Remove the port number from the link.',
  host: 'Use a public website name, for example portfolio.example. IP addresses and local names are not accepted.',
  redirect: 'Link directly to your website. Shortened, redirect and link-in-bio links are not accepted.',
  per_person:
    'The link must be the same for everyone this mailbox writes to. Remove placeholders, email addresses and braces.',
  other_site: 'Use your workspace website set in Workspace settings, Website attribution.',
  fragment: 'Remove the part after # from the link.',
  ref_missing: 'Add one reference code at the end, for example ?ref=m1.',
  ref_repeated: 'Use exactly one ref parameter.',
  ref_invalid:
    'The reference code may use 1 to 32 lower-case letters, digits or hyphens, starting with a letter or digit.',
  other_params: 'Only the ref parameter is allowed. Remove every other parameter, such as utm_source.',
};

export type ParsedWebsiteLink =
  { ok: true; url: string; host: string; code: string } | { ok: false; error: WebsiteLinkError; message: string };

const fail = (error: WebsiteLinkError): ParsedWebsiteLink => ({
  ok: false,
  error,
  message: WEBSITE_LINK_ERROR_TEXT[error],
});

/**
 * Check a mailbox's website link as typed and return its one canonical form:
 * https, the host in lower case, the path as written and exactly one
 * `ref=<code>`. `approvedHost` is the workspace's website (Workspace
 * settings) when one is set: then the link must point to it (or its www.).
 */
export function parseWebsiteLink(input: string, approvedHost: string | null = null): ParsedWebsiteLink {
  const raw = input.trim();
  if (!raw) return fail('empty');
  if (raw.length > WEBSITE_LINK_MAX) return fail('too_long');
  if (/\s/.test(raw)) return fail('invalid');
  if (!/^https:\/\//i.test(raw)) return fail('https');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return fail('invalid');
  }
  if (u.protocol !== 'https:') return fail('https');
  if (u.username || u.password) return fail('credentials');
  if (u.port) return fail('port');
  const host = normalizeSiteHost(u.hostname);
  if (!host) return fail('host');
  if (isShortenerHost(host) || REDIRECT_HOSTS.has(host) || REDIRECT_PATH.test(u.pathname)) return fail('redirect');
  if (PER_PERSON.test(raw)) return fail('per_person');
  if (approvedHost && host !== approvedHost) return fail('other_site');
  if (u.hash && u.hash !== '#') return fail('fragment');
  const keys = [...u.searchParams.keys()];
  const refs = keys.filter((k) => k === 'ref');
  if (refs.length === 0) return keys.length > 0 ? fail('other_params') : fail('ref_missing');
  if (refs.length > 1) return fail('ref_repeated');
  if (keys.length > 1) return fail('other_params');
  const code = (u.searchParams.get('ref') ?? '').trim().toLowerCase();
  if (!ATTRIBUTION_CODE.test(code)) return fail('ref_invalid');
  // "https://site.example?ref=m1" stays without the slash; a path stays exactly as written.
  const typedSlash = /^https:\/\/[^/?#]+\//i.test(raw);
  const path = u.pathname === '/' && !typedSlash ? '' : u.pathname;
  return { ok: true, url: `https://${u.hostname.toLowerCase()}${path}?ref=${code}`, host, code };
}

/** The link without https://, for compact tables. */
export const displayWebsiteLink = (url: string): string => url.replace(/^https:\/\//i, '');

/** The same link with another reference code (when an owner renames a mailbox's code). */
export function withReferenceCode(url: string, code: string): string | null {
  const at = url.indexOf('?');
  if (at < 0 || !ATTRIBUTION_CODE.test(code)) return null;
  return `${url.slice(0, at)}?ref=${code}`;
}

// ---------------------------------------------------------------------------
// The placeholder in drafts
// ---------------------------------------------------------------------------

const PLACEHOLDER = /\{\{\s*portfolio_link\s*(?:\|[^{}]*)?\}\}/gi;
// Near misses that would go out unrendered or be read as another field.
const NEAR_MISS =
  /\{+\s*(?:portfolio|website|site)[\s_-]*(?:link|url)?\s*\}+|\[+\s*(?:portfolio|website)[\s_-]*(?:link|url)\s*\]+|<\s*portfolio[\s_-]*link\s*>|\bportfolio_link\b/i;

/** How often the exact {{portfolio_link}} placeholder appears. */
export const countWebsitePlaceholders = (text: string): number => (text.match(PLACEHOLDER) ?? []).length;

/** A malformed or renamed version of the placeholder ({portfolio_link}, {{website_link}}, [portfolio link]), or null. */
export function malformedWebsitePlaceholder(text: string): string | null {
  const rest = text.replace(PLACEHOLDER, '');
  return NEAR_MISS.exec(rest)?.[0].slice(0, 60) ?? null;
}

/** Put the placeholder back where a resolved link stands, so a sender-specific link never leaves for a writer. */
export const maskWebsiteLink = (text: string, url: string | null): string =>
  url ? text.split(url).join(WEBSITE_LINK_PLACEHOLDER) : text;

const hostOf = (link: string): URL | null => {
  try {
    return new URL(link.startsWith('www.') ? `https://${link}` : link);
  } catch {
    return null;
  }
};

const sameLink = (a: string, b: string): boolean => {
  const x = hostOf(a);
  const y = hostOf(b);
  return x !== null && y !== null && x.href.toLowerCase() === y.href.toLowerCase();
};

export type WebsiteLinkProblem = 'website_link_repeated' | 'website_link_foreign' | 'website_link_missing';

/**
 * Problems of a rendered message's website links. `own` is the sending
 * mailbox's own link (null when it has none); `hosts` are the websites of
 * every mailbox link in the workspace. Another link to one of those
 * websites that carries a `ref` code is never this mailbox's to send.
 */
export function websiteLinkProblems(
  body: string,
  own: string | null,
  hosts: ReadonlySet<string>,
): WebsiteLinkProblem[] {
  const out: WebsiteLinkProblem[] = [];
  const links = everyLink(body);
  if (own && links.filter((l) => sameLink(l, own)).length > 1) out.push('website_link_repeated');
  for (const l of links) {
    if (own && sameLink(l, own)) continue;
    const u = hostOf(l);
    if (!u) continue;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (hosts.has(host) && [...u.searchParams.keys()].some((k) => k.toLowerCase() === 'ref')) {
      out.push('website_link_foreign');
      break;
    }
  }
  return out;
}

/**
 * The last check before a campaign message is handed over: no placeholder
 * left, the sender's own link at most once, no other mailbox's link. Null
 * when the message may go.
 */
export function websiteLinkHold(
  body: string,
  own: string | null,
  hosts: ReadonlySet<string>,
): 'unresolved' | WebsiteLinkProblem | null {
  if (countWebsitePlaceholders(body) > 0 || malformedWebsitePlaceholder(body)) return 'unresolved';
  return websiteLinkProblems(body, own, hosts)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Email structures with the link
// ---------------------------------------------------------------------------

const L = WEBSITE_LINK_PLACEHOLDER;

/** Wording per predefined structure, written for its purpose. Placed before the closing question. */
export const PRESET_LINK_SENTENCES: Readonly<Record<string, string>> = {
  'job-direct-enquiry': `You can explore my projects and technical experience here: ${L}`,
  'job-project-led': `You can explore this project and my other work at ${L}.`,
  'job-skills-alignment': `Examples of my work are available at ${L}.`,
  'job-referral-request': `I've shared my portfolio here for additional context: ${L}`,
  'job-recruiter-short': `My portfolio: ${L}`,
  'job-value-first': `You can see more of my work at ${L}.`,
  'product-problem-first': `You can see how it works at ${L}.`,
  'product-role-relevance': `A short overview is at ${L}.`,
  'product-customer-story': `More details are on our website: ${L}`,
  'product-trial-offer': `You can find the details here: ${L}`,
  'product-short-question': `More about it: ${L}`,
  'service-audit-offer': `You can read more about how I work at ${L}.`,
  'service-outcome': `More examples of my work are at ${L}.`,
  'service-observation': `You can see similar work I have done at ${L}.`,
  'service-case-study': `You can find more of our work at ${L}.`,
  'service-local-intro': `You can find an overview of what I offer at ${L}.`,
  'freelance-portfolio': `You can see these and other projects at ${L}.`,
  'freelance-availability': `My recent work is at ${L}.`,
  'freelance-small-project': `Examples of similar work are at ${L}.`,
  'freelance-agency-partner': `My portfolio is at ${L} if you would like to see the quality of my work.`,
  'freelance-referral': `You can see my work at ${L}.`,
  'network-advice': `If it helps to know more about me, my work is at ${L}.`,
  'network-coffee-chat': `A little more about me: ${L}`,
  'network-shared-interest': `You can see what I have been working on at ${L}.`,
  'network-thank-you': `More about my work: ${L}`,
  'network-introduction-request': `For context, my work is at ${L}.`,
  'partner-mutual-benefit': `You can learn more about us at ${L}.`,
  'partner-integration': `You can learn more about our product at ${L}.`,
  'partner-co-marketing': `You can get a feel for our audience and content at ${L}.`,
  'partner-referral': `More about what we do: ${L}`,
  'partner-community': `You can find more about it at ${L}.`,
  'general-introduction': `You can find more about me at ${L}.`,
  'general-request': `For context, you can find more about me at ${L}.`,
  'general-feedback': `You can take a first look at ${L}.`,
  'general-event-invite': `The details are at ${L}.`,
  'general-reconnect': `You can see what I have been up to at ${L}.`,
};

/** Structures whose closing paragraph reads better before the link: the link goes last. */
const LINK_LAST = new Set(['product-short-question']);

/** A suggested sentence for your own structures, by outreach type. Editable before it is added. */
export const CATEGORY_LINK_SENTENCES: Readonly<Record<StructureCategory, string>> = {
  job: `You can explore my projects and experience at ${L}.`,
  product_sales: `You can see how it works at ${L}.`,
  service_sales: `You can see examples of my work at ${L}.`,
  freelancing: `You can see my recent work at ${L}.`,
  networking: `A little more about me: ${L}`,
  partnerships: `You can learn more about us at ${L}.`,
  general: `You can find more at ${L}.`,
};

const ALL_SENTENCES = new Set([...Object.values(PRESET_LINK_SENTENCES), ...Object.values(CATEGORY_LINK_SENTENCES)]);

export interface StructureSource {
  category: StructureCategory;
  source?: { kind: string; id: string | null } | null;
}

/** The sentence for a structure: its own for a predefined one, else the outreach type's suggestion. */
export function websiteLinkSentence(s: StructureSource): string {
  const own = s.source?.kind === 'preset' && s.source.id ? PRESET_LINK_SENTENCES[s.source.id] : undefined;
  return own ?? CATEGORY_LINK_SENTENCES[s.category];
}

const paragraphsOf = (body: string): string[] =>
  body
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((p) => p.replace(/^\n+|\n+$/g, ''))
    .filter((p) => p.trim() !== '');

/**
 * The body with the sentence as its own paragraph: before the closing
 * paragraph (usually the question) when there are at least three, else at
 * the end. A body that already has the placeholder is returned unchanged,
 * so the link never appears twice.
 */
export function withWebsiteLink(body: string, sentence: string, last = false): string {
  if (countWebsitePlaceholders(body) > 0 || !sentence.trim()) return body;
  const paras = paragraphsOf(body);
  if (paras.length === 0) return sentence.trim();
  const at = !last && paras.length >= 3 ? paras.length - 1 : paras.length;
  return [...paras.slice(0, at), sentence.trim(), ...paras.slice(at)].join('\n\n');
}

/**
 * The body without a sentence ColdOutbox added. Only a paragraph that is
 * exactly one of the suggested sentences is removed; everything a person
 * wrote, including a sentence they reworded, stays.
 */
export function withoutWebsiteLink(body: string): string {
  const paras = paragraphsOf(body);
  const kept = paras.filter((p) => !ALL_SENTENCES.has(p.trim()));
  return kept.length === paras.length ? body : kept.join('\n\n');
}

/**
 * A structure as shown and used while a campaign uses mailbox website links
 * (on) or not (off). Only the initial email changes; follow-ups keep their
 * text, so the link is not repeated in every email. The reusable structure
 * itself is never changed: callers get a copy.
 */
export function adaptStructure<T extends EmailStructure & Partial<StructureSource>>(s: T, on: boolean): T {
  const id = s.source?.kind === 'preset' ? (s.source.id ?? '') : '';
  const body = on ? withWebsiteLink(s.body, websiteLinkSentence(s), LINK_LAST.has(id)) : withoutWebsiteLink(s.body);
  return body === s.body ? s : { ...s, body };
}
