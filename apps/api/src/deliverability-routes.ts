import { z } from 'zod';
import {
  API_PREFIX,
  deliverabilityOverview,
  dkimSelectorsRequest,
  errorBody,
  integrationKeyRequest,
  queuedResponse,
  type DeliverabilityOverview,
  type SenderDomainView,
} from '@coldoutbox/contracts';
import {
  BLOCKLIST_STALE_HOURS,
  DOMAIN_HEALTH_TTL_HOURS,
  activityReason,
  can,
  dkimSelectorsFor,
  holdApplies,
  isDkimSelector,
  mailboxReadiness,
  sealingContext,
  todayUtc,
  worstStatus,
  type BlocklistState,
  type CheckStatus,
  type HealthCheck,
  grantsSend,
} from '@coldoutbox/core';
import {
  deleteIntegration,
  enqueueBlocklistRefresh,
  enqueueSenderDomainChecks,
  failureCountsByMailbox,
  getIntegration,
  listHolds,
  listMailboxOverview,
  listRecipientEvents,
  listSenderDomains,
  markHealthRequested,
  recordActivity,
  saveIntegration,
  setDkimSelectors,
  type PgBoss,
  type SenderDomainRow,
  type Transaction,
} from '@coldoutbox/db';
import { AppError, genuineRecordsOnly, type BlocklistSettings } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import type { ApiConfig } from './config.ts';
import { toEventView, toHoldView } from './protection-views.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema };

const domainParams = {
  type: 'object',
  properties: {
    workspaceId: { type: 'string', format: 'uuid' },
    domain: { type: 'string', minLength: 3, maxLength: 253 },
  },
  required: ['workspaceId', 'domain'],
} as const;

const BLOCKLIST_SETUP =
  'Blocklist monitoring is not set up on this ColdOutbox server. The operator sets BLOCKLIST_MONITOR=live with MAILBOX_TOKEN_KEYS and MAILBOX_TOKEN_KEY_ID; then each workspace owner adds their own HetrixTools API key here.';

/** Ask for a fresh check at most this often when the page is opened. */
const AUTO_REQUEST_MINUTES = 10;

export interface DeliverabilityDeps {
  tools: SessionTools;
  config: ApiConfig;
  boss: PgBoss;
  blocklist: BlocklistSettings;
}

export function dnsMode(config: Pick<ApiConfig, 'DOMAIN_CHECKS' | 'APP_ENV'>): 'dns' | 'fixture' | 'off' {
  return config.DOMAIN_CHECKS ?? (config.APP_ENV === 'test' ? 'off' : 'dns');
}

function blocklistStateOf(
  row: SenderDomainRow,
  mode: BlocklistSettings['mode'],
  configured: boolean,
  now: Date,
): BlocklistState {
  if (mode === 'off' || (mode === 'live' && !configured)) return 'unconfigured';
  const state = (row.blocklistState ?? 'not_checked') as BlocklistState;
  if (
    state === 'not_listed' &&
    row.blocklistCheckedAt &&
    now.getTime() - row.blocklistCheckedAt.getTime() > BLOCKLIST_STALE_HOURS * 3_600_000
  )
    return 'stale';
  return state;
}

