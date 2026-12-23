import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import {
  POSTMASTER_METRICS,
  addDays,
  isIsoDay,
  type IsoDay,
  type PostmasterMetricDefinition,
  type PostmasterMetricKind,
  type PostmasterPoint,
} from '@coldoutbox/core';

/**
 * Google Postmaster Tools API v2 (S10, 2.06), read-only.
 *
 * Permissions: `postmaster.traffic.readonly` (domains.domainStats.query)
 * plus `openid email`, so the workspace sees which Google account it
 * connected. Nothing else: not `postmaster.domain` (it can also add, verify
 * and delete domains), not `postmaster` (full access), and no Gmail scope.
 * Without domain metadata the domains to read come from the workspace's own
 * sending domains; Google answers PERMISSION_DENIED for a domain the account
 * has not verified or been given access to.
 *
 * OAuth: authorization code flow for web server apps, offline access, state
 * and PKCE (S256), no incremental grants, through google-auth-library's
 * OAuth2Client. The refresh token is the only secret kept; access tokens are
 * fetched per sync and never stored.
 *
 * Errors leave the adapter only as a fixed kind; Google's response text and
 * the tokens never do.
 */

export const POSTMASTER_TRAFFIC_READONLY = 'https://www.googleapis.com/auth/postmaster.traffic.readonly';
export const POSTMASTER_SCOPES = ['openid', 'email', POSTMASTER_TRAFFIC_READONLY] as const;

export interface PostmasterEndpoints {
  authUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  /** API root without a trailing slash. */
  apiRoot: string;
}

export const POSTMASTER_GOOGLE_ENDPOINTS: PostmasterEndpoints = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  apiRoot: 'https://gmailpostmastertools.googleapis.com',
};

export function simulatedPostmasterEndpoints(base: string): PostmasterEndpoints {
  return {
    authUrl: `${base}/o/oauth2/v2/auth`,
    tokenUrl: `${base}/token`,
    revokeUrl: `${base}/revoke`,
    apiRoot: base,
  };
}

export const POSTMASTER_ERRORS = [
  'auth_revoked',
  'permission_missing',
  'access_denied',
  'rate_limited',
  'unavailable',
  'unexpected',
  'invalid_request',
  'api_disabled',
  'invalid_grant_code',
] as const;
export type PostmasterErrorKind = (typeof POSTMASTER_ERRORS)[number];

export class PostmasterProviderError extends Error {
  readonly kind: PostmasterErrorKind;
  readonly retryAfterSeconds: number | null;
  constructor(kind: PostmasterErrorKind, retryAfterSeconds: number | null = null) {
    super(`Postmaster Tools request failed: ${kind}`);
    this.name = 'PostmasterProviderError';
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const isPostmasterError = (e: unknown): e is PostmasterProviderError => e instanceof PostmasterProviderError;

interface GaxiosLike {
  status?: number;
  code?: string | number;
  name?: string;
  response?: { status?: number; data?: unknown; headers?: unknown };
}

function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const h = headers as { get?: (n: string) => string | null } & Record<string, unknown>;
  if (typeof h.get === 'function') return h.get(name);
  const v = h[name];
  return typeof v === 'string' ? v : null;
}

/** A Google library error as a fixed kind. `context` tells a refused code exchange from a revoked grant. */
export function classifyPostmasterError(error: unknown, context: 'api' | 'token' = 'api'): PostmasterProviderError {
  if (error instanceof PostmasterProviderError) return error;
  const e = (error ?? {}) as GaxiosLike;
  const status = e.response?.status ?? (typeof e.status === 'number' ? e.status : undefined);
  const data = e.response?.data as
    | {
        error?:
          | string
          | {
              status?: string;
              errors?: { reason?: string }[];
              details?: { reason?: string }[];
            };
      }
    | undefined;
  if (typeof data?.error === 'string') {
    if (data.error === 'invalid_grant')
      return new PostmasterProviderError(context === 'token' ? 'invalid_grant_code' : 'auth_revoked');
    if (data.error === 'access_denied') return new PostmasterProviderError('permission_missing');
    return new PostmasterProviderError('unexpected');
  }
  const detail = typeof data?.error === 'object' ? data.error : undefined;
  const reasons = [...(detail?.errors ?? []), ...(detail?.details ?? [])].map((r) => r.reason ?? '');
  const raw = Number(headerValue(e.response?.headers, 'retry-after'));
  const retryAfter = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 86_400) : null;
  if (status === 429 || reasons.some((r) => /rate_?limit|RATE_LIMIT_EXCEEDED|quota/i.test(r)))
    return new PostmasterProviderError('rate_limited', retryAfter);
  if (status === 401) return new PostmasterProviderError('auth_revoked');
  if (status === 403) {
    if (reasons.some((r) => /SERVICE_DISABLED|accessNotConfigured/i.test(r)))
      return new PostmasterProviderError('api_disabled');
    if (reasons.some((r) => /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/i.test(r)))
      return new PostmasterProviderError('permission_missing');
    return new PostmasterProviderError('access_denied');
  }
  if (status === 404) return new PostmasterProviderError('access_denied');
  if (status === 400) return new PostmasterProviderError('invalid_request');
  if (status !== undefined && status >= 500) return new PostmasterProviderError('unavailable');
  if (status === undefined) {
    const code = String(e.code ?? '');
    if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|UND_ERR/i.test(code) || /Abort|Timeout/i.test(e.name ?? ''))
      return new PostmasterProviderError('unavailable');
  }
  return new PostmasterProviderError('unexpected');
}

