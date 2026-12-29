/**
 * What a POST to the opt-out address asks for (RFC 8058). A mail provider
 * sends the field List-Unsubscribe=One-Click as a URL-encoded or multipart
 * form; the confirmation page sends confirm=1, URL-encoded. Anything else,
 * including a malformed or truncated body, asks for nothing.
 */

const FIELD = 'List-Unsubscribe';
const VALUE = 'One-Click';
const PARAMETER = /;\s*([\w!#$%&'*+.^`|~-]+)\s*=\s*(?:"([^"]*)"|([^\s;"]*))/g;

export function asksToStop(contentType: string | undefined, body: string): boolean {
  const type = (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (type === 'application/x-www-form-urlencoded') {
    const fields = new URLSearchParams(body.replace(/[\r\n]+$/, ''));
    return fields.get(FIELD) === VALUE || fields.get('confirm') === '1';
  }
  if (type === 'multipart/form-data') {
    const boundary = parameter(contentType ?? '', 'boundary');
    return boundary !== null && hasOneClickPart(body, boundary);
  }
  return false;
}

/** A named parameter of a header value, quoted or not. */
function parameter(header: string, name: string): string | null {
  for (const match of header.matchAll(PARAMETER))
    if (match[1]?.toLowerCase() === name) return match[2] ?? match[3] ?? null;
  return null;
}

/** RFC 2046: parts between CRLF-led delimiter lines, ended by the closing delimiter. */
function hasOneClickPart(body: string, boundary: string): boolean {
  if (boundary.length === 0 || boundary.length > 70) return false;
  // The first delimiter may open the body, without a CRLF before it.
  const [, ...segments] = `\r\n${body}`.split(`\r\n--${boundary}`);
  let found = false;
  for (const segment of segments) {
    if (/^--[ \t]*(\r\n|$)/.test(segment)) return found;
    const opening = /^[ \t]*\r\n/.exec(segment);
    if (!opening) return false;
    const part = segment.slice(opening[0].length);
    const blank = part.indexOf('\r\n\r\n');
    if (blank < 0) return false;
    const disposition = part
      .slice(0, blank)
      .split('\r\n')
      .find((line) => /^content-disposition:\s*form-data\s*;/i.test(line));
    if (disposition && parameter(disposition, 'name') === FIELD && part.slice(blank + 4) === VALUE) found = true;
  }
  return false; // No closing delimiter: the body is incomplete.
}
