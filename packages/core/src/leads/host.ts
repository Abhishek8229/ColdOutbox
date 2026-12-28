/**
 * Host names as people type them. Kept apart from the public suffix rules so the browser bundle can use them
 * without carrying the suffix list.
 */

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * The ASCII (punycode) form of a host name, lowercased, or null when it is not
 * a usable public host name. IP literals and single labels are refused.
 */
export function toAsciiDomain(input: string): string | null {
  const raw = input.trim().replace(/\.$/, '');
  if (raw === '' || raw.length > 253 || /[\s/\\@:?#[\]]/.test(raw)) return null;
  let host: string;
  try {
    host = new URL(`http://${raw}/`).hostname;
  } catch {
    return null;
  }
  if (host.length > 253 || /^\d+(\.\d+){3}$/.test(host)) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  if (!labels.every((label) => LABEL.test(label))) return null;
  const tld = labels.at(-1) ?? '';
  if (/^\d+$/.test(tld)) return null;
  return host;
}

/**
 * The host from a domain, website or URL as people type it: scheme, path,
 * port, credentials and a leading "www." are removed.
 */
export function hostFromInput(input: string | null | undefined): string | null {
  if (!input) return null;
  let value = input.trim();
  if (value === '') return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  let host: string;
  try {
    host = new URL(value).hostname;
  } catch {
    return null;
  }
  const ascii = toAsciiDomain(host);
  return ascii ? ascii.replace(/^www\d?\./, '') : null;
}