async function overview(
  tx: Transaction,
  access: WorkspaceAccess,
  deps: DeliverabilityDeps,
  boss: PgBoss,
): Promise<DeliverabilityOverview> {
  const ws = access.workspaceId;
  const now = new Date();
  const today = todayUtc(now);
  const dns = dnsMode(deps.config);
  let domains = await listSenderDomains(tx, ws);

  // Opening the page asks for results that are missing or older than a day, never more than every few minutes.
  if (dns !== 'off' && can(access.role, 'deliverability.check')) {
    const stale = domains.filter(
      (d) =>
        (!d.healthCheckedAt || now.getTime() - d.healthCheckedAt.getTime() > DOMAIN_HEALTH_TTL_HOURS * 3_600_000) &&
        (!d.healthRequestedAt || now.getTime() - d.healthRequestedAt.getTime() > AUTO_REQUEST_MINUTES * 60_000),
    );
    if (stale.length > 0) {
      await markHealthRequested(
        tx,
        ws,
        stale.map((d) => d.domain),
      );
      await enqueueSenderDomainChecks(tx, boss, ws);
      domains = await listSenderDomains(tx, ws);
    }
  }
  const integration = await getIntegration(tx, ws, 'hetrixtools');
  const configured = deps.blocklist.mode === 'simulated' || integration !== null;
  if (
    deps.blocklist.mode !== 'off' &&
    configured &&
    can(access.role, 'deliverability.check') &&
    domains.some((d) => !d.blocklistFetchedAt || now.getTime() - d.blocklistFetchedAt.getTime() > 24 * 3_600_000)
  ) {
    await enqueueBlocklistRefresh(tx, boss, ws);
  }

  const holds = (await listHolds(tx, ws, { scopes: ['mailbox', 'domain'], limit: 300 })).map((h) =>
    toHoldView(h, access.role, today),
  );
  const mailboxes = await listMailboxOverview(tx, ws);
  const failures = await failureCountsByMailbox(tx, ws, 30);
  const events = await listRecipientEvents(tx, ws, { kinds: ['delivery_failure'], limit: 50 });

  const domainViews: SenderDomainView[] = domains.map((d) => {
    const checks = d.health ?? [];
    return {
      domain: d.domain,
      providers: d.providers,
      mailboxes: d.mailboxes,
      customSelectors: d.dkimSelectors,
      selectorsChecked: dkimSelectorsFor(d.providers, d.dkimSelectors),
      health:
        d.health && d.healthCheckedAt
          ? {
              checkedAt: d.healthCheckedAt.toISOString(),
              method: d.healthMethod ?? 'none',
              worst: worstStatus(checks.map((c) => c.status)),
              checks,
            }
          : null,
      healthRequestedAt: d.healthRequestedAt?.toISOString() ?? null,
      checking:
        dns !== 'off' &&
        d.healthRequestedAt !== null &&
        (!d.healthCheckedAt || d.healthRequestedAt.getTime() > d.healthCheckedAt.getTime()),
      blocklist: {
        state: blocklistStateOf(d, deps.blocklist.mode, configured, now),
        listed: d.blocklistListed,
        checkedAt: d.blocklistCheckedAt?.toISOString() ?? null,
        fetchedAt: d.blocklistFetchedAt?.toISOString() ?? null,
        simulated: d.blocklistSimulated,
      },
      holds: holds.filter((h) => h.scope === 'domain' && h.target === d.domain),
    };
  });
  const byDomain = new Map(domainViews.map((d) => [d.domain, d]));

  return {
    dnsChecks: dns,
    blocklist: {
      mode: deps.blocklist.mode,
      configured,
      configuredAt: integration?.configuredAt.toISOString() ?? null,
      configuredBy: integration?.configuredByName ?? null,
      lastStatus: integration?.lastStatus ?? null,
      lastCheckedAt: integration?.lastCheckedAt?.toISOString() ?? null,
    },
    domains: domainViews,
    mailboxes: mailboxes
      .filter((m) => !(m.simulated && genuineRecordsOnly(deps.config.APP_ENV, deps.config.MAILBOX_PROVIDERS)))
      .map((m) => {
        const domain = byDomain.get(m.domain);
        const own = holds.filter(
          (h) =>
            h.releasedAt === null &&
            ((h.scope === 'mailbox' && h.target === m.email) || (h.scope === 'domain' && h.target === m.domain)),
        );
        const statuses = Object.fromEntries((domain?.health?.checks ?? []).map((c) => [c.check, c.status])) as Partial<
          Record<HealthCheck, CheckStatus>
        >;
        return {
          id: m.id,
          email: m.email,
          domain: m.domain,
          provider: m.provider,
          status: m.status,
          simulated: m.simulated,
          holds: own,
          readiness: mailboxReadiness({
            mailbox: {
              status: m.status,
              coverage: m.coverage as 'none' | 'partial' | 'complete',
              lastSuccessAt: m.lastSuccessAt,
              canSend: grantsSend(m.grantedScopes),
            },
            domain: domain?.health ? { checkedAt: new Date(domain.health.checkedAt), statuses } : null,
            blocklist: domain?.blocklist.state ?? (deps.blocklist.mode === 'off' ? 'unconfigured' : 'not_checked'),
            holds: own
              .filter((h) => holdApplies({ reason: h.reason, untilOn: h.untilOn }, today))
              .map((h) => ({ reason: h.reason, scope: h.scope === 'mailbox' ? 'mailbox' : 'domain' })),
            failures30: failures.get(m.email) ?? { permanent: 0, temporary: 0, senderRestriction: 0, unclear: 0 },
            now,
          }),
        };
      }),
    failures: events.map(toEventView),
  };
}

