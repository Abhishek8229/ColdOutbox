import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  accessChangeRequest,
  connectMailboxRequest,
  connectMailboxResponse,
  disconnectResponse,
  errorBody,
  mailboxOverview,
  type DomainGroup,
  type MailboxActivity,
  type MailboxConnectResult,
  type MailboxOverview,
  type MailboxSummary,
} from '@coldoutbox/contracts';
import {
  MAIL_PROVIDER_LABELS,
  STATUS_REASON_TEXT,
  SYNC_ERROR_TEXT,
  VISIBLE_FAILURES,
  activityReason,
  can,
  domainOf,
  isPersonalGoogleAddress,
  sealingContext,
  grantsSend,
} from '@coldoutbox/core';
import {
  consumeConnectAttempt,
  countMailboxes,
  createConnectAttempt,
  deleteMailbox,
  enqueueMailboxSync,
  findMailbox,
  findMailboxByAccount,
  findMailboxByAddresses,
  findMembership,
  grantMailboxAccess,
  insertMailbox,
  listMailboxAccess,
  listMailboxOverview,
  loadCredential,
  lockWorkspace,
  markMailboxConnected,
  readableMailboxIds,
  recordActivity,
  replaceAliases,
  revokeMailboxAccess,
  saveCredential,
  scheduleSync,
  setDbContext,
  stopMailbox,
  userDisplayName,
  withDbContext,
  type Database,
  type MailboxIdentity,
  type MailboxRecord,
  type PgBoss,
} from '@coldoutbox/db';
import { isConsumerTenant, isMailProviderError, type MailProviders } from '@coldoutbox/providers';
import { AppError, genuineRecordsOnly, type MailboxSettings } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import type { ApiConfig } from './config.ts';
import { isSecretShape, newSecret, sha256Hex } from './security.ts';
import { permissionDenied, type SessionTools, type WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export interface MailboxRuntime {
  settings: MailboxSettings;
  providers: MailProviders | null;
}

export interface MailboxRouteDeps {
  config: ApiConfig;
  db: Database;
  boss: PgBoss;
  tools: SessionTools;
  mail: MailboxRuntime;
}

/** How long a person has to finish the provider's consent screen. */
export const CONNECT_ATTEMPT_SECONDS = 600;
const CALLBACK_PATH = `${API_PREFIX}/mailbox-oauth`;
const MAX_ATTEMPT_COOKIES = 8;
const ATTEMPT_SUFFIX = /^[0-9a-f]{12}$/;

const mailboxParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, mailboxId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'mailboxId'],
} as const;

const mailboxNotFound = () =>
  new AppError('mailbox_not_found', 'This mailbox is not connected to this workspace.', 404);
const mailboxesOff = () =>
  new AppError(
    'mailboxes_unavailable',
    'Mailbox connections are not set up on this server. The operator sets MAILBOX_PROVIDERS=live, the token keys (MAILBOX_TOKEN_KEYS and MAILBOX_TOKEN_KEY_ID) and a Google or Microsoft mailbox client ID and secret; ops doctor lists what is missing.',
    409,
  );

const TEST_MAILBOX =
  'This mailbox was made by the local test simulator and is not used here. Remove it, then connect a real mailbox.';

const isUniqueViolation = (error: unknown): boolean =>
  (error as { cause?: { code?: string } }).cause?.code === '23505' || (error as { code?: string }).code === '23505';

function attemptCookiePrefix(config: Pick<ApiConfig, 'APP_ENV'>): string {
  // Lax, not Strict: the browser comes back from the provider's site with a top-level navigation,
  // and only Lax cookies travel on it. Scoped to the callback path, HttpOnly, ten minutes.
  return config.APP_ENV === 'production' ? '__Secure-co_mbx_' : 'co_mbx_';
}

