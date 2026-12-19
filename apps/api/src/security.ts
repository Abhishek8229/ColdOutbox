import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { CookieSerializeOptions } from '@fastify/cookie';
import { isLoopbackHost, type ApiConfig } from './config.ts';

/**
 * Cookies, secrets and request-origin checks for sign-in and sessions.
 *
 * - Secrets are 32 random bytes, base64url. Only their SHA-256 is stored.
 * - Cookies are HttpOnly, SameSite=Strict and host-only (no Domain). In
 *   production they are also Secure and use the __Host- prefix, which browsers
 *   accept only for Secure, Path=/ cookies without a Domain. Local development
 *   runs on plain http://localhost, so there the prefix and Secure are left off.
 * - The CSRF token is derived from the session secret. It is not a credential:
 *   it cannot be turned back into the session cookie.
 */

const SECRET = /^[A-Za-z0-9_-]{43}$/;

export const newSecret = (): string => randomBytes(32).toString('base64url');
export const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
export const isSecretShape = (value: unknown): value is string => typeof value === 'string' && SECRET.test(value);

export function csrfTokenFor(sessionSecret: string): string {
  return createHash('sha256').update(`coldoutbox-csrf:${sessionSecret}`, 'utf8').digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export const LOGIN_ATTEMPT_SECONDS = 600;

export interface CookieNames {
  session: string;
  /** One sign-in attempt cookie per open sign-in tab: prefix plus a random suffix. */
  loginPrefix: string;
}

export function cookieNames(config: Pick<ApiConfig, 'APP_ENV'>): CookieNames {
  return config.APP_ENV === 'production'
    ? { session: '__Host-co_session', loginPrefix: '__Host-co_login_' }
    : { session: 'co_session', loginPrefix: 'co_login_' };
}

const LOGIN_SUFFIX = /^[0-9a-f]{12}$/;
/** At most this many attempt cookies are considered, so a flood of cookies cannot cause many lookups. */
export const MAX_LOGIN_COOKIES = 8;

export const newLoginCookieName = (names: CookieNames): string =>
  `${names.loginPrefix}${randomBytes(6).toString('hex')}`;

/** The attempt cookies this browser holds, by cookie name. */
export function readLoginCookies(request: FastifyRequest, names: CookieNames): { name: string; secret: string }[] {
  const found: { name: string; secret: string }[] = [];
  for (const [name, value] of Object.entries(request.cookies)) {
    if (!name.startsWith(names.loginPrefix) || !LOGIN_SUFFIX.test(name.slice(names.loginPrefix.length))) continue;
    if (isSecretShape(value)) found.push({ name, secret: value });
    if (found.length >= MAX_LOGIN_COOKIES) break;
  }
  return found;
}

export function cookieOptions(config: Pick<ApiConfig, 'APP_ENV'>, maxAgeSeconds: number): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    secure: config.APP_ENV === 'production',
    maxAge: maxAgeSeconds,
  };
}

export function readSecretCookie(request: FastifyRequest, name: string): string | null {
  const value = request.cookies[name];
  return isSecretShape(value) ? value : null;
}

export function clearCookie(reply: FastifyReply, config: Pick<ApiConfig, 'APP_ENV'>, name: string): void {
  const { maxAge: _maxAge, ...options } = cookieOptions(config, 0);
  reply.clearCookie(name, options);
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const isUnsafeMethod = (method: string): boolean => UNSAFE.has(method.toUpperCase());

function hostname(host: string): string {
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  return host.replace(/:\d+$/, '');
}

/**
 * Origins allowed to send changes. Production: exactly PUBLIC_ORIGIN.
 * Elsewhere also the request's own loopback origin, which covers
 * http://localhost:5310 and http://127.0.0.1:5310 through the Vite proxy and
 * the built app served by the API itself.
 */
export function allowedOrigins(
  config: Pick<ApiConfig, 'APP_ENV' | 'PUBLIC_ORIGIN'>,
  host: string | undefined,
): string[] {
  const origins = config.PUBLIC_ORIGIN ? [config.PUBLIC_ORIGIN] : [];
  if (config.APP_ENV !== 'production' && host && isLoopbackHost(hostname(host))) origins.push(`http://${host}`);
  return origins;
}

export type OriginProblem = 'origin_missing' | 'origin_mismatch' | 'cross_site';

/** Every change must come from our own page: right Origin, and not cross-site by Fetch Metadata. */
export function checkOrigin(
  config: Pick<ApiConfig, 'APP_ENV' | 'PUBLIC_ORIGIN'>,
  headers: FastifyRequest['headers'],
): OriginProblem | null {
  const site = headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin') return 'cross_site';
  const origin = headers.origin;
  if (typeof origin !== 'string' || origin.length === 0) return 'origin_missing';
  return allowedOrigins(config, headers.host).includes(origin) ? null : 'origin_mismatch';
}
