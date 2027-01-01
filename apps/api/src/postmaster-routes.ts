import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  errorBody,
  postmasterConnectResponse,
  postmasterDisconnectResponse,
  postmasterOverview,
  postmasterQuery,
  postmasterRefreshResponse,
  type PostmasterConnectResult,
  type PostmasterDetail,
  type PostmasterOverview,
} from '@coldoutbox/contracts';
import {
  POSTMASTER_CONNECTION_TEXT,
  POSTMASTER_METRICS,
  POSTMASTER_PERIODS,
  activityReason,
  can,
  highestValue,
  latestValue,
  postmasterDelayed,
  postmasterPeriod,
  postmasterSeries,
  sealingContext,
} from '@coldoutbox/core';
import {
  consumePostmasterAttempt,
  createPostmasterAttempt,
  deletePostmasterConnection,
  enqueuePostmasterSync,
  findMembership,
  getPostmasterConnection,
  listPostmasterDomains,
  listSenderDomains,
  readPostmasterStats,
  recordActivity,
  requestPostmasterRefresh,
  savePostmasterConnection,
  setDbContext,
  userDisplayName,
  withDbContext,
  type Database,
  type PgBoss,
  type PostmasterConnectionRow,
} from '@coldoutbox/db';
import {
  POSTMASTER_GOOGLE_ENDPOINTS,
  createPostmasterOAuth,
  isPostmasterError,
  simulatedPostmasterEndpoints,
  type PostmasterOAuth,
} from '@coldoutbox/providers';
import { AppError, postmasterSettings, type PostmasterSettings } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import type { ApiConfig } from './config.ts';
import { isSecretShape, newSecret, sha256Hex } from './security.ts';
import type { SessionTools } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema };
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export interface PostmasterRuntime {
  settings: PostmasterSettings;
  /** Null when Postmaster Tools is off or not configured. */
  oauth: PostmasterOAuth | null;
}

/** Postmaster Tools settings and the OAuth adapter from configuration (off unless configured). */
export function postmasterFromConfig(config: ApiConfig): PostmasterRuntime {
  const settings = postmasterSettings(config);
  if (!settings.configured || !settings.client) return { settings, oauth: null };
  const endpoints =
    settings.mode === 'simulated' && settings.simulatorUrl
      ? simulatedPostmasterEndpoints(settings.simulatorUrl)
      : POSTMASTER_GOOGLE_ENDPOINTS;
  return { settings, oauth: createPostmasterOAuth(settings.client, endpoints) };
}

export interface PostmasterRouteDeps {
  config: ApiConfig;
  db: Database;
  boss: PgBoss;
  tools: SessionTools;
  postmaster: PostmasterRuntime;
}

/** How long a person has to finish Google's consent screen. */
export const POSTMASTER_ATTEMPT_SECONDS = 600;
/** A person may ask for a refresh this often per workspace. Google updates the data about once a day. */
export const POSTMASTER_REFRESH_MINUTES = 10;
/** Opening the page reads Google again when the last read is older than this. */
export const POSTMASTER_AUTO_SYNC_HOURS = 6;
const CALLBACK_PATH = `${API_PREFIX}/postmaster-oauth`;
const ATTEMPT_SUFFIX = /^[0-9a-f]{12}$/;
const MAX_ATTEMPT_COOKIES = 8;
const BREAKDOWN = POSTMASTER_METRICS.filter((m) => m.group === 'breakdown');

const notConfigured = (settings: PostmasterSettings) =>
  new AppError(
    'postmaster_unavailable',
    settings.mode === 'off'
      ? 'Google Postmaster Tools is not turned on for this ColdOutbox server. The operator sets POSTMASTER_TOOLS=live with its Google client and the token keys.'
      : 'Google Postmaster Tools is turned on but not set up yet, so nothing is connected. The operator adds POSTMASTER_GOOGLE_CLIENT_ID and POSTMASTER_GOOGLE_CLIENT_SECRET (a client of its own) and the token keys (MAILBOX_TOKEN_KEYS and MAILBOX_TOKEN_KEY_ID); ops doctor lists what is missing.',
    409,
  );

