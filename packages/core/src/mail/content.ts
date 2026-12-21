import { truncate } from '../leads/text.ts';

/**
 * Incoming message content is untrusted (AGENTS.md). ColdOutbox keeps message
 * bodies as plain text only and the web app renders them as text, never as
 * HTML: no markup, scripts, styles, forms, frames, images or other remote
 * resources survive, so nothing can run and nothing can call home when a
 * person reads a conversation. Links stay visible text and are not made
 * clickable.
 */

/** Longest body kept per message, in characters. Longer bodies are cut and marked. */
export const MAX_BODY_CHARS = 60_000;
/** Longest preview shown in lists. */
export const PREVIEW_CHARS = 180;

// C0 controls except tab and newline, DEL, C1 controls.
// eslint-disable-next-line no-control-regex -- removing control characters is the purpose
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Bidirectional overrides and isolates can make text read differently from what it is.
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
// Zero-width characters other than the joiner some scripts need.
const ZERO_WIDTH = /[\u200B\u200C\u200E\u200F\u2060-\u2064\uFEFF]/g;

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

/** Elements whose content is never text a person wrote. */
const SKIP_CONTENT = new Set([
  'script',
  'style',
  'head',
  'title',
  'noscript',
  'template',
  'svg',
  'math',
  'object',
  'iframe',
  'xml',
]);
const BLOCK = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'blockquote',
  'pre',
  'table',
  'tr',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
]);

/**
 * Convert an HTML body to readable plain text in one linear pass. Tags are
 * removed, never interpreted. A malformed document only yields odd text.
 */
export function htmlToText(html: string): string {
  const source = html.length > MAX_BODY_CHARS * 4 ? html.slice(0, MAX_BODY_CHARS * 4) : html;
  let out = '';
  let i = 0;
  let skipping: string | null = null;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      if (!skipping) out += source.slice(i);
      break;
    }
    if (!skipping) out += source.slice(i, lt);
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    const gt = source.indexOf('>', lt + 1);
    if (gt === -1) break;
    const tag = /^<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9:-]{0,30})/.exec(source.slice(lt, Math.min(gt + 1, lt + 40)));
    i = gt + 1;
    if (!tag) continue;
    const closing = tag[1] === '/';
    const name = (tag[2] ?? '').toLowerCase();
    if (skipping) {
      if (closing && name === skipping) skipping = null;
      continue;
    }
    if (!closing && SKIP_CONTENT.has(name) && !source.slice(lt, gt).endsWith('/')) {
      skipping = name;
      continue;
    }
    if (name === 'br') out += '\n';
    else if (name === 'li' && !closing) out += '\n- ';
    else if (name === 'td' || name === 'th') out += closing ? '' : ' ';
    else if (BLOCK.has(name)) out += '\n';
  }
  return decodeEntities(out);
}

/** Clean plain text for storage: line endings, controls, bidi and zero-width characters, blank runs. */
export function cleanBodyText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, '')
    .replace(BIDI, '')
    .replace(ZERO_WIDTH, '')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .normalize('NFC')
    .trim();
}

export interface SafeBody {
  text: string;
  truncated: boolean;
}

/** The body ColdOutbox keeps: plain text from the text part, or from the HTML part when there is none. */
export function safeBody(parts: { text?: string | null; html?: string | null }): SafeBody {
  const raw = parts.text && parts.text.trim() !== '' ? parts.text : parts.html ? htmlToText(parts.html) : '';
  const cleaned = cleanBodyText(raw);
  const cut = truncate(cleaned, MAX_BODY_CHARS);
  return { text: cut.value, truncated: cut.truncated };
}

/** A one-line preview for lists. */
export function previewOf(text: string): string {
  const line = text
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(line, PREVIEW_CHARS).value;
}

/** Clean a one-line value from a header for display (subject, names). */
export function cleanHeaderText(value: string | null | undefined, max = 300): string {
  const cleaned = (value ?? '').replace(CONTROL, '').replace(BIDI, '').replace(ZERO_WIDTH, '').replace(/\s+/g, ' ');
  return truncate(cleaned.trim(), max).value;
}
