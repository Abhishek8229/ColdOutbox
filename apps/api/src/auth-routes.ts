import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import { z } from 'zod';
import {
  API_PREFIX,
  activeWorkspaceRequest,
  authConfig,
  createdWorkspace,
  errorBody,
  googleSignInRequest,
  loginAttempt,
  session as sessionSchema,
  sessionStatus,
  type AuthConfig,
  type Session,
} from '@coldoutbox/contracts';
import { defaultWorkspaceName, displayNameFrom, normalizeNetworkAddress } from '@coldoutbox/core';
import {
  consumeLoginAttempt,
  createLoginAttempt,
  ensureOwnWorkspace,
  listUserWorkspaces,
  loadSession,
  revokeSession,
  setActiveWorkspace,
  signIn,
  userExists,
  type Database,
  type WorkspaceCreatedHook,
} from '@coldoutbox/db';
import type { GoogleIdTokenVerifier } from '@coldoutbox/providers';
import { AppError } from '@coldoutbox/runtime';
import { signInState, type ApiConfig } from './config.ts';
import {
  LOGIN_ATTEMPT_SECONDS,
  clearCookie,
  cookieNames,
  cookieOptions,
  csrfTokenFor,
  newSecret,
  newLoginCookieName,
  readLoginCookies,
  readSecretCookie,
  safeEqual,
  sha256Hex,
} from './security.ts';
import { signedOut, workspaceNotFound, type AuthState, type SessionTools } from './session.ts';
import { WindowCounter } from './limits.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const noContent = { type: 'null' } as const;

export interface AuthRouteDeps {
  config: ApiConfig;
  db: Database;
  identity: GoogleIdTokenVerifier | null;
  tools: SessionTools;
  /** Records "workspace created" in the same transaction (activity history). */
  onWorkspaceCreated?: (request: FastifyRequest, actorName: string, how: 'sign-in' | 'request') => WorkspaceCreatedHook;
}

const signInUnavailable = () =>
  new AppError(
    'sign_in_unavailable',
    'Sign-in is not set up on this server. The operator sets GOOGLE_CLIENT_ID to a Google OAuth web client ID.',
    503,
  );
const loginExpired = () =>
  new AppError(
    'login_expired',
    'This sign-in took too long or was already used. Start again with Continue with Google.',
    400,
  );
const loginRejected = () =>
  new AppError('login_rejected', 'Google sign-in could not be confirmed. Try again with Continue with Google.', 401);

/** Build the session payload the browser keeps in memory. */
export async function sessionPayload(db: Database, auth: Pick<AuthState, 'token' | 'session'>): Promise<Session> {
  const { session } = auth;
  const workspaces = await listUserWorkspaces(db, session.userId);
  const active = workspaces.find((w) => w.workspaceId === session.activeWorkspaceId) ?? workspaces[0] ?? null;
  return {
    user: { id: session.userId, displayName: session.displayName, email: session.email },
    csrfToken: csrfTokenFor(auth.token),
    workspaces: workspaces.map((w) => ({ id: w.workspaceId, name: w.name, role: w.role })),
    activeWorkspaceId: active?.workspaceId ?? null,
    provisioned: session.provisioned,
    idleExpiresAt: session.idleExpiresAt.toISOString(),
    absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
  };
}