interface PostmasterCredential {
  v: 1;
  refreshToken: string;
  scope: string;
}

function parseCredential(raw: string): PostmasterCredential {
  let value: Partial<PostmasterCredential>;
  try {
    value = JSON.parse(raw) as Partial<PostmasterCredential>;
  } catch {
    throw new PostmasterProviderError('auth_revoked');
  }
  if (value.v !== 1 || typeof value.refreshToken !== 'string' || value.refreshToken === '')
    throw new PostmasterProviderError('auth_revoked');
  return { v: 1, refreshToken: value.refreshToken, scope: typeof value.scope === 'string' ? value.scope : '' };
}

export interface PostmasterClientRegistration {
  clientId: string;
  clientSecret: string;
}

function oauthClient(client: PostmasterClientRegistration, endpoints: PostmasterEndpoints) {
  return new OAuth2Client({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    // Every Postmaster call is a read, so one refresh and retry after a 401 is safe.
    forceRefreshOnFailure: true,
    endpoints: {
      oauth2AuthBaseUrl: endpoints.authUrl,
      oauth2TokenUrl: endpoints.tokenUrl,
      oauth2RevokeUrl: endpoints.revokeUrl,
    },
  });
}

const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

/**
 * The account in the ID token the token endpoint returned. It came straight
 * from Google's token endpoint over TLS, so its issuer is established by the
 * connection (OpenID Connect Core 3.1.3.7); the audience, issuer, expiry and a
 * verified email are still checked.
 */
export function accountFromIdToken(
  idToken: string | null | undefined,
  clientId: string,
  now: Date = new Date(),
): { subject: string; email: string } {
  const parts = (idToken ?? '').split('.');
  if (parts.length !== 3) throw new PostmasterProviderError('unexpected');
  let claims: { iss?: unknown; aud?: unknown; exp?: unknown; sub?: unknown; email?: unknown; email_verified?: unknown };
  try {
    claims = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as typeof claims;
  } catch {
    throw new PostmasterProviderError('unexpected');
  }
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    typeof claims.iss !== 'string' ||
    !GOOGLE_ISSUERS.has(claims.iss) ||
    !audience.includes(clientId) ||
    typeof claims.exp !== 'number' ||
    claims.exp * 1000 < now.getTime() - 60_000 ||
    typeof claims.sub !== 'string' ||
    claims.sub.length === 0 ||
    claims.sub.length > 255 ||
    typeof claims.email !== 'string' ||
    !/^[^\s@]{1,64}@[^\s@]{1,253}$/.test(claims.email) ||
    (claims.email_verified !== true && claims.email_verified !== 'true')
  )
    throw new PostmasterProviderError('unexpected');
  return { subject: claims.sub, email: claims.email.toLowerCase() };
}

export interface PostmasterConsent {
  account: { subject: string; email: string };
  grantedScopes: string[];
  /** Serialized refresh token and granted scope, to be sealed by the caller. */
  credential: string;
}

export interface PostmasterOAuth {
  authorizationUrl(request: { state: string; codeChallenge: string; redirectUri: string; loginHint?: string }): string;
  exchangeCode(request: { code: string; codeVerifier: string; redirectUri: string }): Promise<PostmasterConsent>;
  /** Ask Google to end the grant. Never throws. */
  revoke(credential: string): Promise<'revoked' | 'failed'>;
}