function cookiePrefix(config: Pick<ApiConfig, 'APP_ENV'>): string {
  return config.APP_ENV === 'production' ? '__Secure-co_pm_' : 'co_pm_';
}

function cookieOptions(config: Pick<ApiConfig, 'APP_ENV'>, maxAge: number) {
  // Lax: the browser returns from Google with a top-level navigation. Scoped to the callback path.
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: `${CALLBACK_PATH}/`,
    secure: config.APP_ENV === 'production',
    maxAge,
  };
}

function readAttemptCookies(request: FastifyRequest, prefix: string): { name: string; secret: string }[] {
  const found: { name: string; secret: string }[] = [];
  for (const [name, value] of Object.entries(request.cookies)) {
    if (!name.startsWith(prefix) || !ATTEMPT_SUFFIX.test(name.slice(prefix.length))) continue;
    if (isSecretShape(value)) found.push({ name, secret: value });
    if (found.length >= MAX_ATTEMPT_COOKIES) break;
  }
  return found;
}

function nextRefreshAt(conn: PostmasterConnectionRow, now: Date): Date | null {
  const times = [
    conn.refreshRequestedAt ? conn.refreshRequestedAt.getTime() + POSTMASTER_REFRESH_MINUTES * 60_000 : 0,
    conn.retryAfter?.getTime() ?? 0,
  ];
  const next = Math.max(...times);
  return next > now.getTime() ? new Date(next) : null;
}

function syncing(conn: PostmasterConnectionRow, now: Date): boolean {
  const asked = conn.refreshRequestedAt;
  if (!asked || conn.status !== 'connected' || now.getTime() - asked.getTime() > POSTMASTER_REFRESH_MINUTES * 60_000)
    return false;
  return !conn.lastAttemptAt || asked.getTime() > conn.lastAttemptAt.getTime();
}