function attemptCookieOptions(config: Pick<ApiConfig, 'APP_ENV'>, maxAge: number) {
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

const base64url = (buf: Buffer) => buf.toString('base64url');

function summary(
  row: Awaited<ReturnType<typeof listMailboxOverview>>[number],
  access: { userId: string; role: WorkspaceAccess['role'] },
  readable: Set<string>,
  grants: Map<string, { userId: string; displayName: string; role: string; grantedAt: Date }[]>,
  /** This server reports genuine records only. */
  genuineOnly: boolean,
): MailboxSummary {
  const canRead = can(access.role, 'inbox.read') && readable.has(row.id);
  const testOnly = genuineOnly && row.simulated;
  const connectedByYou = row.connectedBy === access.userId;
  const owner = can(access.role, 'mailboxes.manage');
  const problemCode =
    row.status === 'connected' && row.consecutiveFailures >= VISIBLE_FAILURES && row.lastError
      ? row.lastError
      : row.status === 'connected' && row.phase === 'rebuilding'
        ? 'history_expired'
        : null;
  return {
    id: row.id,
    provider: row.provider,
    email: row.email,
    displayName: row.displayName,
    domain: row.domain,
    aliases: row.aliases,
    status: row.status,
    statusReason: row.statusReason,
    statusText: testOnly ? TEST_MAILBOX : row.statusReason ? STATUS_REASON_TEXT[row.statusReason] : null,
    simulated: row.simulated,
    canSend: !testOnly && grantsSend(row.grantedScopes),
    connectedBy: row.connectedByName,
    connectedByYou,
    connectedAt: row.connectedAt.toISOString(),
    statusChangedAt: row.statusChangedAt.toISOString(),
    sync: {
      phase: row.phase as MailboxSummary['sync']['phase'],
      coverage: row.coverage as MailboxSummary['sync']['coverage'],
      lastSuccessAt: iso(row.lastSuccessAt),
      lastAttemptAt: iso(row.lastAttemptAt),
      nextSyncAt: iso(row.nextSyncAt),
      syncing: row.syncing,
      lastRebuildAt: iso(row.lastRebuildAt),
      problem: problemCode
        ? {
            code: problemCode,
            text: (SYNC_ERROR_TEXT as Record<string, string | undefined>)[problemCode] ?? SYNC_ERROR_TEXT.unexpected,
            at: iso(problemCode === 'history_expired' ? row.lastRebuildAt : row.lastErrorAt),
          }
        : null,
    },
    canRead,
    activity:
      canRead && !testOnly
        ? {
            conversations: row.conversations,
            inbound30: row.inbound30,
            outbound30: row.outbound30,
            lastMessageAt: iso(row.lastMessageAt),
          }
        : null,
    access:
      connectedByYou || owner
        ? (grants.get(row.id) ?? []).map((g) => ({ ...g, grantedAt: g.grantedAt.toISOString() }))
        : null,
    canManageAccess: connectedByYou || owner,
    canGrantAccess: connectedByYou || (owner && !row.connectorIsMember),
  };
}

function combine(list: MailboxSummary[]): MailboxActivity {
  const readable = list.filter((m) => m.activity !== null).map((m) => m.activity as MailboxActivity);
  const last = readable
    .map((a) => a.lastMessageAt)
    .filter((v): v is string => v !== null)
    .sort()
    .at(-1);
  return {
    conversations: readable.reduce((n, a) => n + a.conversations, 0),
    inbound30: readable.reduce((n, a) => n + a.inbound30, 0),
    outbound30: readable.reduce((n, a) => n + a.outbound30, 0),
    lastMessageAt: last ?? null,
  };
}

export function registerMailboxRoutes(app: ApiApp, deps: MailboxRouteDeps): void {
  const { config, db, boss, tools, mail } = deps;
  const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema };
  const prefix = attemptCookiePrefix(config);
  const keyring = mail.settings.keyring;

  const settingsView = (): MailboxOverview['settings'] => ({
    mode: mail.providers ? mail.settings.mode : 'off',
    providers: (['google', 'microsoft'] as const).map((provider) => ({
      provider,
      available: Boolean(mail.providers?.oauth[provider]),
    })),
    maxPerWorkspace: mail.settings.maxPerWorkspace,
    lookbackDays: mail.settings.lookbackDays,
    syncMinutes: mail.settings.syncMinutes,
  });

  // -------------------------------------------------------------------------
  // Overview: domains above mailboxes (1.02), status and sync (1.04)
  // -------------------------------------------------------------------------

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/mailboxes`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(mailboxOverview), ...errors } },
    },
    async (request): Promise<MailboxOverview> =>
      tools.inWorkspace(request, request.params.workspaceId, 'mailboxes.view', async (tx, access) => {
        const rows = await listMailboxOverview(tx, access.workspaceId);
        const readable = new Set(await readableMailboxIds(tx, access.workspaceId, access.userId));
        const grants = await listMailboxAccess(
          tx,
          access.workspaceId,
          rows.map((r) => r.id),
        );
        const genuineOnly = genuineRecordsOnly(config.APP_ENV, mail.settings.mode);
        const summaries = rows.map((r) => summary(r, access, readable, grants, genuineOnly));
        const byDomain = new Map<string, MailboxSummary[]>();
        for (const s of summaries) byDomain.set(s.domain, [...(byDomain.get(s.domain) ?? []), s]);
        const domains: DomainGroup[] = [...byDomain.entries()].map(([domain, list]) => ({
          domain,
          mailboxes: list,
          connected: list.filter((m) => m.status === 'connected').length,
          activity: combine(list),
        }));
        return {
          settings: settingsView(),
          domains,
          total: summaries.length,
          connected: summaries.filter((s) => s.status === 'connected').length,
          needsAttention: summaries.filter((s) => s.status !== 'connected' || s.sync.problem !== null).length,
        };
      }),
  );

  // -------------------------------------------------------------------------
  // Consent: start (signed in, owner) and callback (from the provider)
  // -------------------------------------------------------------------------

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/mailboxes/connect`,
    {
      preHandler: tools.requireSession,
      // Consent flows share the sign-in limit per address.
      config: { rateLimit: { max: config.AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(connectMailboxRequest),
        response: { 200: json(connectMailboxResponse), 422: errorSchema, ...errors },
      },
    },
    async (request, reply) => {
      const input = connectMailboxRequest.parse(request.body);
      const oauth = mail.providers?.oauth[input.provider];
      if (!mail.providers || !oauth || !keyring) throw mailboxesOff();
      const origin = config.PUBLIC_ORIGIN ?? request.headers.origin;
      if (!origin) throw new AppError('origin_rejected', 'This request did not come from ColdOutbox.', 403);
      const redirectUri = `${origin}${CALLBACK_PATH}/${input.provider}/callback`;
      const state = newSecret();
      const binding = newSecret();
      const verifier = base64url(randomBytes(32));
      const attemptId = randomUUID();
      let loginHint: string | undefined;

      await tools.inWorkspace(request, request.params.workspaceId, 'mailboxes.manage', async (tx, access) => {
        if (input.reconnectMailboxId) {
          const mailbox = await findMailbox(tx, access.workspaceId, input.reconnectMailboxId);
          if (!mailbox || mailbox.provider !== input.provider) throw mailboxNotFound();
          loginHint = mailbox.email;
        } else if ((await countMailboxes(tx, access.workspaceId)) >= mail.settings.maxPerWorkspace) {
          throw new AppError(
            'mailbox_limit',
            `This workspace already has ${String(mail.settings.maxPerWorkspace)} mailboxes, the most this server allows.`,
            409,
          );
        }
        await createConnectAttempt(tx, {
          id: attemptId,
          workspaceId: access.workspaceId,
          userId: access.userId,
          provider: input.provider,
          stateHash: sha256Hex(state),
          bindingHash: sha256Hex(binding),
          verifierSealed: keyring.seal(verifier, sealingContext.verifier(attemptId)),
          redirectUri,
          reconnectMailboxId: input.reconnectMailboxId ?? null,
          sending: input.sending ?? false,
          ttlSeconds: CONNECT_ATTEMPT_SECONDS,
        });
      });

      let authorizationUrl: string;
      try {
        authorizationUrl = await oauth.authorizationUrl({
          state,
          codeChallenge: base64url(createHash('sha256').update(verifier).digest()),
          redirectUri,
          ...(loginHint ? { loginHint } : {}),
          // S06: send permission only when the owner chose Allow sending for this mailbox.
          ...(input.sending ? { sending: true } : {}),
        });
      } catch (error) {
        request.log.warn({ kind: isMailProviderError(error) ? error.kind : 'unknown' }, 'consent URL not built');
        throw new AppError(
          'provider_unavailable',
          `${MAIL_PROVIDER_LABELS[input.provider]} could not be reached. Try again in a moment.`,
          502,
        );
      }
      reply.setCookie(
        `${prefix}${randomBytes(6).toString('hex')}`,
        binding,
        attemptCookieOptions(config, CONNECT_ATTEMPT_SECONDS),
      );
      return { authorizationUrl };
    },
  );

  app.get<{ Params: { provider: string }; Querystring: Record<string, string | undefined> }>(
    `${CALLBACK_PATH}/:provider/callback`,
    {
      config: { rateLimit: { max: config.AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: 60_000 } },
      schema: {
        params: {
          type: 'object',
          properties: { provider: { type: 'string', enum: ['google', 'microsoft'] } },
          required: ['provider'],
        },
        querystring: { type: 'object', additionalProperties: { type: 'string', maxLength: 4096 } },
      },
    },
    async (request, reply) => {
      reply.header('referrer-policy', 'no-referrer');
      const provider = request.params.provider as 'google' | 'microsoft';
      // Only this attempt's cookie is cleared: consent in another tab keeps its own.
      let usedCookie: string | null = null;
      const finish = (result: MailboxConnectResult, workspaceId: string | null, mailboxId?: string) => {
        if (usedCookie) reply.clearCookie(usedCookie, { ...attemptCookieOptions(config, 0), maxAge: undefined });
        const target = workspaceId
          ? `/w/${workspaceId}/mailboxes?connect=${result}${mailboxId ? `&mailbox=${mailboxId}` : ''}`
          : `/mailbox-connection?connect=${result}`;
        request.log.info({ result, provider }, 'mailbox consent finished');
        return reply.redirect(target, 303);
      };

      const state = request.query.state;
      if (!state || !isSecretShape(state) || !mail.providers || !keyring) return finish('invalid', null);
      const stateHash = sha256Hex(state);
      const spent = await withDbContext(db, { mailboxStateHash: stateHash }, (tx) =>
        consumeConnectAttempt(tx, stateHash),
      );
      if (spent.kind === 'unknown') return finish('invalid', null);
      if (spent.kind !== 'consumed') return finish('replayed', null);
      const attempt = spent.attempt;
      const cookies = readAttemptCookies(request, prefix);
      const bound = cookies.find((c) => sha256Hex(c.secret) === attempt.bindingHash);
      // Without the browser binding this callback is not the one that browser started; say nothing about it.
      if (!bound || attempt.provider !== provider) return finish('invalid', null);
      usedCookie = bound.name;
      if (attempt.expiresAt.getTime() < Date.now()) return finish('expired', attempt.workspaceId);
      if (request.query.error) {
        // access_denied is the person cancelling; anything else (consent_required, a tenant policy) is not.
        const denied = request.query.error === 'access_denied';
        const policy = /consent_required|admin|interaction_required|unauthorized_client/.test(request.query.error);
        return finish(denied ? 'denied' : policy ? 'admin_policy' : 'failed', attempt.workspaceId);
      }
      const code = request.query.code;
      if (!code) return finish('invalid', attempt.workspaceId);

      // The person who started must still be allowed to connect mailboxes here.
      const stillAllowed = await withDbContext(db, { userId: attempt.userId }, async (tx) => {
        const member = await findMembership(tx, attempt.workspaceId, attempt.userId);
        return member !== null && can(member.role, 'mailboxes.manage');
      });
      if (!stillAllowed) return finish('not_allowed', null);

      const oauth = mail.providers.oauth[provider];
      if (!oauth) return finish('failed', attempt.workspaceId);
      let exchanged;
      try {
        const verifier = keyring.openText(attempt.verifierSealed, sealingContext.verifier(attempt.id));
        exchanged = await oauth.exchangeCode({
          code,
          codeVerifier: verifier,
          redirectUri: attempt.redirectUri,
          sending: attempt.sending,
        });
      } catch (error) {
        const kind = isMailProviderError(error) ? error.kind : 'unknown';
        request.log.warn({ kind, provider }, 'mailbox authorization not completed');
        const result: MailboxConnectResult =
          kind === 'permission_missing'
            ? 'missing_permission'
            : kind === 'invalid_grant_code'
              ? 'expired'
              : kind === 'admin_policy'
                ? 'admin_policy'
                : 'failed';
        return finish(result, attempt.workspaceId);
      }
      const { account, credential } = exchanged;
      // The new authorization is discarded, never revoked: for Google, revoking would also end the
      // grant another workspace or the person's own earlier connection may rely on.
      if (provider === 'google' && isPersonalGoogleAddress(account.email))
        return finish('personal_account', attempt.workspaceId);
      if (provider === 'microsoft' && isConsumerTenant(account.tenantId))
        return finish('personal_account', attempt.workspaceId);

      const identity: MailboxIdentity = {
        provider,
        providerAccountId: account.providerAccountId,
        email: account.email,
        displayName: account.displayName,
        domain: domainOf(account.email),
        grantedScopes: account.grantedScopes.slice(0, 20),
        simulated: mail.providers.mode === 'simulated',
      };

      const outcome = await withDbContext(db, { userId: attempt.userId }, async (tx) => {
        const member = await findMembership(tx, attempt.workspaceId, attempt.userId);
        if (!member || !can(member.role, 'mailboxes.manage')) return { result: 'not_allowed' as const };
        await setDbContext(tx, { workspaceId: attempt.workspaceId });
        await lockWorkspace(tx, attempt.workspaceId);
        const actorName = await userDisplayName(tx, attempt.userId);

        let mailbox: MailboxRecord | null;
        let reconnect: boolean;
        if (attempt.reconnectMailboxId) {
          mailbox = await findMailbox(tx, attempt.workspaceId, attempt.reconnectMailboxId, { lock: true });
          if (!mailbox) return { result: 'failed' as const };
          if (
            mailbox.provider !== provider ||
            mailbox.providerAccountId !== account.providerAccountId ||
            (mailbox.simulated && !identity.simulated)
          )
            return { result: 'account_mismatch' as const, mailboxId: mailbox.id };
          reconnect = true;
        } else {
          mailbox = await findMailboxByAccount(tx, attempt.workspaceId, provider, account.providerAccountId);
          reconnect = mailbox !== null;
        }
        if (!mailbox) {
          // An alias of a connected mailbox is the same mailbox: it never adds capacity (1.01).
          const alias = await findMailboxByAddresses(tx, attempt.workspaceId, [account.email]);
          if (alias) return { result: 'alias_of_existing' as const, mailboxId: alias.id };
          if ((await countMailboxes(tx, attempt.workspaceId)) >= mail.settings.maxPerWorkspace)
            return { result: 'limit' as const };
          try {
            mailbox = await tx.transaction((sp) => insertMailbox(sp, attempt.workspaceId, attempt.userId, identity));
          } catch (error) {
            if (isUniqueViolation(error)) return { result: 'connected_elsewhere' as const };
            throw error;
          }
        } else {
          const existing = mailbox;
          try {
            // A savepoint: if another workspace connected the account meanwhile, nothing here changes.
            await tx.transaction((sp) => markMailboxConnected(sp, attempt.workspaceId, existing.id, identity));
          } catch (error) {
            if (isUniqueViolation(error)) return { result: 'connected_elsewhere' as const, mailboxId: existing.id };
            throw error;
          }
        }
        await replaceAliases(tx, attempt.workspaceId, mailbox.id, account.aliases);
        await saveCredential(
          tx,
          attempt.workspaceId,
          mailbox.id,
          keyring.currentId,
          keyring.seal(credential, sealingContext.credential(attempt.workspaceId, mailbox.id)),
        );
        if (!reconnect || mailbox.connectedBy === attempt.userId) {
          await grantMailboxAccess(tx, attempt.workspaceId, mailbox.id, attempt.userId, attempt.userId);
        }
        await scheduleSync(tx, attempt.workspaceId, mailbox.id, 0);
        await enqueueMailboxSync(tx, boss, attempt.workspaceId, mailbox.id);
        await recordActivity(tx, {
          workspaceId: attempt.workspaceId,
          actorUserId: attempt.userId,
          actorName,
          action: reconnect ? 'mailbox.reconnected' : 'mailbox.connected',
          reason: reconnect
            ? activityReason.mailboxReconnected()
            : activityReason.mailboxConnected(MAIL_PROVIDER_LABELS[provider]),
          subjectType: 'mailbox',
          subjectId: mailbox.id,
          subjectLabel: identity.domain,
          details: { provider },
          correlationId: request.id,
        });
        return { result: reconnect ? ('reconnected' as const) : ('connected' as const), mailboxId: mailbox.id };
      });
      return finish(outcome.result, attempt.workspaceId, 'mailboxId' in outcome ? outcome.mailboxId : undefined);
    },
  );

  // -------------------------------------------------------------------------
  // Disconnect, remove, sync now
  // -------------------------------------------------------------------------

  /** Stop the mailbox at once, then revoke at the provider with the credential read before deletion. */
  const disconnect = async (
    request: FastifyRequest<{ Params: { workspaceId: string; mailboxId: string } }>,
    remove: boolean,
  ) => {
    const stopped = await tools.inWorkspace(
      request,
      request.params.workspaceId,
      'mailboxes.manage',
      async (tx, access) => {
        const mailbox = await findMailbox(tx, access.workspaceId, request.params.mailboxId, { lock: true });
        if (!mailbox) throw mailboxNotFound();
        const stored = await loadCredential(tx, access.workspaceId, mailbox.id);
        let credential: string | null = null;
        if (stored && keyring) {
          try {
            credential = keyring.openText(stored.sealed, sealingContext.credential(access.workspaceId, mailbox.id));
          } catch {
            credential = null;
          }
        }
        const changed = mailbox.status === 'connected' || stored !== null;
        if (changed) await stopMailbox(tx, access.workspaceId, mailbox.id, 'disconnected', 'disconnected_by_user');
        return { mailbox, credential, changed };
      },
    );
    let revocation: 'revoked' | 'not_supported' | 'failed' | 'not_needed' = 'not_needed';
    // A test simulator's authorization is never sent to a real provider.
    const testOnly = stopped.mailbox.simulated && mail.settings.mode !== 'simulated';
    const oauth = testOnly ? undefined : mail.providers?.oauth[stopped.mailbox.provider];
    if (stopped.credential && oauth) revocation = await oauth.revoke(stopped.credential);
    else if (stopped.credential && !testOnly) revocation = 'failed';

    await tools.inWorkspace(request, request.params.workspaceId, 'mailboxes.manage', async (tx, access) => {
      const actorName = request.auth?.session.displayName ?? 'Owner';
      if (!remove && !stopped.changed) return;
      let conversations = 0;
      if (remove) conversations = await deleteMailbox(tx, access.workspaceId, stopped.mailbox.id);
      await recordActivity(tx, {
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        actorName,
        action: remove ? 'mailbox.removed' : 'mailbox.disconnected',
        reason: remove
          ? activityReason.mailboxRemoved(conversations)
          : activityReason.mailboxDisconnected(revocation === 'revoked'),
        subjectType: 'mailbox',
        subjectId: stopped.mailbox.id,
        subjectLabel: stopped.mailbox.domain,
        details: { provider: stopped.mailbox.provider },
        correlationId: request.id,
      });
    });
    return { revocation };
  };

  app.post<{ Params: { workspaceId: string; mailboxId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/mailboxes/:mailboxId/disconnect`,
    {
      preHandler: tools.requireSession,
      schema: { params: mailboxParams, response: { 200: json(disconnectResponse), ...errors } },
    },
    (request) => disconnect(request, false),
  );

  app.delete<{ Params: { workspaceId: string; mailboxId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/mailboxes/:mailboxId`,
    {
      preHandler: tools.requireSession,
      schema: { params: mailboxParams, response: { 200: json(disconnectResponse), ...errors } },
    },
    (request) => disconnect(request, true),
  );

  app.post<{ Params: { workspaceId: string; mailboxId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/mailboxes/:mailboxId/sync`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: { params: mailboxParams, response: { 204: { type: 'null' }, ...errors } },
    },
    async (request, reply) => {
      await tools.inWorkspace(request, request.params.workspaceId, 'mailboxes.view', async (tx, access) => {
        const mailbox = await findMailbox(tx, access.workspaceId, request.params.mailboxId);
        if (!mailbox) throw mailboxNotFound();
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        if (!can(access.role, 'mailboxes.manage') && !readable.includes(mailbox.id)) throw permissionDenied();
        if (mailbox.simulated && mail.settings.mode !== 'simulated')
          throw new AppError('mailbox_simulated', TEST_MAILBOX, 409);
        if (mailbox.status !== 'connected') {
          throw new AppError('mailbox_not_connected', 'Reconnect this mailbox before syncing it.', 409);
        }
        await scheduleSync(tx, access.workspaceId, mailbox.id, 0);
        await enqueueMailboxSync(tx, boss, access.workspaceId, mailbox.id);
      });
      return reply.status(204).send();
    },
  );

  // -------------------------------------------------------------------------
  // Message access per mailbox
  // -------------------------------------------------------------------------

  app.put<{ Params: { workspaceId: string; mailboxId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/mailboxes/:mailboxId/access`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: mailboxParams,
        body: jsonInput(accessChangeRequest),
        response: { 204: { type: 'null' }, 422: errorSchema, ...errors },
      },
    },
    async (request, reply) => {
      const { userId } = accessChangeRequest.parse(request.body);
      await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'mailboxes.view',
        async (tx, access) => {
          const mailbox = await findMailbox(tx, access.workspaceId, request.params.mailboxId, { lock: true });
          if (!mailbox) throw mailboxNotFound();
          // The person whose consent connected the mailbox decides who reads it. If they left the
          // workspace, an owner takes over.
          const connectorStillMember = (await findMembership(tx, access.workspaceId, mailbox.connectedBy)) !== null;
          const mayGrant =
            mailbox.connectedBy === access.userId || (!connectorStillMember && can(access.role, 'mailboxes.manage'));
          if (!mayGrant) throw permissionDenied();
          const target = await findMembership(tx, access.workspaceId, userId);
          if (!target) throw new AppError('member_not_found', 'This person is not a member of the workspace.', 404);
          if (!can(target.role, 'inbox.read')) {
            throw new AppError(
              'role_cannot_read_inbox',
              'Only owners and operators can read mailboxes. Change their role first.',
              409,
            );
          }
          if (await grantMailboxAccess(tx, access.workspaceId, mailbox.id, userId, access.userId)) {
            const name = await userDisplayName(tx, userId);
            await recordActivity(tx, {
              workspaceId: access.workspaceId,
              actorUserId: access.userId,
              actorName: request.auth?.session.displayName ?? 'Member',
              action: 'mailbox.access_granted',
              reason: activityReason.accessGranted(name),
              subjectType: 'mailbox',
              subjectId: mailbox.id,
              subjectLabel: mailbox.domain,
              correlationId: request.id,
            });
          }
        },
        { lock: true },
      );
      return reply.status(204).send();
    },
  );

  app.delete<{ Params: { workspaceId: string; mailboxId: string; userId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/mailboxes/:mailboxId/access/:userId`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string', format: 'uuid' },
            mailboxId: { type: 'string', format: 'uuid' },
            userId: { type: 'string', format: 'uuid' },
          },
          required: ['workspaceId', 'mailboxId', 'userId'],
        },
        response: { 204: { type: 'null' }, ...errors },
      },
    },
    async (request, reply) => {
      await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'mailboxes.view',
        async (tx, access) => {
          const mailbox = await findMailbox(tx, access.workspaceId, request.params.mailboxId, { lock: true });
          if (!mailbox) throw mailboxNotFound();
          // Anyone can give up their own access; the connector and owners can take anyone's away.
          const mayRevoke =
            request.params.userId === access.userId ||
            mailbox.connectedBy === access.userId ||
            can(access.role, 'mailboxes.manage');
          if (!mayRevoke) throw permissionDenied();
          if (await revokeMailboxAccess(tx, access.workspaceId, mailbox.id, request.params.userId)) {
            const name = await userDisplayName(tx, request.params.userId);
            await recordActivity(tx, {
              workspaceId: access.workspaceId,
              actorUserId: access.userId,
              actorName: request.auth?.session.displayName ?? 'Member',
              action: 'mailbox.access_removed',
              reason: activityReason.accessRemoved(name),
              subjectType: 'mailbox',
              subjectId: mailbox.id,
              subjectLabel: mailbox.domain,
              correlationId: request.id,
            });
          }
        },
        { lock: true },
      );
      return reply.status(204).send();
    },
  );
}

export type { FastifyReply };