export function createPostmasterOAuth(
  client: PostmasterClientRegistration,
  endpoints: PostmasterEndpoints,
): PostmasterOAuth {
  return {
    authorizationUrl(request) {
      return oauthClient(client, endpoints).generateAuthUrl({
        access_type: 'offline',
        // A refresh token comes only with consent; asking again guarantees one on reconnection.
        prompt: 'consent',
        // A grant of its own: never folded into another permission this client holds.
        include_granted_scopes: false,
        scope: [...POSTMASTER_SCOPES],
        state: request.state,
        redirect_uri: request.redirectUri,
        code_challenge_method: CodeChallengeMethod.S256,
        code_challenge: request.codeChallenge,
        ...(request.loginHint ? { login_hint: request.loginHint } : {}),
      });
    },
    async exchangeCode(request) {
      const auth = oauthClient(client, endpoints);
      let tokens;
      try {
        ({ tokens } = await auth.getToken({
          code: request.code,
          codeVerifier: request.codeVerifier,
          redirect_uri: request.redirectUri,
        }));
      } catch (error) {
        throw classifyPostmasterError(error, 'token');
      }
      const scopes = (tokens.scope ?? '').split(/\s+/).filter(Boolean);
      // Granular consent lets a person untick the statistics permission; then there is nothing to read.
      if (!scopes.includes(POSTMASTER_TRAFFIC_READONLY)) throw new PostmasterProviderError('permission_missing');
      if (!tokens.refresh_token) throw new PostmasterProviderError('unexpected');
      const account = accountFromIdToken(tokens.id_token, client.clientId);
      const credential: PostmasterCredential = { v: 1, refreshToken: tokens.refresh_token, scope: tokens.scope ?? '' };
      return { account, grantedScopes: scopes.slice(0, 10), credential: JSON.stringify(credential) };
    },
    async revoke(raw) {
      try {
        await oauthClient(client, endpoints).revokeToken(parseCredential(raw).refreshToken);
        return 'revoked';
      } catch {
        return 'failed';
      }
    },
  };
}

// ---------------------------------------------------------------------------
// domains.domainStats.query
// ---------------------------------------------------------------------------

const MAX_PAGES = 20;
const PAGE_SIZE = 200;

interface GoogleDate {
  year?: unknown;
  month?: unknown;
  day?: unknown;
}

function dayOf(date: GoogleDate | undefined): IsoDay | null {
  if (!date || typeof date !== 'object') return null;
  const { year, month, day } = date;
  if (typeof year !== 'number' || typeof month !== 'number' || typeof day !== 'number') return null;
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isIsoDay(iso) ? iso : null;
}

function googleDate(day: IsoDay) {
  const [year, month, d] = day.split('-').map(Number);
  return { year, month, day: d };
}

/** The numeric value of a StatisticValue, or null when it has none (never zero by default). */
function numberOf(value: unknown, kind: PostmasterMetricKind): number | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { doubleValue?: unknown; floatValue?: unknown; intValue?: unknown };
  let n: number | null = null;
  if (typeof v.doubleValue === 'number') n = v.doubleValue;
  else if (typeof v.floatValue === 'number') n = v.floatValue;
  else if (typeof v.intValue === 'string' && /^\d{1,15}$/.test(v.intValue)) n = Number(v.intValue);
  else if (typeof v.intValue === 'number' && Number.isInteger(v.intValue)) n = v.intValue;
  if (n === null || !Number.isFinite(n) || n < 0) return null;
  if (kind === 'rate' && n > 1) return null;
  if (kind === 'count' && !Number.isInteger(n)) return null;
  return n;
}

export interface NormalizedPage {
  points: PostmasterPoint[];
  /** Entries that were present but unusable: unknown metric, bad date, no value or a value out of range. */
  rejected: number;
  nextPageToken: string | null;
}

/**
 * One page of a QueryDomainStatsResponse as dated points. Google returns
 * statistics only for dates with data, so a missing date stays missing. An
 * entry without a usable numeric value is rejected, never read as zero.
 * Throws `unexpected` when the page itself is not the documented shape.
 */
export function normalizeDomainStatsPage(
  body: unknown,
  window: { from: IsoDay; to: IsoDay },
  metrics: readonly PostmasterMetricDefinition[],
): NormalizedPage {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PostmasterProviderError('unexpected');
  const page = body as { domainStats?: unknown; nextPageToken?: unknown };
  if (page.domainStats !== undefined && !Array.isArray(page.domainStats))
    throw new PostmasterProviderError('unexpected');
  if (page.nextPageToken !== undefined && typeof page.nextPageToken !== 'string')
    throw new PostmasterProviderError('unexpected');
  const kinds = new Map(metrics.map((m) => [m.key, m.kind]));
  const points: PostmasterPoint[] = [];
  let rejected = 0;
  for (const entry of (page.domainStats ?? []) as unknown[]) {
    const e = (entry ?? {}) as { metric?: unknown; date?: GoogleDate; value?: unknown };
    const kind = typeof e.metric === 'string' ? kinds.get(e.metric) : undefined;
    const day = dayOf(e.date);
    const value = kind ? numberOf(e.value, kind) : null;
    if (!kind || !day || day < window.from || day > window.to || value === null) {
      rejected += 1;
      continue;
    }
    points.push({ day, metric: e.metric as string, value });
  }
  return { points, rejected, nextPageToken: page.nextPageToken ? page.nextPageToken : null };
}

