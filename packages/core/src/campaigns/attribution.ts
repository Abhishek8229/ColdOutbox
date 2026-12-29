/**
 * Website attribution (aggregate, per sending mailbox). When a workspace owner
 * names one website and turns attribution on, links to that website in a
 * campaign message carry `?ref=<code>`, where the code belongs to the mailbox
 * that actually sends the message. Simple Analytics records `ref` as the
 * visit's referrer, so visits can be counted per mailbox and domain.
 *
 * What it never does: no per-recipient identifier, no pixel, no redirect, no
 * shortener, no change to any other website's link, to email addresses, to
 * quoted lines (starting with ">") or to a link that already names its own
 * `ref` or `utm_source`.
 *
 * Plain text cannot show one text and link somewhere else, so the plain-text
 * part either keeps the text exactly as written (no code; most mail programs
 * show the HTML part instead) or shows the full link with its code.
 */

export const ATTRIBUTION_PARAM = 'ref';
export const ATTRIBUTION_CODE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const PLAIN_TEXT_MODES = ['as_written', 'full_url'] as const;
export type PlainTextMode = (typeof PLAIN_TEXT_MODES)[number];

export interface AttributionSite {
  /** Lower-case host without www., for example example.com. */
  host: string;
  plainText: PlainTextMode;
}

