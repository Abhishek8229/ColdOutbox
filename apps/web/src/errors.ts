import { ApiError } from './api.ts';

/**
 * What to tell a person when something fails. Pure, so every case is tested.
 *
 * The server's own messages for known refusals are already written for people
 * ("Your role in this workspace does not allow this."), so they are shown as
 * they are. Everything else (a dropped connection, a proxy's bare 502, a
 * response the page cannot read, an unexpected status) gets a plain
 * explanation and a next step instead of a status code. Technical detail stays
 * in the server's logs, reachable through the request ID.
 */
export interface ErrorDescription {
  message: string;
  /** Trying the same thing again may work. */
  retry: boolean;
  /** Quote this when asking for help. Present when the server answered. */
  requestId: string | null;
}

const UNAVAILABLE = new Set([502, 503, 504]);

export function describeError(error: unknown): ErrorDescription {
  if (!(error instanceof ApiError)) {
    return { message: 'Something went wrong in this page. Reload it and try again.', retry: true, requestId: null };
  }
  const requestId = error.requestId;
  if (error.code === 'network_error') {
    return {
      message: 'ColdOutbox could not be reached. Check your connection and that ColdOutbox is running, then try again.',
      retry: true,
      requestId: null,
    };
  }
  if (error.code === 'invalid_response') {
    return {
      message: 'ColdOutbox sent an answer this page could not read. Reload the page and try again.',
      retry: true,
      requestId,
    };
  }
  if (error.status !== null && UNAVAILABLE.has(error.status) && error.code === 'http_error') {
    // A proxy or gateway answered because the ColdOutbox server did not (restarting, overloaded or stopped).
    return {
      message: 'ColdOutbox is briefly unavailable, for example while it restarts. Wait a few seconds and try again.',
      retry: true,
      requestId,
    };
  }
  if (error.code === 'internal_error' || (error.status !== null && error.status >= 500)) {
    return {
      message:
        'Something went wrong on the ColdOutbox server. Try again in a moment. If it keeps happening, share the request ID.',
      retry: true,
      requestId,
    };
  }
  if (error.code === 'http_error') {
    // A status without a ColdOutbox explanation (never shown as a bare number).
    return { message: 'ColdOutbox could not complete this. Reload the page and try again.', retry: true, requestId };
  }
  if (error.code === 'rate_limited') {
    return { message: 'Too many attempts in a short time. Wait a minute, then try again.', retry: true, requestId };
  }
  // A known refusal with a message written for people. Retrying the same request would get the same answer,
  // except for an out-of-date page, which a reload fixes.
  return { message: error.message, retry: error.code === 'csrf_failed', requestId };
}
