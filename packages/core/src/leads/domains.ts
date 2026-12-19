import { getDomain, parse } from 'tldts';

/**
 * Domain rules: international names, registrable domains (public suffix list
 * through tldts), shared mail providers, disposable services and reserved
 * test names. Nothing here touches the network.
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

/** The registrable domain (example.co.uk for jobs.example.co.uk), or the host itself when the suffix is unknown. */
export function registrableDomain(host: string): string {
  return getDomain(host, { allowPrivateDomains: false }) ?? host;
}

/**
 * Large public mail services. Addresses there belong to individuals, so the
 * domain says nothing about an employer and is never grouped as a company.
 */
export const SHARED_PROVIDER_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.co.in',
  'yahoo.co.uk',
  'ymail.com',
  'rocketmail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'zoho.com',
  'zohomail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'web.de',
  'mail.com',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'rediffmail.com',
  'qq.com',
  '163.com',
  '126.com',
  'fastmail.com',
  'hey.com',
  'tutanota.com',
  'tuta.io',
  'hushmail.com',
  'inbox.com',
]);

export function isSharedProvider(domain: string): boolean {
  return SHARED_PROVIDER_DOMAINS.has(domain) || SHARED_PROVIDER_DOMAINS.has(registrableDomain(domain));
}

/**
 * Temporary-inbox services. A starter list of long-running, widely known
 * services, versioned so every flag names the list that produced it. Update
 * the version whenever the list changes.
 */
export const DISPOSABLE_LIST_VERSION = 'coldoutbox-disposable-2026-12-19';

export const DISPOSABLE_DOMAINS: ReadonlySet<string> = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '20minutemail.com',
  '33mail.com',
  'anonbox.net',
  'burnermail.io',
  'discard.email',
  'dispostable.com',
  'dropmail.me',
  'emailondeck.com',
  'fakeinbox.com',
  'fakemail.net',
  'getairmail.com',
  'getnada.com',
  'grr.la',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'harakirimail.com',
  'inboxkitten.com',
  'jetable.org',
  'mail.tm',
  'mailcatch.com',
  'maildrop.cc',
  'mailinator.com',
  'mailinator.net',
  'mailnesia.com',
  'mailpoof.com',
  'mailsac.com',
  'mintemail.com',
  'mohmal.com',
  'moakt.com',
  'mytemp.email',
  'nada.email',
  'sharklasers.com',
  'spam4.me',
  'spambox.us',
  'spamgourmet.com',
  'temp-mail.io',
  'temp-mail.org',
  'tempail.com',
  'tempinbox.com',
  'tempmail.com',
  'tempmail.net',
  'tempmailo.com',
  'tempr.email',
  'throwawaymail.com',
  'tmpmail.org',
  'trashmail.com',
  'trashmail.de',
  'trashmail.net',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  '1secmail.com',
  '1secmail.net',
  '1secmail.org',
]);

export function isDisposableDomain(domain: string): boolean {
  return DISPOSABLE_DOMAINS.has(domain) || DISPOSABLE_DOMAINS.has(registrableDomain(domain));
}

/**
 * Names that are never looked up: those reserved for documentation and testing
 * (RFC 2606, RFC 6761), special-use and internal names (.arpa, .onion, .alt,
 * .internal and common private suffixes), and anything without a public ICANN
 * suffix. Synthetic data never causes a network request, and an imported
 * address cannot make the worker probe the operator's private DNS.
 */
export function isReservedDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (
    /\.(?:example|test|invalid|localhost|local|arpa|onion|alt|internal|intranet|lan|home|corp|private)$/.test(d) ||
    ['example.com', 'example.net', 'example.org'].some((r) => d === r || d.endsWith(`.${r}`))
  ) {
    return true;
  }
  const parsed = parse(d, { allowPrivateDomains: false });
  return parsed.isIp === true || parsed.isIcann !== true || parsed.domain === null;
}