/**
 * Points from every page, with conflicting duplicates (same metric and day,
 * different values) dropped and counted as rejected.
 */
export function mergePoints(pages: readonly NormalizedPage[]): { points: PostmasterPoint[]; rejected: number } {
  const seen = new Map<string, PostmasterPoint | 'conflict'>();
  let rejected = 0;
  for (const page of pages) {
    rejected += page.rejected;
    for (const p of page.points) {
      const key = `${p.metric}|${p.day}`;
      const prior = seen.get(key);
      if (prior === undefined) seen.set(key, p);
      else if (prior !== 'conflict' && prior.value !== p.value) {
        seen.set(key, 'conflict');
        rejected += 2;
      } else if (prior === 'conflict') rejected += 1;
    }
  }
  const points = [...seen.values()].filter((p): p is PostmasterPoint => p !== 'conflict');
  return { points, rejected };
}

export interface DomainRead {
  headline: { points: PostmasterPoint[]; rejected: number };
  /** The breakdown by reason, or the kind of error when Google refused only that part. */
  breakdown: { points: PostmasterPoint[]; rejected: number } | { error: PostmasterErrorKind };
}

export interface PostmasterSession {
  /** Daily statistics of one domain for the window (both days included). */
  readDomain(domain: string, window: { from: IsoDay; to: IsoDay }, signal?: AbortSignal): Promise<DomainRead>;
  /** A new credential to store when Google issued a new refresh token, else null. */
  updatedCredential(): string | null;
}

const HEADLINE = POSTMASTER_METRICS.filter((m) => m.group === 'headline');
const BREAKDOWN = POSTMASTER_METRICS.filter((m) => m.group === 'breakdown');
const DOMAIN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function openPostmasterSession(
  client: PostmasterClientRegistration,
  endpoints: PostmasterEndpoints,
  raw: string,
): PostmasterSession {
  const credential = parseCredential(raw);
  const auth = oauthClient(client, endpoints);
  auth.setCredentials({ refresh_token: credential.refreshToken });
  let rotated: string | null = null;
  auth.on('tokens', (tokens) => {
    if (tokens.refresh_token && tokens.refresh_token !== credential.refreshToken) {
      rotated = JSON.stringify({ ...credential, refreshToken: tokens.refresh_token } satisfies PostmasterCredential);
    }
  });

  const query = async (
    domain: string,
    window: { from: IsoDay; to: IsoDay },
    metrics: readonly PostmasterMetricDefinition[],
    signal?: AbortSignal,
  ) => {
    const pages: NormalizedPage[] = [];
    const tokens = new Set<string>();
    let pageToken: string | null = null;
    for (let i = 0; i < MAX_PAGES; i += 1) {
      let data: unknown;
      try {
        const res = await auth.request<unknown>({
          url: `${endpoints.apiRoot}/v2/domains/${encodeURIComponent(domain)}/domainStats:query`,
          method: 'POST',
          data: {
            metricDefinitions: metrics.map((m) => ({
              name: m.key,
              baseMetric: { standardMetric: m.standardMetric },
              ...(m.filter ? { filter: m.filter } : {}),
            })),
            timeQuery: {
              dateRanges: { dateRanges: [{ start: googleDate(window.from), end: googleDate(window.to) }] },
            },
            aggregationGranularity: 'DAILY',
            pageSize: PAGE_SIZE,
            ...(pageToken ? { pageToken } : {}),
          },
          retry: false,
          timeout: 30_000,
          ...(signal ? { signal } : {}),
        });
        data = res.data;
      } catch (error) {
        throw classifyPostmasterError(error);
      }
      const page = normalizeDomainStatsPage(data, window, metrics);
      pages.push(page);
      if (!page.nextPageToken) return mergePoints(pages);
      // A page token that comes back twice would loop forever.
      if (tokens.has(page.nextPageToken)) throw new PostmasterProviderError('unexpected');
      tokens.add(page.nextPageToken);
      pageToken = page.nextPageToken;
    }
    throw new PostmasterProviderError('unexpected');
  };

  return {
    async readDomain(domain, window, signal) {
      if (!DOMAIN.test(domain) || window.from > window.to || addDays(window.from, 400) < window.to)
        throw new PostmasterProviderError('invalid_request');
      const headline = await query(domain, window, HEADLINE, signal);
      let breakdown: DomainRead['breakdown'];
      try {
        breakdown = await query(domain, window, BREAKDOWN, signal);
      } catch (error) {
        const kind = classifyPostmasterError(error).kind;
        // A revoked grant or a limit applies to everything; anything else only loses the breakdown.
        if (kind === 'auth_revoked' || kind === 'rate_limited' || kind === 'api_disabled') throw error;
        breakdown = { error: kind };
      }
      return { headline, breakdown };
    },
    updatedCredential: () => rotated,
  };
}