export function registerDeliverabilityRoutes(app: ApiApp, deps: DeliverabilityDeps): void {
  const { tools, boss } = deps;

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/deliverability`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(deliverabilityOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'deliverability.view', (tx, access) =>
        overview(tx, access, deps, boss),
      ),
  );

  // Check SPF, DKIM, DMARC and MX of every sending domain again now.
  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/deliverability/check`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: { params: workspaceParams, response: { 202: json(queuedResponse), 409: errorSchema, ...errors } },
    },
    async (request, reply) => {
      if (dnsMode(deps.config) === 'off')
        throw new AppError(
          'domain_checks_off',
          'DNS checks are turned off on this ColdOutbox server. The operator turns them on with DOMAIN_CHECKS=dns.',
          409,
        );
      const result = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'deliverability.check',
        async (tx, access) => {
          const domains = await listSenderDomains(tx, access.workspaceId);
          if (domains.length === 0)
            throw new AppError('no_domains', 'Connect a mailbox first. Its domain is then checked here.', 409);
          await markHealthRequested(
            tx,
            access.workspaceId,
            domains.map((d) => d.domain),
          );
          return { queued: await enqueueSenderDomainChecks(tx, boss, access.workspaceId) };
        },
      );
      return reply.status(202).send(result);
    },
  );

  // Read HetrixTools results again now.
  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/deliverability/blocklist/refresh`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 5, timeWindow: 60_000 } },
      schema: { params: workspaceParams, response: { 202: json(queuedResponse), 409: errorSchema, ...errors } },
    },
    async (request, reply) => {
      if (deps.blocklist.mode === 'off') throw new AppError('blocklist_off', BLOCKLIST_SETUP, 409);
      const result = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'deliverability.check',
        async (tx, access) => {
          if (deps.blocklist.mode === 'live' && !(await getIntegration(tx, access.workspaceId, 'hetrixtools')))
            throw new AppError(
              'blocklist_not_connected',
              'Connect this workspace’s HetrixTools account first. An owner adds its API key.',
              409,
            );
          return { queued: await enqueueBlocklistRefresh(tx, boss, access.workspaceId) };
        },
      );
      return reply.status(202).send(result);
    },
  );

  // DKIM selectors to check besides the providers' defaults (owners).
  app.put<{ Params: { workspaceId: string; domain: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/deliverability/domains/:domain/selectors`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: domainParams,
        body: jsonInput(dkimSelectorsRequest),
        response: { 200: json(queuedResponse), 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const selectors = [
        ...new Set(dkimSelectorsRequest.parse(request.body).selectors.map((s) => s.trim().toLowerCase())),
      ].filter(Boolean);
      if (!selectors.every(isDkimSelector))
        throw new AppError(
          'invalid_selector',
          'A DKIM selector uses letters, digits, dots, hyphens and underscores only, such as google or selector1.',
          422,
        );
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        const domain = request.params.domain.toLowerCase();
        const known = await listSenderDomains(tx, access.workspaceId);
        if (!known.some((d) => d.domain === domain))
          throw new AppError('domain_not_found', 'No connected mailbox in this workspace uses this domain.', 404);
        await setDkimSelectors(tx, access.workspaceId, domain, selectors);
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: actor?.session.displayName ?? 'Owner',
          action: 'domain.selectors_changed',
          reason: activityReason.selectorsChanged(selectors.length),
          subjectType: 'domain',
          subjectId: access.workspaceId,
          subjectLabel: domain,
          correlationId: request.id,
        });
        if (dnsMode(deps.config) === 'off') return { queued: false };
        await markHealthRequested(tx, access.workspaceId, [domain]);
        return { queued: await enqueueSenderDomainChecks(tx, boss, access.workspaceId) };
      });
    },
  );

  // The workspace's own HetrixTools API key (owners, live mode only). Stored sealed, never returned.
  app.put<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/deliverability/hetrixtools`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(integrationKeyRequest),
        response: { 204: { type: 'null' }, 409: errorSchema, 422: errorSchema, ...errors },
      },
    },
    async (request, reply) => {
      const keyring = deps.blocklist.keyring;
      if (deps.blocklist.mode !== 'live' || !keyring)
        throw new AppError(
          'blocklist_not_live',
          deps.blocklist.mode === 'simulated'
            ? 'This server uses simulated blocklist results, so no API key is needed.'
            : BLOCKLIST_SETUP,
          409,
        );
      const apiKey = integrationKeyRequest.parse(request.body).apiKey.trim();
      if (!/^[A-Za-z0-9_-]{16,200}$/.test(apiKey))
        throw new AppError(
          'invalid_key',
          'That does not look like a HetrixTools API key. Copy it again from HetrixTools.',
          422,
        );
      const actor = request.auth;
      await tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        await saveIntegration(tx, {
          workspaceId: access.workspaceId,
          provider: 'hetrixtools',
          keyId: keyring.currentId,
          sealed: keyring.seal(apiKey, sealingContext.integration(access.workspaceId, 'hetrixtools')),
          userId: access.userId,
        });
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: actor?.session.displayName ?? 'Owner',
          action: 'integration.connected',
          reason: activityReason.integrationConnected(),
          subjectType: 'integration',
          subjectId: access.workspaceId,
          subjectLabel: 'HetrixTools',
          correlationId: request.id,
        });
        await enqueueBlocklistRefresh(tx, boss, access.workspaceId);
      });
      return reply.status(204).send();
    },
  );

  app.delete<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/deliverability/hetrixtools`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 204: { type: 'null' }, ...errors } },
    },
    async (request, reply) => {
      const actor = request.auth;
      await tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        if (await deleteIntegration(tx, access.workspaceId, 'hetrixtools')) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Owner',
            action: 'integration.removed',
            reason: activityReason.integrationRemoved(),
            subjectType: 'integration',
            subjectId: access.workspaceId,
            subjectLabel: 'HetrixTools',
            correlationId: request.id,
          });
        }
      });
      return reply.status(204).send();
    },
  );
}
