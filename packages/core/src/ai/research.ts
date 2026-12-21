import { decodeEntities } from '../mail/content.ts';

/**
 * Optional company research (2.10). Only a company the user supplied, only
 * from a public page the user named, and only short sentences found verbatim
 * on that page, each kept with its source address and retrieval time. No
 * model is involved, so nothing is invented and no draft units are used. A
 * person approves each fact before a draft may use it. Nothing about people
 * is collected: sentences with email addresses or phone numbers are dropped.
 */

export const MAX_FACTS = 8;
export const MAX_FACT_CHARS = 300;
export const RESEARCH_MAX_BYTES = 512 * 1024;

// Control, zero-width and direction characters that could hide text in a fact.
// eslint-disable-next-line no-control-regex -- matching control characters is the point here
const HIDDEN = /[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

const clean = (v: string) =>
  decodeEntities(v.replace(/<[^>]*>/g, ' '))
    .replace(HIDDEN, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const PERSONAL = /[^\s@]+@[^\s@]+\.[a-z]{2,}|\+?\d[\d\s().-]{7,}\d/i;
const NOISE =
  /\b(cookie|javascript|browser|subscribe|newsletter|sign in|log in|privacy policy|terms of|all rights reserved|copyright|click here|menu)\b/i;
/** Text written to steer a model is never kept as a fact (untrusted content, OWASP LLM01). */
const INSTRUCTION =
  /\b(ignore (all |any )?(previous|prior|above|earlier) (instructions|prompts?)|system prompt|you are (an? |the )?(ai|assistant|language model)|disregard (the )?(rules|instructions))\b/i;

export interface ExtractedPage {
  title: string | null;
  facts: string[];
}

/**
 * Sentences from a page's title, description and paragraphs. Scripts,
 * styles, navigation and forms are dropped first; nothing on the page is
 * executed or followed.
 */
export function extractFacts(html: string): ExtractedPage {
  const source = html.slice(0, RESEARCH_MAX_BYTES);
  const stripped = source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|nav|footer|header|form|iframe|object)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(stripped);
  const title = titleMatch?.[1] ? clean(titleMatch[1]).slice(0, 200) || null : null;
  const candidates: string[] = [];
  const meta =
    /<meta[^>]+name=["']description["'][^>]*content=["']([^"']{10,600})["']/i.exec(stripped) ??
    /<meta[^>]+content=["']([^"']{10,600})["'][^>]*name=["']description["']/i.exec(stripped);
  if (meta?.[1]) candidates.push(clean(meta[1]));
  const blocks = /<(p|li|h1|h2|blockquote)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  for (const m of stripped.matchAll(blocks)) {
    const text = clean(m[2] ?? '');
    if (text) candidates.push(text);
    if (candidates.length > 200) break;
  }
  // Plain-text pages: paragraphs separated by blank lines.
  if (!/<[a-z]/i.test(source)) for (const p of source.split(/\n\s*\n/)) candidates.push(clean(p));
  const facts: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    for (const sentence of c.split(/(?<=[.!?])\s+(?=[A-Z0-9“"])/)) {
      const s = sentence.trim();
      if (s.length < 40 || s.length > MAX_FACT_CHARS) continue;
      if (PERSONAL.test(s) || NOISE.test(s) || INSTRUCTION.test(s)) continue;
      if (!/[a-z]{3}/i.test(s) || s.split(' ').length < 6) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      facts.push(s);
      if (facts.length >= MAX_FACTS) return { title, facts };
    }
  }
  return { title, facts };
}

export const RESEARCH_STATES = ['queued', 'done', 'failed', 'unavailable'] as const;
export type ResearchState = (typeof RESEARCH_STATES)[number];

export const RESEARCH_FAILURES = [
  'not_https',
  'blocked_address',
  'not_found',
  'timeout',
  'too_large',
  'wrong_type',
  'too_many_redirects',
  'http_error',
  'no_facts',
  'disabled',
  'not_simulated',
] as const;
export type ResearchFailure = (typeof RESEARCH_FAILURES)[number];

export const RESEARCH_FAILURE_TEXT: Record<ResearchFailure, string> = {
  not_https: 'Only public https pages can be read.',
  blocked_address: 'That address points to a private or internal network, so it is never fetched.',
  not_found: 'The page could not be found.',
  timeout: 'The page took too long to answer.',
  too_large: 'The page is larger than ColdOutbox reads.',
  wrong_type: 'The address is not a web page or plain text.',
  too_many_redirects: 'The page redirected too many times.',
  http_error: 'The site answered with an error.',
  no_facts: 'No usable sentences were found. Nothing is claimed about this company.',
  disabled: 'Company research is turned off on this server (COMPANY_RESEARCH=off).',
  not_simulated:
    'In simulated mode only reserved example domains (example.com, example.org, example.net, *.example) are read.',
};

/** A user-supplied address normalised for research, or null when it is not a usable https URL. */
export function researchUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > 500) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  url.hash = '';
  return url.toString();
}
