import { describe, expect, it } from 'vitest';
import { ApiError } from './api.ts';
import { describeError } from './errors.ts';

describe('describeError', () => {
  it('explains a proxy 502 (server restarting) without showing the status code', () => {
    const result = describeError(new ApiError(502, 'http_error', 'The server answered with status 502.', null));
    expect(result.message).toContain('briefly unavailable');
    expect(result.message).not.toMatch(/502|status/);
    expect(result.retry).toBe(true);
  });

  it.each([503, 504])('treats a bare %i the same way', (status) => {
    expect(describeError(new ApiError(status, 'http_error', 'x', null)).message).toContain('briefly unavailable');
  });

  it('explains a lost connection', () => {
    const result = describeError(new ApiError(null, 'network_error', 'x'));
    expect(result).toMatchObject({ retry: true, requestId: null });
    expect(result.message).toContain('could not be reached');
  });

  it('offers the request ID for a server error, never its internals', () => {
    const result = describeError(new ApiError(500, 'internal_error', 'stack trace here', 'req-123'));
    expect(result).toMatchObject({ retry: true, requestId: 'req-123' });
    expect(result.message).not.toContain('stack trace');
  });

  it('never shows a bare status code for an unexplained answer', () => {
    const result = describeError(new ApiError(418, 'http_error', 'The server answered with status 418.', null));
    expect(result.message).not.toMatch(/418|status/);
  });

  it('keeps the server wording for known refusals, which a retry would not change', () => {
    const result = describeError(
      new ApiError(403, 'permission_denied', 'Your role in this workspace does not allow this.', 'r'),
    );
    expect(result).toEqual({
      message: 'Your role in this workspace does not allow this.',
      retry: false,
      requestId: 'r',
    });
  });

  it('suggests waiting after a rate limit and reloading after an unreadable answer', () => {
    expect(describeError(new ApiError(429, 'rate_limited', 'x', null)).message).toContain('Wait a minute');
    expect(describeError(new ApiError(200, 'invalid_response', 'x', null)).message).toContain('Reload the page');
  });

  it('handles errors that are not from the API', () => {
    expect(describeError(new Error('boom')).message).toContain('Reload it');
  });
});