const HOST = /^(?=.{3,253}$)(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/;

/**
 * The website a person typed ("https://www.example.com/", "Example.com"), as
 * a bare lower-case host, or null when it is not a public host name.
 */
export function normalizeSiteHost(input: string): string | null {
  let value = input.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/^https?:\/\//, '');
  value = value.split(/[/?#]/)[0] ?? '';
  value = value.replace(/:\d+$/, '').replace(/\.$/, '');
  if (value.startsWith('www.')) value = value.slice(4);
  if (!HOST.test(value)) return null;
  if (/^\d+(\.\d+){3}$/.test(value) || value.endsWith('.local') || value === 'localhost') return null;
  return value;
}

/** A sensible first code: d<domain number>m<mailbox number in that domain>, for example d1m2. */
export const suggestedCode = (domainIndex: number, mailboxIndex: number): string =>
  `d${String(domainIndex)}m${String(mailboxIndex)}`;

export const isAttributionCode = (value: string): boolean => ATTRIBUTION_CODE.test(value);

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface SiteMention {
  /** Offsets in the text. */
  start: number;
  end: number;
  /** The text as written, for example example.com or https://example.com/work. */
  text: string;
  /** The destination with the code, or null when the link is left exactly as written. */
  href: string | null;
  /** Why it is left as written. */
  skipped: 'own_attribution' | 'quoted' | null;
}

const TRAILING = /[.,;:!?'"]+$/;

function siteRegex(host: string): RegExp {
  // Not after a letter, digit, @, dot, slash or hyphen: so never an email address, a
  // subdomain other than www. or a path on another website. Not followed by more host.
  return new RegExp(
    `(?<![\\w@./-])(https?:\\/\\/)?(www\\.)?${escapeRegex(host)}(?![\\w-]|\\.[\\w-])(:\\d{1,5})?(\\/[^\\s<>"'\`]*|[?#][^\\s<>"'\`]*)?`,
    'gi',
  );
}

function withCode(
  scheme: string | undefined,
  www: string | undefined,
  host: string,
  port: string | undefined,
  rest: string,
  code: string,
): string {
  const hashAt = rest.indexOf('#');
  const beforeHash = hashAt >= 0 ? rest.slice(0, hashAt) : rest;
  const hash = hashAt >= 0 ? rest.slice(hashAt) : '';
  const queryAt = beforeHash.indexOf('?');
  const path = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : '';
  const params = query ? `${query.replace(/&+$/, '')}&` : '';
  return `${(scheme ?? 'https://').toLowerCase()}${(www ?? '').toLowerCase()}${host}${port ?? ''}${path || '/'}?${params}${ATTRIBUTION_PARAM}=${encodeURIComponent(code)}${hash}`;
}

function hasOwnAttribution(rest: string): boolean {
  const query = rest.split('#')[0]?.split('?')[1] ?? '';
  return query
    .split('&')
    .map((p) => decodeSafe(p.split('=')[0] ?? '').toLowerCase())
    .some((k) => k === ATTRIBUTION_PARAM || k === 'utm_source');
}

function decodeSafe(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** Every mention of the website in the text, with the destination it gets for this code. */
export function findSiteMentions(text: string, host: string, code: string): SiteMention[] {
  const out: SiteMention[] = [];
  if (!host) return out;
  let lineStart = 0;
  for (const line of text.split('\n')) {
    const quoted = /^\s*>/.test(line);
    const re = siteRegex(host);
    for (let m = re.exec(line); m; m = re.exec(line)) {
      let raw = m[0];
      let rest = m[4] ?? '';
      // Trailing punctuation ends a sentence, not the link. A closing bracket belongs to the link only when it opened one.
      const trail = TRAILING.exec(rest)?.[0] ?? '';
      if (trail) {
        rest = rest.slice(0, -trail.length);
        raw = raw.slice(0, -trail.length);
      }
      while (rest.endsWith(')') && (rest.match(/\(/g) ?? []).length < (rest.match(/\)/g) ?? []).length) {
        rest = rest.slice(0, -1);
        raw = raw.slice(0, -1);
      }
      const start = lineStart + m.index;
      const own = hasOwnAttribution(rest);
      out.push({
        start,
        end: start + raw.length,
        text: raw,
        href: quoted || own ? null : withCode(m[1], m[2], host, m[3], rest, code),
        skipped: quoted ? 'quoted' : own ? 'own_attribution' : null,
      });
    }
    lineStart += line.length + 1;
  }
  return out;
}

/** The distinct destinations the message gets, for previews and the approval fingerprint. */
export function attributedLinks(text: string, host: string, code: string): string[] {
  return [...new Set(findSiteMentions(text, host, code).flatMap((m) => (m.href ? [m.href] : [])))];
}

const GENERIC_LINK = /\b(?:https?:\/\/|www\.)[^\s<>()"']+[^\s<>()"'.,;:!?]/gi;

const esc = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** One line of text as HTML: the website's mentions linked with the code, other links linked as written. */
function lineHtml(line: string, mentions: SiteMention[], offset: number): string {
  const spans: { start: number; end: number; html: string }[] = [];
  for (const m of mentions) {
    if (m.start < offset || m.end > offset + line.length || !m.href) continue;
    spans.push({ start: m.start - offset, end: m.end - offset, html: `<a href="${esc(m.href)}">${esc(m.text)}</a>` });
  }
  for (const g of line.matchAll(GENERIC_LINK)) {
    const start = g.index;
    const end = start + g[0].length;
    if (spans.some((s) => start < s.end && end > s.start)) continue;
    const href = g[0].toLowerCase().startsWith('www.') ? `https://${g[0]}` : g[0];
    spans.push({ start, end, html: `<a href="${esc(href)}">${esc(g[0])}</a>` });
  }
  spans.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += esc(line.slice(at, s.start)) + s.html;
    at = s.end;
  }
  return out + esc(line.slice(at));
}

export interface AttributedMessage {
  /** The plain-text part. */
  text: string;
  /** The HTML part, or null when nothing in the message links to the website. */
  html: string | null;
  links: string[];
}

/**
 * The message as sent: `body` (the approved text) gets the code on links to
 * the website; `tail` (the fixed opt-out footer) is never changed. Without a
 * mention that gets a code, the message stays plain text only, exactly as
 * before.
 */
export function attributeMessage(body: string, tail: string, site: AttributionSite, code: string): AttributedMessage {
  const mentions = findSiteMentions(body, site.host, code).filter((m) => m.href);
  return linkMentions(body, tail, site.plainText, mentions);
}

/**
 * A Compose email under the sending mailbox's own approved link: a mention of the website alone (no path or
 * query of its own) links to exactly that link; anything else, and every other link, stays as written.
 */
export function composeWebsiteMessage(
  body: string,
  tail: string,
  site: AttributionSite,
  link: string,
): AttributedMessage {
  const bare = new RegExp(`^(https?://)?(www\\.)?${escapeRegex(site.host)}/?$`, 'i');
  const mentions = findSiteMentions(body, site.host, 'x')
    .filter((m) => m.href && bare.test(m.text))
    .map((m) => ({ ...m, href: link }));
  return linkMentions(body, tail, site.plainText, mentions);
}

/** A link to the website in the text that carries another mailbox's reference code, or null. */
export function otherMailboxReference(
  body: string,
  host: string,
  own: string | null,
  others: ReadonlySet<string>,
): string | null {
  for (const m of findSiteMentions(body, host, 'x')) {
    const ref = /[?&]ref=([^&#]*)/i.exec(m.text)?.[1];
    if (ref === undefined) continue;
    const code = decodeSafe(ref).toLowerCase();
    if (code !== own && others.has(code)) return m.text;
  }
  return null;
}

function linkMentions(
  body: string,
  tail: string,
  plainText: PlainTextMode,
  mentions: SiteMention[],
): AttributedMessage {
  const full = `${body}${tail}`;
  if (mentions.length === 0) return { text: full, html: null, links: [] };
  let text = body;
  if (plainText === 'full_url') {
    for (const m of [...mentions].reverse()) text = text.slice(0, m.start) + (m.href ?? m.text) + text.slice(m.end);
  }
  // Mentions lie inside the body, which is the start of the full text, so their offsets hold for it.
  const lines: string[] = [];
  let offset = 0;
  for (const line of full.split('\n')) {
    lines.push(lineHtml(line, mentions, offset));
    offset += line.length + 1;
  }
  const bodyHtml = lines.join('<br>\n');
  return {
    text: `${text}${tail}`,
    html: `<!doctype html><html><head><meta charset="utf-8"></head><body><div dir="auto">${bodyHtml}</div></body></html>`,
    links: [...new Set(mentions.map((m) => m.href ?? ''))],
  };
}

/** What the approval covers about attribution: null when nothing in the draft gets a code. */
export function attributionFingerprintPart(
  body: string,
  site: AttributionSite | null,
  code: string | null,
): string | null {
  if (!site || !code) return null;
  const links = attributedLinks(body, site.host, code);
  return links.length === 0 ? null : JSON.stringify(['attr-v1', site.plainText, links]);
}