export function registerAuthRoutes(app: ApiApp, deps: AuthRouteDeps): void {
  const { config, db, identity, tools } = deps;
  const names = cookieNames(config);
  const timing = {
    idleSeconds: config.SESSION_IDLE_MINUTES * 60,
    absoluteSeconds: config.SESSION_ABSOLUTE_HOURS * 3600,
  };
  const authLimit = { rateLimit: { max: config.AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: 60_000 } };
  // S09: new accounts per network and hour. Existing accounts are never refused by it.
  const signups = new WindowCounter();
  const signupRule = { max: config.SIGNUP_LIMIT_PER_HOUR, windowMs: 3_600_000 };

  function setSessionCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(names.session, token, cookieOptions(config, timing.absoluteSeconds));
  }

  app.get(`${API_PREFIX}/auth/config`, { schema: { response: { 200: json(authConfig) } } }, (): AuthConfig => {
    const configured = signInState(config);
    const state = identity ? configured : configured === 'available' ? 'not_configured' : configured;
    return {
      signIn: state,
      googleClientId: state === 'available' && identity ? identity.clientId : null,
      operatorContact: config.OPERATOR_CONTACT ?? null,
    };
  });

  // Step 1: a single-use nonce bound to this browser by an HttpOnly cookie.
  app.post(
    `${API_PREFIX}/auth/google/attempts`,
    { config: authLimit, schema: { response: { 201: json(loginAttempt), 503: errorSchema } } },
    async (_request, reply) => {
      if (!identity) throw signInUnavailable();
      const binding = newSecret();
      const nonce = newSecret();
      const { expiresAt } = await createLoginAttempt(db, {
        bindingHash: sha256Hex(binding),
        nonceHash: sha256Hex(nonce),
        ttlSeconds: LOGIN_ATTEMPT_SECONDS,
      });
      reply.setCookie(newLoginCookieName(names), binding, cookieOptions(config, LOGIN_ATTEMPT_SECONDS));
      return reply.status(201).send({ nonce, expiresAt: expiresAt.toISOString() });
    },
  );

  // Step 2: the ID token from Google's callback, checked against that attempt.
  app.post(
    `${API_PREFIX}/auth/google/session`,
    {
      config: authLimit,
      schema: {
        body: jsonInput(googleSignInRequest),
        response: { 200: json(sessionSchema), 400: errorSchema, 401: errorSchema, 403: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      if (!identity) throw signInUnavailable();
      const input = googleSignInRequest.parse(request.body);
      // Every sign-in tab holds its own attempt cookie; the token's nonce says which one it answers.
      const bindings = readLoginCookies(request, names);
      if (bindings.length === 0) throw loginExpired();

      const verified = await identity.verify(input.credential);
      if (!verified.ok) {
        request.log.info({ reason: verified.reason }, 'sign-in token refused');
        if (verified.reason === 'unavailable') {
          throw new AppError(
            'sign_in_unavailable',
            'Google could not be reached to confirm the sign-in. Try again.',
            503,
          );
        }
        if (verified.reason === 'email_not_verified') {
          throw new AppError(
            'email_not_verified',
            'Your Google account email is not verified. Verify it with Google first.',
            403,
          );
        }
        throw loginRejected();
      }
      // Spend the attempt once: it must belong to this browser, carry this nonce and be unexpired.
      const attempt = await consumeLoginAttempt(
        db,
        bindings.map((b) => sha256Hex(b.secret)),
        sha256Hex(verified.identity.nonce),
      );
      if (!attempt.ok) {
        request.log.info({ reason: attempt.reason }, 'sign-in attempt refused');
        // A nonce from another browser's attempt is a forged or misdirected sign-in.
        throw attempt.reason === 'mismatch' ? loginRejected() : loginExpired();
      }
      const spent = bindings.find((b) => sha256Hex(b.secret) === attempt.bindingHash);
      if (spent) clearCookie(reply, config, spent.name);

      const { identity: who } = verified;
      const network = normalizeNetworkAddress(request.ip) ?? request.ip;
      if (
        !signups.wouldAllow(network, signupRule) &&
        !(await userExists(db, { issuer: who.issuer, subject: who.subject }))
      ) {
        request.log.info('new account refused: too many from this network');
        throw new AppError(
          'signup_limited',
          'Too many new accounts were created from this network in the last hour. Try again later. Existing accounts can still sign in.',
          429,
        );
      }
      const displayName = displayNameFrom({ name: who.name, givenName: who.givenName });
      const previous = readSecretCookie(request, names.session);
      const token = newSecret();
      const result = await signIn(
        db,
        {
          identity: { issuer: who.issuer, subject: who.subject, email: who.email },
          displayName,
          workspaceName: defaultWorkspaceName({ givenName: who.givenName, name: who.name }),
          deferWorkspace: input.deferWorkspace,
          newTokenHash: sha256Hex(token),
          previousTokenHash: previous ? sha256Hex(previous) : null,
          timing,
        },
        deps.onWorkspaceCreated?.(request, displayName, 'sign-in'),
      );
      if (result.isNewUser) signups.take(network, signupRule);
      request.log.info(
        { userId: result.userId, newUser: result.isNewUser, workspaceCreated: result.createdWorkspaceId !== null },
        'signed in',
      );
      setSessionCookie(reply, token);
      const loaded = await loadSession(db, sha256Hex(token), {
        idleSeconds: timing.idleSeconds,
        touchAfterSeconds: 60,
      });
      if (loaded.status !== 'active') throw new Error('A new session could not be read back.');
      return sessionPayload(db, { token, session: loaded.session });
    },
  );

  // Who is signed in here. Always 200: being signed out is an answer, not an error.
  app.get(`${API_PREFIX}/session`, { schema: { response: { 200: json(sessionStatus) } } }, async (request, reply) => {
    const token = readSecretCookie(request, names.session);
    if (!token) return { session: null, signedOutReason: 'signed_out' as const };
    const loaded = await loadSession(db, sha256Hex(token), { idleSeconds: timing.idleSeconds, touchAfterSeconds: 60 });
    if (loaded.status === 'replaced') return { session: null, signedOutReason: 'session_replaced' as const };
    if (loaded.status !== 'active') {
      clearCookie(reply, config, names.session);
      return {
        session: null,
        signedOutReason: loaded.status === 'expired' ? ('session_expired' as const) : ('signed_out' as const),
      };
    }
    return { session: await sessionPayload(db, { token, session: loaded.session }), signedOutReason: null };
  });

  // Sign out. Works with an expired or unknown cookie too: the cookie is always cleared.
  app.post(
    `${API_PREFIX}/session/logout`,
    { schema: { response: { 204: noContent, 403: errorSchema } } },
    async (request, reply) => {
      const token = readSecretCookie(request, names.session);
      if (token) {
        const header = request.headers['x-csrf-token'];
        const verified = typeof header === 'string' && safeEqual(header, csrfTokenFor(token));
        if (!verified) {
          throw new AppError('csrf_failed', 'This request could not be verified. Reload the page and try again.', 403);
        }
        const revoked = await revokeSession(db, sha256Hex(token), 'signed_out');
        if (revoked) request.log.info('signed out');
      }
      clearCookie(reply, config, names.session);
      return reply.status(204).send();
    },
  );

  app.put(
    `${API_PREFIX}/session/active-workspace`,
    {
      preHandler: tools.requireSession,
      schema: { body: jsonInput(activeWorkspaceRequest), response: { 204: noContent, 404: errorSchema } },
    },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw signedOut();
      const { workspaceId } = activeWorkspaceRequest.parse(request.body);
      const ok = await setActiveWorkspace(db, { tokenHash: auth.tokenHash, userId: auth.session.userId, workspaceId });
      if (!ok) throw workspaceNotFound();
      return reply.status(204).send();
    },
  );

  // A private workspace for someone who has none (declined an invitation, or was removed everywhere).
  app.post(
    `${API_PREFIX}/workspaces`,
    {
      preHandler: tools.requireSession,
      schema: { response: { 201: json(createdWorkspace), 409: errorSchema } },
    },
    async (request, reply) => {
      const auth = request.auth;
      if (!auth) throw signedOut();
      const result = await ensureOwnWorkspace(
        db,
        { userId: auth.session.userId, name: defaultWorkspaceName({ name: auth.session.displayName }) },
        deps.onWorkspaceCreated?.(request, auth.session.displayName, 'request'),
      );
      if (!result.created || !result.workspaceId) {
        throw new AppError('already_member', 'You already belong to a workspace.', 409);
      }
      return reply.status(201).send({ workspaceId: result.workspaceId });
    },
  );
}
