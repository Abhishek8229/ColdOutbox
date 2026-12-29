/**
 * Domain existence (1.19) and mail routing (1.20), decided from two DNS
 * answers. The result never says anything about one mailbox, permission,
 * employment or hiring.
 */

export type MxAnswer =
  | { kind: 'mx'; hosts: string[] }
  | { kind: 'null_mx' }
  | { kind: 'no_records' }
  | { kind: 'not_found' }
  | { kind: 'failed'; code: string };
export type AddressAnswer =
  { kind: 'found' } | { kind: 'no_records' } | { kind: 'not_found' } | { kind: 'failed'; code: string };

export const DOMAIN_STATES = ['exists', 'not_found', 'unknown', 'reserved'] as const;
export type DomainState = (typeof DOMAIN_STATES)[number];

export const MAIL_ROUTES = ['mx', 'implicit', 'null_mx', 'none', 'unknown'] as const;
export type MailRoute = (typeof MAIL_ROUTES)[number];

export interface DomainCheck {
  domainState: DomainState;
  mailRoute: MailRoute;
  mxHosts: string[];
  /** A stable code for the failure, when a lookup did not finish. */
  failure: string | null;
  /** How long until this answer should be refreshed. */
  ttlHours: number;
}

export const DOMAIN_STATE_TEXT: Record<DomainState, string> = {
  exists: 'The domain exists.',
  not_found: 'The domain does not exist (the DNS answered that no such name is registered).',
  unknown: 'The lookup did not finish. ColdOutbox will try again later.',
  reserved: 'Not a public domain (reserved for testing or internal use). Not looked up.',
};

export const MAIL_ROUTE_TEXT: Record<MailRoute, string> = {
  mx: 'The domain names mail servers (MX).',
  implicit: 'No MX record, but the domain has an address, which mail can fall back to.',
  null_mx: 'The domain says it accepts no mail (null MX).',
  none: 'The domain has no mail route at all.',
  unknown: 'Mail routing is not known yet.',
};

export const MAIL_ROUTE_LABELS: Record<MailRoute, string> = {
  mx: 'Receives mail',
  implicit: 'Mail by fallback',
  null_mx: 'Refuses mail',
  none: 'No mail route',
  unknown: 'Not known',
};

/** Hours until a recheck: settled answers last a week, missing domains two days, failures retry soon with backoff. */
export function classifyDomain(mx: MxAnswer, address: AddressAnswer | null, attempts = 0): DomainCheck {
  const retry = Math.min(24, 2 ** Math.min(attempts, 5));
  if (mx.kind === 'not_found')
    return { domainState: 'not_found', mailRoute: 'none', mxHosts: [], failure: null, ttlHours: 48 };
  if (mx.kind === 'mx')
    return { domainState: 'exists', mailRoute: 'mx', mxHosts: mx.hosts.slice(0, 5), failure: null, ttlHours: 168 };
  if (mx.kind === 'null_mx')
    return { domainState: 'exists', mailRoute: 'null_mx', mxHosts: [], failure: null, ttlHours: 168 };
  if (mx.kind === 'failed') {
    return { domainState: 'unknown', mailRoute: 'unknown', mxHosts: [], failure: mx.code, ttlHours: retry };
  }
  // No MX records: the domain exists. RFC 5321 falls back to its address records.
  if (!address || address.kind === 'failed') {
    return {
      domainState: 'exists',
      mailRoute: 'unknown',
      mxHosts: [],
      failure: address?.kind === 'failed' ? address.code : 'NO_ADDRESS_LOOKUP',
      ttlHours: retry,
    };
  }
  if (address.kind === 'found')
    return { domainState: 'exists', mailRoute: 'implicit', mxHosts: [], failure: null, ttlHours: 168 };
  if (address.kind === 'not_found')
    return { domainState: 'not_found', mailRoute: 'none', mxHosts: [], failure: null, ttlHours: 48 };
  return { domainState: 'exists', mailRoute: 'none', mxHosts: [], failure: null, ttlHours: 168 };
}

/** Results that make an address a problem for outreach. */
export function isDomainProblem(state: DomainState, route: MailRoute): boolean {
  return state === 'not_found' || route === 'null_mx' || route === 'none';
}