export function registerPostmasterRoutes(app: ApiApp, deps: PostmasterRouteDeps): void {
  const { config, db, boss, tools, postmaster } = deps;
  const { settings, oauth } = postmaster;
  const prefix = cookiePrefix(config);
  const base = `${API_PREFIX}/workspaces/:workspaceId/deliverability/postmaster`;

  // -------------------------------------------------------------------------
  // Overview: connection, sending domains and the dated statistics of one
  // -------------------------------------------------------------------------

  app.get<{ Params: { workspaceId: string }; Querystring: { domain?: string; days?: string } }>(
    base,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        querystring: {
          type: 'object',
          properties: { domain: { type: 'string', maxLength: 253 }, days: { type: 'string', maxLength: 3 } },
        },
        response: { 200: json(postmasterOverview), 422: errorSchema, ...errors },
      },
    },
    async (request): Promise<PostmasterOverview> => {
      const parsed = postmasterQuery.safeParse(request.query);
      if (!parsed.success) throw new AppError('invalid_period', 'Choose a period of 7, 30, 60, 90 or 120 days.', 422);
      const days = parsed.data.days ?? 30;
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.view', async (tx, access) => {
        const ws = access.workspaceId;
        const now = new Date();
        const canManage = can(access.role, 'deliverability.manage');
        const canRefresh = can(access.role, 'deliverability.check');
        let conn = await getPostmasterConnection(tx, ws);
        const sending = (await listSenderDomains(tx, ws)).map((d) => d.domain);

        // Opening the page reads Google again when the last read is old, never more often than the cooldown.
        if (
          settings.configured &&
          conn?.status === 'connected' &&
          canRefresh &&
          sending.length > 0 &&
          (!conn.lastAttemptAt || now.getTime() - conn.lastAttemptAt.getTime() > POSTMASTER_AUTO_SYNC_HOURS * 3_600_000)
        ) {
          const asked = await requestPostmasterRefresh(tx, ws, POSTMASTER_REFRESH_MINUTES);
          if (asked.allowed) {
            await enqueuePostmasterSync(tx, boss, ws);
            conn = await getPostmasterConnection(tx, ws);
          }
        }

        const rows = new Map((await listPostmasterDomains(tx, ws)).map((d) => [d.domain, d]));
        const domains = conn
          ? sending.map((domain) => {
              const r = rows.get(domain);
              return {
                domain,
                state: r?.state ?? ('not_synced' as const),
                lastAttemptAt: iso(r?.lastAttemptAt ?? null),
                lastSuccessAt: iso(r?.lastSuccessAt ?? null),
                latestReportDay: r?.latestReportOn ?? null,
                delayed: postmasterDelayed(r?.latestReportOn ?? null, now),
                rejectedValues: r?.rejectedValues ?? 0,
                simulated: r?.simulated ?? false,
              };
            })
          : [];

        let detail: PostmasterDetail | null = null;
        const chosen =
          domains.find((d) => d.domain === parsed.data.domain?.toLowerCase()) ??
          domains.find((d) => d.latestReportDay !== null) ??
          domains[0];
        if (chosen) {
          const period = postmasterPeriod(days, now);
          const series = postmasterSeries(
            await readPostmasterStats(tx, ws, chosen.domain, period.from, period.to),
            period.from,
            period.to,
          );
          detail = {
            domain: chosen.domain,
            days,
            from: period.from,
            to: period.to,
            dates: series.days,
            values: series.values,
            dayStatus: series.status,
            daysReported: series.status.filter((s) => s === 'reported').length,
            daysPartial: series.status.filter((s) => s === 'partial').length,
            breakdown: BREAKDOWN.map((m) => ({
              metric: m.key,
              label: m.label,
              errorType: m.errorType === 'temp_fail' ? ('temp_fail' as const) : ('reject' as const),
              latest: latestValue(series, m.key),
              highest: highestValue(series, m.key),
              daysReported: (series.values[m.key] ?? []).filter((v) => v !== null).length,
            })),
          };
        }

        return {
          mode: settings.mode,
          configured: settings.configured,
          canManage,
          canRefresh,
          periods: [...POSTMASTER_PERIODS],
          connection: conn
            ? {
                account: conn.accountEmail,
                status: conn.status,
                reason: conn.statusReason,
                reasonText: conn.statusReason ? POSTMASTER_CONNECTION_TEXT[conn.statusReason] : null,
                connectedBy: conn.connectedByName,
                connectedAt: conn.connectedAt.toISOString(),
                lastAttemptAt: iso(conn.lastAttemptAt),
                lastSuccessAt: iso(conn.lastSuccessAt),
                lastError: conn.lastError,
                nextRefreshAt: iso(nextRefreshAt(conn, now)),
                syncing: syncing(conn, now),
                simulated: conn.simulated,
              }
            : null,
          domains,
          detail,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // Consent: start (signed-in owner) and callback (from Google)
  // -------------------------------------------------------------------------

  app.post<{ Params: { workspaceId: string } }>(
    `${base}/connect`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: config.AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: 60_000 } },
      schema: { params: workspaceParams, response: { 200: json(postmasterConnectResponse), ...errors } },
    },
    async (request, res) => {
      const keyring = settings.keyring;
      if (!oauth || !keyring) throw notConfigured(settings);
      const origin = config.PUBLIC_ORIGIN ?? request.headers.origin;
      if (!origin) throw new AppError('origin_rejected', 'This request did not come from ColdOutbox.', 403);
      const redirectUri = `${origin}${CALLBACK_PATH}/callback`;
      const state = newSecret();
      const binding = newSecret();
      const verifier = randomBytes(32).toString('base64url');
      const attemptId = randomUUID();
      const loginHint = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'deliverability.manage',
        async (tx, access) => {
          const existing = await getPostmasterConnection(tx, access.workspaceId);
          await createPostmasterAttempt(tx, {
            id: attemptId,
            workspaceId: access.workspaceId,
            userId: access.userId,
            stateHash: sha256Hex(state),
            bindingHash: sha256Hex(binding),
            verifierSealed: keyring.seal(verifier, sealingContext.postmasterVerifier(attemptId)),
            redirectUri,
            ttlSeconds: POSTMASTER_ATTEMPT_SECONDS,
          });
          return existing?.accountEmail;
        },
      );
      const authorizationUrl = oauth.authorizationUrl({
        state,
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
        redirectUri,
        ...(loginHint ? { loginHint } : {}),
      });
      res.setCookie(
        `${prefix}${randomBytes(6).toString('hex')}`,
        binding,
        cookieOptions(config, POSTMASTER_ATTEMPT_SECONDS),
      );
      return { authorizationUrl };
    },
  );

  app.get<{ Querystring: Record<string, string | undefined> }>(
    `${CALLBACK_PATH}/callback`,
    {
      config: { rateLimit: { max: config.AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: 60_000 } },
      schema: { querystring: { type: 'object', additionalProperties: { type: 'string', maxLength: 4096 } } },
    },
    async (request, res) => {
      res.header('referrer-policy', 'no-referrer');
      let usedCookie: string | null = null;
      const finish = (result: PostmasterConnectResult, workspaceId: string | null) => {
        if (usedCookie) res.clearCookie(usedCookie, { ...cookieOptions(config, 0), maxAge: undefined });
        request.log.info({ result }, 'postmaster consent finished');
        return res.redirect(
          workspaceId
            ? `/w/${workspaceId}/deliverability?postmaster=${result}#postmaster`
            : `/postmaster-connection?postmaster=${result}`,
          303,
        );
      };
      const keyring = settings.keyring;
      const state = request.query.state;
      if (!state || !isSecretShape(state) || !oauth || !keyring) return finish('invalid', null);
      const stateHash = sha256Hex(state);
      const spent = await withDbContext(db, { postmasterStateHash: stateHash }, (tx) =>
        consumePostmasterAttempt(tx, stateHash),
      );
      if (spent.kind === 'unknown') return finish('invalid', null);
      if (spent.kind !== 'consumed') return finish('replayed', null);
      const attempt = spent.attempt;
      const bound = readAttemptCookies(request, prefix).find((c) => sha256Hex(c.secret) === attempt.bindingHash);
      // Without this browser's binding the callback is not the one it started; say nothing about it.
      if (!bound) return finish('invalid', null);
      usedCookie = bound.name;
      if (attempt.expiresAt.getTime() < Date.now()) return finish('expired', attempt.workspaceId);
      if (request.query.error)
        return finish(request.query.error === 'access_denied' ? 'denied' : 'failed', attempt.workspaceId);
      const code = request.query.code;
      if (!code) return finish('invalid', attempt.workspaceId);

      const allowed = async () =>
        withDbContext(db, { userId: attempt.userId }, async (tx) => {
          const member = await findMembership(tx, attempt.workspaceId, attempt.userId);
          return member !== null && can(member.role, 'deliverability.manage');
        });
      if (!(await allowed())) return finish('not_allowed', null);

      let consent;
      try {
        const verifier = keyring.openText(attempt.verifierSealed, sealingContext.postmasterVerifier(attempt.id));
        consent = await oauth.exchangeCode({ code, codeVerifier: verifier, redirectUri: attempt.redirectUri });
      } catch (error) {
        const kind = isPostmasterError(error) ? error.kind : 'unknown';
        request.log.warn({ kind }, 'postmaster authorization not completed');
        return finish(
          kind === 'permission_missing' ? 'missing_permission' : kind === 'invalid_grant_code' ? 'expired' : 'failed',
          attempt.workspaceId,
        );
      }

      const outcome = await withDbContext(db, { userId: attempt.userId }, async (tx) => {
        // Checked again in the transaction that stores the authorization.
        const member = await findMembership(tx, attempt.workspaceId, attempt.userId);
        if (!member || !can(member.role, 'deliverability.manage')) return 'not_allowed' as const;
        await setDbContext(tx, { workspaceId: attempt.workspaceId });
        const saved = await savePostmasterConnection(tx, {
          workspaceId: attempt.workspaceId,
          accountEmail: consent.account.email,
          accountSubjectHash: sha256Hex(`google:${consent.account.subject}`),
          grantedScopes: consent.grantedScopes,
          keyId: keyring.currentId,
          sealed: keyring.seal(consent.credential, sealingContext.postmaster(attempt.workspaceId)),
          simulated: settings.mode === 'simulated',
          userId: attempt.userId,
        });
        await recordActivity(tx, {
          workspaceId: attempt.workspaceId,
          actorUserId: attempt.userId,
          actorName: await userDisplayName(tx, attempt.userId),
          action: 'postmaster.connected',
          reason: activityReason.postmasterConnected(saved.reconnected),
          subjectType: 'integration',
          subjectId: attempt.workspaceId,
          subjectLabel: 'Google Postmaster Tools',
          details: { account: saved.accountChanged ? 'changed' : 'same' },
          correlationId: request.id,
        });
        await requestPostmasterRefresh(tx, attempt.workspaceId, 0);
        await enqueuePostmasterSync(tx, boss, attempt.workspaceId);
        return saved.reconnected ? ('reconnected' as const) : ('connected' as const);
      });
      return finish(outcome, outcome === 'not_allowed' ? null : attempt.workspaceId);
    },
  );

  // -------------------------------------------------------------------------
  // Refresh and disconnect
  // -------------------------------------------------------------------------

  app.post<{ Params: { workspaceId: string } }>(
    `${base}/refresh`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 5, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        response: { 202: json(postmasterRefreshResponse), 429: errorSchema, ...errors },
      },
    },
    async (request, res) => {
      if (!settings.configured) throw notConfigured(settings);
      const result = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'deliverability.check',
        async (tx, access) => {
          const conn = await getPostmasterConnection(tx, access.workspaceId);
          if (!conn)
            throw new AppError(
              'postmaster_not_connected',
              'Connect Google Postmaster Tools first. An owner does this.',
              409,
            );
          if (conn.status !== 'connected')
            throw new AppError(
              'postmaster_needs_reconnect',
              conn.statusReason ? POSTMASTER_CONNECTION_TEXT[conn.statusReason] : 'Connect Postmaster Tools again.',
              409,
            );
          if ((await listSenderDomains(tx, access.workspaceId)).length === 0)
            throw new AppError('no_domains', 'Connect a mailbox first. Its domain is then read here.', 409);
          const asked = await requestPostmasterRefresh(tx, access.workspaceId, POSTMASTER_REFRESH_MINUTES);
          if (!asked.allowed) {
            const minutes = Math.max(1, Math.ceil((asked.nextAt.getTime() - Date.now()) / 60_000));
            throw new AppError(
              'postmaster_refresh_wait',
              `Postmaster Tools was read moments ago. Google updates it about once a day; refresh again in about ${String(minutes)} minute${minutes === 1 ? '' : 's'}.`,
              429,
            );
          }
          return { queued: await enqueuePostmasterSync(tx, boss, access.workspaceId) };
        },
      );
      return res.status(202).send(result);
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${base}/disconnect`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(postmasterDisconnectResponse), ...errors } },
    },
    async (request) => {
      const removed = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'deliverability.manage',
        async (tx, access) => {
          const conn = await getPostmasterConnection(tx, access.workspaceId, { lock: true });
          if (!conn) return null;
          let credential: string | null = null;
          if (conn.sealed && settings.keyring) {
            try {
              credential = settings.keyring.openText(conn.sealed, sealingContext.postmaster(access.workspaceId));
            } catch {
              credential = null;
            }
          }
          await deletePostmasterConnection(tx, access.workspaceId);
          return { credential, workspaceId: access.workspaceId };
        },
      );
      if (!removed) return { revocation: 'not_attempted' as const };
      // Revoked after the deletion committed; with a client shared with mailboxes, revoking would also end
      // those mailbox permissions at Google, so it is left to the person.
      let revocation: 'revoked' | 'failed' | 'not_attempted' = 'not_attempted';
      if (removed.credential && oauth && !settings.sharesMailboxClient)
        revocation = await oauth.revoke(removed.credential);
      await tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: request.auth?.session.displayName ?? 'Owner',
          action: 'postmaster.disconnected',
          reason: activityReason.postmasterDisconnected(revocation === 'revoked'),
          subjectType: 'integration',
          subjectId: access.workspaceId,
          subjectLabel: 'Google Postmaster Tools',
          correlationId: request.id,
        });
      });
      return { revocation };
    },
  );
}
