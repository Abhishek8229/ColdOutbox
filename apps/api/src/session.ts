import type { FastifyReply, FastifyRequest } from 'fastify';
import { can, operationRefusal, type Permission, type Role } from '@coldoutbox/core';
import {
  findMembership,
  getOperationState,
  loadSession,
  lockWorkspace,
  setDbContext,
  withDbContext,
  type ActiveSession,
  type Database,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { ApiConfig } from './config.ts';
import { LIMIT_MESSAGES, WindowCounter, guardedRoute, limitRules } from './limits.ts';
import {
  clearCookie,
  cookieNames,
  csrfTokenFor,
  isUnsafeMethod,
  readSecretCookie,
  safeEqual,
  sha256Hex,
} from './security.ts';

export interface AuthState {
  /** The session cookie value. Never logged or returned except as the derived CSRF token. */
  token: string;
  tokenHash: string;
  session: ActiveSession;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthState | null;
  }
}

export interface SessionTools {
  /** preHandler: require a live session, and a CSRF token on changes. */
  requireSession: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** Run `fn` with the caller's membership checked, inside one row security transaction. */
  inWorkspace: <T>(
    request: FastifyRequest,
    workspaceId: string,
    permission: Permission,
    fn: (tx: Transaction, access: WorkspaceAccess) => Promise<T>,
    options?: { lock?: boolean; snapshot?: boolean },
  ) => Promise<T>;
}

export interface WorkspaceAccess {
  userId: string;
  workspaceId: string;
  role: Role;
}

export const signedOut = () => new AppError('signed_out', 'Sign in to continue.', 401);
export const workspaceNotFound = () =>
  new AppError('workspace_not_found', 'This workspace does not exist, or you no longer have access to it.', 404);
export const permissionDenied = () =>
  new AppError('permission_denied', 'Your role in this workspace does not allow this.', 403);

export function sessionTools(deps: { config: ApiConfig; db: Database }): SessionTools {
  const { config, db } = deps;
  const names = cookieNames(config);
  const idleSeconds = config.SESSION_IDLE_MINUTES * 60;
  // S09: per-workspace limits for sensitive operations, and the installation hold and quarantine.
  const counters = new WindowCounter();
  // A route may open more than one workspace transaction; each request counts once.
  const counted = new WeakSet<FastifyRequest>();
  const rules = limitRules(config);

  return {
    async requireSession(request, reply) {
      const token = readSecretCookie(request, names.session);
      if (!token) throw signedOut();
      const tokenHash = sha256Hex(token);
      const result = await loadSession(db, tokenHash, { idleSeconds, touchAfterSeconds: 60 });
      if (result.status === 'replaced') {
        // Keep the cookie: the browser may already hold the session that replaced this one.
        throw new AppError('session_replaced', 'Your session was just renewed. Try again.', 401);
      }
      if (result.status !== 'active') {
        clearCookie(reply, config, names.session);
        throw result.status === 'expired'
          ? new AppError('session_expired', 'Your session ended. Sign in again to continue.', 401)
          : signedOut();
      }
      if (isUnsafeMethod(request.method)) {
        const header = request.headers['x-csrf-token'];
        if (typeof header !== 'string' || !safeEqual(header, csrfTokenFor(token))) {
          throw new AppError('csrf_failed', 'This request could not be verified. Reload the page and try again.', 403);
        }
      }
      request.auth = { token, tokenHash, session: result.session };
    },

    async inWorkspace(request, workspaceId, permission, fn, options = {}) {
      const auth = request.auth;
      if (!auth) throw signedOut();
      const userId = auth.session.userId;
      return withDbContext(
        db,
        { userId },
        async (tx) => {
          // Membership is checked with the user's own context first. The workspace
          // context, which opens that workspace's rows, is set only for members.
          const before = await findMembership(tx, workspaceId, userId);
          if (!before) throw workspaceNotFound();
          await setDbContext(tx, { workspaceId });
          let role = before.role;
          if (options.lock) {
            if (!(await lockWorkspace(tx, workspaceId))) throw workspaceNotFound();
            // Re-read under the lock: a concurrent change may have removed or downgraded the caller.
            const after = await findMembership(tx, workspaceId, userId);
            if (!after) throw workspaceNotFound();
            role = after.role;
          }
          if (!can(role, permission)) throw permissionDenied();
          const guard = isUnsafeMethod(request.method) ? guardedRoute(request.method, request.routeOptions.url) : null;
          if (guard) {
            const refusal = operationRefusal(
              guard.category,
              await getOperationState(tx, workspaceId),
              config.OPERATOR_CONTACT ?? null,
            );
            if (refusal) throw new AppError(refusal.code, refusal.message, refusal.status);
            const taken = counted.has(request)
              ? { allowed: true, retryAfterSeconds: 0 }
              : counters.take(`${guard.limit}:${workspaceId}`, rules[guard.limit]);
            counted.add(request);
            if (!taken.allowed) {
              const minutes = Math.max(1, Math.ceil(taken.retryAfterSeconds / 60));
              throw new AppError(
                'operation_limited',
                `${LIMIT_MESSAGES[guard.limit]} Try again in about ${String(minutes)} minute${minutes === 1 ? '' : 's'}.`,
                429,
              );
            }
          }
          return fn(tx, { userId, workspaceId, role });
        },
        { snapshot: options.snapshot ?? false },
      );
    },
  };
}
