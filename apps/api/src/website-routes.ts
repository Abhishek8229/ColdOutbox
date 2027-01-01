import { z } from 'zod';
import {
  API_PREFIX,
  analyticsConnectRequest,
  attributionCodeRequest,
  attributionRequest,
  errorBody,
  mailboxWebsiteLinkRequest,
  performanceView,
  websiteSettings,
  type PerformanceRowView,
  type PerformanceView,
  type WebsiteSettingsView,
} from '@coldoutbox/contracts';
import {
  PERFORMANCE_NOTE_TEXT,
  addDays,
  attributedLinks,
  can,
  daysBetween,
  displayWebsiteLink,
  normalizeSiteHost,
  parseWebsiteLink,
  performanceNotes,
  sealingContext,
  todayUtc,
} from '@coldoutbox/core';
import {
  analyticsDailySeries,
  analyticsEventTotals,
  analyticsTotals,
  deleteAnalyticsConnection,
  disableMailboxWebsiteLink,
  ensureAttributionCodes,
  getAnalyticsConnection,
  getAttributionSettings,
  holdAnalyticsRefresh,
  latestPlacementTests,
  attributionCodeOwners,
  listAttributionCodes,
  mailboxActivity,
  mailboxOutcomes,
  mailboxesWithReadCodes,
  markAnalyticsAttempt,
  recordActivity,
  saveAnalyticsConnection,
  saveAttributionSettings,
  setAnalyticsStatus,
  setAttributionCode,
  setMailboxWebsiteLink,
  storeAnalyticsSnapshot,
  withDbContext,
  type AnalyticsSnapshot,
  type Database,
  type Transaction,
} from '@coldoutbox/db';
import {
  AnalyticsError,
  createLiveStatsClient,
  createSimulatedStatsClient,
  isAnalyticsError,
  isAnalyticsEventName,
  isAnalyticsHostname,
  type AnalyticsFailure,
  type WebsiteStatsClient,
} from '@coldoutbox/providers';
import { AppError, type AnalyticsSettings } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * Website attribution and Simple Analytics (final revamp).
 *
 * Attribution settings and codes: owners (deliverability.manage) change them;
 * anyone who can see mailboxes or results reads them. Analytics: the
 * workspace's own Simple Analytics key, sealed and never returned; manual
 * refresh at most every few minutes; counts cached per workspace. A provider
 * failure only changes the analytics status: composing, approving and
 * sending never depend on it.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };

/** A manual refresh is accepted again after this long. */
export const REFRESH_SECONDS = 300;
/** The longest wait a provider's Retry-After can impose on manual refreshes. */
const MAX_HOLD_SECONDS = 24 * 60 * 60;
/** Every period Results offers, each with its own event totals. */
const PERIODS = [7, 14, 30, 90] as const;
/** Days of daily counts kept: two of the longest periods, so the previous period can be compared. */
const SYNC_DAYS = 2 * Math.max(...PERIODS);

const PROVIDER = 'simple_analytics';
const FAILURE_TEXT: Record<AnalyticsFailure, string> = {
  invalid_key:
    'Simple Analytics refused the API key. Copy the whole key (sa_api_key_…) or create a new one in your Simple Analytics account settings, then connect again.',
  forbidden:
    'The API key may not read this website. Use a key from the account or team that owns the website, check the website name, then connect again.',
  plan_required:
    'This Simple Analytics account does not include Stats API access. Access depends on the account’s plan (https://www.simpleanalytics.com/pricing); an active trial also works. Then connect again.',
  badge_required:
    'Simple Analytics locked this website because its badge is missing. Add the Simple Analytics badge to the website or change the account’s plan, then connect again.',
  not_found:
    'Simple Analytics does not know this website. Enter the name exactly as your Simple Analytics dashboard shows it, then connect again.',
  rate_limited: 'Simple Analytics asked ColdOutbox to wait. Try again in a few minutes.',
  unavailable: 'Simple Analytics did not answer. Try again later.',
  invalid_response:
    'Simple Analytics sent an answer ColdOutbox could not read. Try again later; if it keeps happening, tell the server’s operator.',
};

const minutes = (seconds: number) => {
  const m = Math.max(1, Math.ceil(seconds / 60));
  return `${String(m)} minute${m === 1 ? '' : 's'}`;
};

function failureText(kind: AnalyticsFailure, retryAfterSeconds: number | null): string {
  return kind === 'rate_limited' && retryAfterSeconds
    ? `Simple Analytics asked ColdOutbox to wait. Try again in about ${minutes(retryAfterSeconds)}.`
    : FAILURE_TEXT[kind];
}

const ANALYTICS_SETUP =
  'Website analytics are not set up on this server. The operator sets WEBSITE_ANALYTICS=live with MAILBOX_TOKEN_KEYS and MAILBOX_TOKEN_KEY_ID; then each workspace owner adds their own Simple Analytics API key here.';

export interface WebsiteDeps {
  tools: SessionTools;
  db: Database;
  analytics: AnalyticsSettings;
  /** Tests inject a client; otherwise live or simulated by mode. */
  client?: WebsiteStatsClient;
}

function statsClient(deps: WebsiteDeps): WebsiteStatsClient | null {
  if (deps.client) return deps.client;
  if (deps.analytics.mode === 'simulated') return createSimulatedStatsClient();
  if (deps.analytics.mode === 'live') return createLiveStatsClient();
  return null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

const mailboxParams = {
  type: 'object',
  properties: {
    workspaceId: { type: 'string', format: 'uuid' },
    mailboxId: { type: 'string', format: 'uuid' },
  },
  required: ['workspaceId', 'mailboxId'],
  additionalProperties: false,
} as const;

async function settingsView(tx: Transaction, access: WorkspaceAccess, deps: WebsiteDeps): Promise<WebsiteSettingsView> {
  const manage = can(access.role, 'deliverability.manage');
  const attribution = await getAttributionSettings(tx, access.workspaceId);
  // New mailboxes get their code the first time an owner opens these settings or turns attribution on.
  if (manage && attribution?.enabled) await ensureAttributionCodes(tx, access.workspaceId);
  const codes = await listAttributionCodes(tx, access.workspaceId);
  const conn = await getAnalyticsConnection(tx, access.workspaceId);
  const next =
    conn?.lastAttemptAt && Date.now() - conn.lastAttemptAt.getTime() < REFRESH_SECONDS * 1000
      ? new Date(conn.lastAttemptAt.getTime() + REFRESH_SECONDS * 1000)
      : null;
  return {
    attribution: attribution
      ? {
          enabled: attribution.enabled,
          siteHost: attribution.siteHost,
          plainText: attribution.plainText,
          updatedAt: attribution.updatedAt.toISOString(),
        }
      : null,
    codes: codes.map((c) => ({
      ...c,
      outdated: c.url !== null && attribution !== null && !parseWebsiteLink(c.url, attribution.siteHost).ok,
      example: attribution ? (attributedLinks(attribution.siteHost, attribution.siteHost, c.code)[0] ?? null) : null,
    })),
    analytics: {
      mode: deps.analytics.mode,
      connected: conn !== null,
      hostname: conn?.hostname ?? null,
      events: conn?.events ?? [],
      lastStatus: conn?.lastStatus ?? null,
      lastSyncedAt: iso(conn?.lastSyncedAt ?? null),
      syncedFrom: conn?.syncedFrom ?? null,
      syncedTo: conn?.syncedTo ?? null,
      connectedAt: iso(conn?.connectedAt ?? null),
      connectedBy: conn?.connectedByName ?? null,
      nextRefreshAt: iso(next),
    },
    can: { manage, refresh: can(access.role, 'deliverability.check') },
  };
}

/** Read everything ColdOutbox shows from Simple Analytics, outside any database transaction. */
async function readSnapshot(
  client: WebsiteStatsClient,
  input: { hostname: string; apiKey: string | null; codes: string[]; events: string[] },
): Promise<AnalyticsSnapshot> {
  const to = todayUtc();
  const from = addDays(to, -(SYNC_DAYS - 1));
  const jobs: (() => Promise<void>)[] = [];
  const daily: AnalyticsSnapshot['daily'] = [];
  const events: AnalyticsSnapshot['events'] = [];
  for (const ref of ['', ...input.codes]) {
    jobs.push(async () => {
      const rows = await client.histogram({
        hostname: input.hostname,
        apiKey: input.apiKey,
        start: from,
        end: to,
        ...(ref ? { ref } : {}),
      });
      for (const r of rows) if (r.day >= from && r.day <= to) daily.push({ ref, ...r });
    });
    if (input.events.length > 0)
      for (const periodDays of PERIODS)
        jobs.push(async () => {
          const totals = await client.events({
            hostname: input.hostname,
            apiKey: input.apiKey,
            start: addDays(to, -(periodDays - 1)),
            end: to,
            events: input.events,
            ...(ref ? { ref } : {}),
          });
          for (const t of totals)
            if (input.events.includes(t.name)) events.push({ periodDays, ref, event: t.name, total: t.total });
        });
  }
  // Three requests at a time; after the first failure no further request starts and nothing is stored.
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < jobs.length) {
      const job = jobs[next++];
      try {
        await job?.();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  // Coverage starts at the first day the provider returned for the whole website: a plan or a new website can
  // hold less history than was asked for, and those earlier days are unknown rather than zero.
  const first = daily.reduce<string | null>(
    (min, d) => (d.ref === '' && (min === null || d.day < min) ? d.day : min),
    null,
  );
  return { from: first, to, daily, events };
}

export function registerWebsiteRoutes(app: ApiApp, deps: WebsiteDeps): void {
  const { tools } = deps;
  const base = `${API_PREFIX}/workspaces/:workspaceId/website`;

  const openKey = (workspaceId: string, sealed: Buffer | null): string | null => {
    if (!sealed) return null;
    const keyring = deps.analytics.keyring;
    if (!keyring) throw new AppError('analytics_keys_missing', 'This server cannot open the saved key.', 409);
    return keyring.openText(sealed, sealingContext.integration(workspaceId, PROVIDER));
  };

  /** Refresh one workspace's cache. Returns the status code recorded. */
  const sync = async (request: Parameters<SessionTools['inWorkspace']>[0], workspaceId: string, manual: boolean) => {
    const client = statsClient(deps);
    if (!client) throw new AppError('analytics_off', ANALYTICS_SETUP, 409);
    // A person asking for fresh numbers calls a paid provider, so it needs the permission to run checks.
    const permission = manual ? 'deliverability.check' : 'results.view';
    const prepared = await tools.inWorkspace(request, workspaceId, permission, async (tx, access) => {
      const conn = await getAnalyticsConnection(tx, access.workspaceId, { lock: true });
      if (!conn) throw new AppError('analytics_not_connected', 'Connect Simple Analytics first.', 409);
      const wait = conn.lastAttemptAt ? conn.lastAttemptAt.getTime() + REFRESH_SECONDS * 1000 - Date.now() : 0;
      if (manual && wait > 0)
        throw new AppError(
          'refresh_too_soon',
          `A refresh was tried recently. Try again in about ${minutes(wait / 1000)}.`,
          429,
        );
      await markAnalyticsAttempt(tx, access.workspaceId);
      // Current and earlier codes: earlier ones still receive visits from messages already sent.
      const codes = [
        ...new Set([
          ...(await listAttributionCodes(tx, access.workspaceId)).map((c) => c.code),
          ...(await attributionCodeOwners(tx, access.workspaceId)).keys(),
        ]),
      ];
      return {
        workspaceId: access.workspaceId,
        hostname: conn.hostname,
        apiKey: openKey(access.workspaceId, conn.sealed),
        codes,
        events: conn.events,
      };
    });
    let snapshot: AnalyticsSnapshot;
    try {
      snapshot = await readSnapshot(client, prepared);
    } catch (error) {
      const kind = isAnalyticsError(error) ? error.kind : 'unavailable';
      const retryAfter = isAnalyticsError(error) && kind === 'rate_limited' ? error.retryAfterSeconds : null;
      request.log.warn({ kind }, 'website analytics refresh failed');
      // Only the status changes: the last numbers stay.
      await withDbContext(deps.db, { workspaceId: prepared.workspaceId }, async (tx) => {
        await setAnalyticsStatus(tx, prepared.workspaceId, kind);
        if (retryAfter)
          await holdAnalyticsRefresh(
            tx,
            prepared.workspaceId,
            Math.min(Math.ceil(retryAfter), MAX_HOLD_SECONDS),
            REFRESH_SECONDS,
          );
      });
      return kind;
    }
    await withDbContext(deps.db, { workspaceId: prepared.workspaceId }, (tx) =>
      storeAnalyticsSnapshot(tx, prepared.workspaceId, snapshot),
    );
    return 'ok';
  };

  app.get<{ Params: { workspaceId: string } }>(
    base,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(websiteSettings), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'results.view', (tx, access) =>
        settingsView(tx, access, deps),
      ),
  );

  app.put<{ Params: { workspaceId: string } }>(
    `${base}/attribution`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(attributionRequest),
        response: { 200: json(websiteSettings), ...errors },
      },
    },
    async (request) => {
      const input = attributionRequest.parse(request.body);
      const host = normalizeSiteHost(input.site);
      if (!host) throw new AppError('invalid_site', 'Enter your website as a domain, for example example.com.', 422);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        const before = await getAttributionSettings(tx, access.workspaceId);
        await saveAttributionSettings(tx, {
          workspaceId: access.workspaceId,
          enabled: input.enabled,
          siteHost: host,
          plainText: input.plainText,
          userId: access.userId,
        });
        if (input.enabled) await ensureAttributionCodes(tx, access.workspaceId);
        const changed =
          !before ||
          before.enabled !== input.enabled ||
          before.siteHost !== host ||
          before.plainText !== input.plainText;
        if (changed)
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Owner',
            action: 'website.attribution_changed',
            reason: input.enabled
              ? `Website attribution is on for ${host} in Compose emails. Campaigns use each mailbox's own link instead, only where turned on.`
              : 'Website attribution is off for Compose emails. Links are sent exactly as written.',
            subjectType: 'workspace',
            subjectId: access.workspaceId,
            subjectLabel: host,
            correlationId: request.id,
          });
        return settingsView(tx, access, deps);
      });
    },
  );

  app.put<{ Params: { workspaceId: string; mailboxId: string } }>(
    `${base}/codes/:mailboxId`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string', format: 'uuid' },
            mailboxId: { type: 'string', format: 'uuid' },
          },
          required: ['workspaceId', 'mailboxId'],
          additionalProperties: false,
        },
        body: jsonInput(attributionCodeRequest),
        response: { 200: json(websiteSettings), ...errors },
      },
    },
    async (request) => {
      const code = attributionCodeRequest.parse(request.body).code.trim().toLowerCase();
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        const result = await setAttributionCode(tx, {
          workspaceId: access.workspaceId,
          mailboxId: request.params.mailboxId,
          code,
        });
        if (result === 'invalid')
          throw new AppError(
            'invalid_code',
            'Use 1 to 32 lower-case letters, digits or hyphens, starting with a letter or digit.',
            422,
          );
        if (result === 'taken')
          throw new AppError('code_taken', 'Another mailbox uses this code, or used it before.', 409);
        if (result === 'too_long')
          throw new AppError('link_too_long', 'This code would make the mailbox link longer than 300 characters.', 422);
        if (result === 'not_found') throw new AppError('code_not_found', 'This mailbox has no code yet.', 404);
        return settingsView(tx, access, deps);
      });
    },
  );

  app.put<{ Params: { workspaceId: string; mailboxId: string } }>(
    `${base}/mailboxes/:mailboxId/link`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: mailboxParams,
        body: jsonInput(mailboxWebsiteLinkRequest),
        response: { 200: json(websiteSettings), ...errors },
      },
    },
    async (request) => {
      const input = mailboxWebsiteLinkRequest.parse(request.body);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        const site = await getAttributionSettings(tx, access.workspaceId);
        const parsed = parseWebsiteLink(input.url, site?.siteHost ?? null);
        if (!parsed.ok) throw new AppError(`website_link_${parsed.error}`, parsed.message, 422);
        const result = await setMailboxWebsiteLink(tx, {
          workspaceId: access.workspaceId,
          mailboxId: request.params.mailboxId,
          url: parsed.url,
          code: parsed.code,
        });
        if (result.kind === 'not_found')
          throw new AppError('mailbox_not_found', 'This mailbox does not exist in this workspace.', 404);
        if (result.kind === 'taken')
          throw new AppError(
            'code_taken',
            `The reference code "${parsed.code}" is already used by ${result.email ?? 'another mailbox'}. Each mailbox needs its own code.`,
            409,
          );
        if (result.kind === 'saved')
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Owner',
            action: 'website.mailbox_link_changed',
            reason: `Website attribution link set to ${displayWebsiteLink(parsed.url)}. Campaigns use it only where an owner turns attribution on; drafts with this mailbox's link return for approval.`,
            subjectType: 'mailbox',
            subjectId: request.params.mailboxId,
            subjectLabel: displayWebsiteLink(parsed.url),
            correlationId: request.id,
          });
        return settingsView(tx, access, deps);
      });
    },
  );

  app.delete<{ Params: { workspaceId: string; mailboxId: string } }>(
    `${base}/mailboxes/:mailboxId/link`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: { params: mailboxParams, response: { 200: json(websiteSettings), ...errors } },
    },
    async (request) => {
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        const off = await disableMailboxWebsiteLink(tx, {
          workspaceId: access.workspaceId,
          mailboxId: request.params.mailboxId,
        });
        if (off)
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Owner',
            action: 'website.mailbox_link_changed',
            reason:
              'Website attribution turned off for this mailbox. Its drafts that use {{portfolio_link}} are held until it is set up again.',
            subjectType: 'mailbox',
            subjectId: request.params.mailboxId,
            subjectLabel: 'Website attribution off',
            correlationId: request.id,
          });
        return settingsView(tx, access, deps);
      });
    },
  );

  app.put<{ Params: { workspaceId: string } }>(
    `${base}/analytics`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(analyticsConnectRequest),
        response: { 200: json(websiteSettings), ...errors },
      },
    },
    async (request) => {
      const client = statsClient(deps);
      if (!client) throw new AppError('analytics_off', ANALYTICS_SETUP, 409);
      const input = analyticsConnectRequest.parse(request.body);
      const hostname = input.hostname
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '');
      if (!isAnalyticsHostname(hostname))
        throw new AppError(
          'invalid_site',
          'Enter the website as Simple Analytics shows it, for example example.com.',
          422,
        );
      const events = [...new Set(input.events.map((e) => e.trim()).filter(Boolean))];
      if (!events.every(isAnalyticsEventName))
        throw new AppError(
          'invalid_event',
          'Event names use letters, digits, dots, colons, hyphens or underscores.',
          422,
        );
      const apiKey = input.apiKey?.trim() ?? null;
      if (apiKey !== null && !/^[A-Za-z0-9_-]{16,200}$/.test(apiKey))
        throw new AppError('invalid_key', 'That does not look like a Simple Analytics API key (sa_api_key_…).', 422);
      if (client.mode === 'live' && !deps.analytics.keyring)
        throw new AppError('analytics_keys_missing', 'This server has no encryption keys for saved API keys.', 409);
      const workspaceId = request.params.workspaceId;
      // Existing connection: keep its key when none is given.
      const existing = await tools.inWorkspace(request, workspaceId, 'deliverability.manage', async (tx, access) => {
        const conn = await getAnalyticsConnection(tx, access.workspaceId);
        return conn ? { hostname: conn.hostname, key: openKey(access.workspaceId, conn.sealed) } : null;
      });
      const keyToUse = apiKey ?? (existing?.hostname === hostname ? existing.key : null);
      if (client.mode === 'live' && !keyToUse)
        throw new AppError('key_required', 'Enter the API key from your Simple Analytics account settings.', 422);
      // Validate before saving: one small request for yesterday and today.
      try {
        await client.histogram({ hostname, apiKey: keyToUse, start: addDays(todayUtc(), -1), end: todayUtc() });
      } catch (error) {
        const known = error instanceof AnalyticsError ? error : new AnalyticsError('unavailable');
        throw new AppError(`analytics_${known.kind}`, failureText(known.kind, known.retryAfterSeconds), 422);
      }
      const actor = request.auth;
      await tools.inWorkspace(request, workspaceId, 'deliverability.manage', async (tx, access) => {
        const keyring = deps.analytics.keyring;
        const sealed =
          keyToUse && keyring ? keyring.seal(keyToUse, sealingContext.integration(access.workspaceId, PROVIDER)) : null;
        await saveAnalyticsConnection(tx, {
          workspaceId: access.workspaceId,
          hostname,
          keyId: sealed && keyring ? keyring.currentId : null,
          sealed,
          events,
          simulated: client.mode === 'simulated',
          userId: access.userId,
          reset: existing === null || existing.hostname !== hostname || apiKey !== null,
        });
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: actor?.session.displayName ?? 'Owner',
          action: 'integration.connected',
          reason: `An owner connected this workspace's own Simple Analytics website (${hostname}) to read aggregate visit counts. The key is stored encrypted.`,
          subjectType: 'integration',
          subjectId: access.workspaceId,
          subjectLabel: 'Simple Analytics',
          correlationId: request.id,
        });
      });
      await sync(request, workspaceId, false).catch((error: unknown) => {
        request.log.warn({ err: error }, 'first website analytics refresh failed');
      });
      return tools.inWorkspace(request, workspaceId, 'results.view', (tx, access) => settingsView(tx, access, deps));
    },
  );

  app.delete<{ Params: { workspaceId: string } }>(
    `${base}/analytics`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(websiteSettings), ...errors } },
    },
    async (request) => {
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        if (await deleteAnalyticsConnection(tx, access.workspaceId))
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Owner',
            action: 'integration.removed',
            reason: 'An owner disconnected Simple Analytics. Its key and cached visit counts were deleted.',
            subjectType: 'integration',
            subjectId: access.workspaceId,
            subjectLabel: 'Simple Analytics',
            correlationId: request.id,
          });
        return settingsView(tx, access, deps);
      });
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${base}/analytics/refresh`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: { params: workspaceParams, response: { 200: json(websiteSettings), 429: errorSchema, ...errors } },
    },
    async (request) => {
      await sync(request, request.params.workspaceId, true);
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.check', (tx, access) =>
        settingsView(tx, access, deps),
      );
    },
  );

  // Mailbox and domain performance for Results: sending, replies, bounces, opt-outs, placement tests and
  // (when connected) website visits per mailbox code, for one period and the one before it.
  app.get<{ Params: { workspaceId: string }; Querystring: { days?: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/results/performance`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        querystring: {
          type: 'object',
          properties: { days: { type: 'string', enum: ['7', '14', '30', '90'] } },
          additionalProperties: false,
        },
        response: { 200: json(performanceView), ...errors },
      },
    },
    async (request) => {
      const days = Number(request.query.days ?? '30') as 7 | 14 | 30 | 90;
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.view', (tx, access) =>
        performance(tx, access.workspaceId, days, deps.analytics.mode),
      );
    },
  );
}

const startOf = (date: string) => `${date}T00:00:00.000Z`;
const endOf = (date: string) => `${addDays(date, 1)}T00:00:00.000Z`;

async function performance(
  tx: Transaction,
  workspaceId: string,
  days: 7 | 14 | 30 | 90,
  mode: AnalyticsSettings['mode'],
): Promise<PerformanceView> {
  const to = todayUtc();
  const from = addDays(to, -(days - 1));
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(days - 1));
  const range = { workspaceId, mailboxId: null };
  const current = await mailboxActivity(tx, { ...range, from: startOf(from), to: endOf(to) });
  const previous = await mailboxActivity(tx, { ...range, from: startOf(prevFrom), to: endOf(prevTo) });
  const outcomes = await mailboxOutcomes(tx, { workspaceId, from: startOf(from), to: endOf(to) });
  const prevOutcomes = await mailboxOutcomes(tx, { workspaceId, from: startOf(prevFrom), to: endOf(prevTo) });
  const placements = new Map((await latestPlacementTests(tx, workspaceId)).map((p) => [p.mailboxId, p]));
  const codes = new Map((await listAttributionCodes(tx, workspaceId)).map((c) => [c.mailboxId, c]));
  const owners = await attributionCodeOwners(tx, workspaceId);
  const codesOf = (mailboxId: string) => new Set([...owners].filter(([, m]) => m === mailboxId).map(([code]) => code));
  const attribution = await getAttributionSettings(tx, workspaceId);
  const conn = await getAnalyticsConnection(tx, workspaceId);

  const read =
    mode !== 'off' && conn?.lastSyncedAt && conn.syncedFrom && conn.syncedTo
      ? { from: conn.syncedFrom, to: conn.syncedTo }
      : null;
  /** The days of [start, end] the last reading covers, or null for none. */
  const covered = (start: string, end: string) => {
    if (!read) return null;
    const first = read.from > start ? read.from : start;
    const last = read.to < end ? read.to : end;
    return first <= last ? { from: first, to: last, days: daysBetween(first, last) + 1 } : null;
  };
  // A period read only in part (an old reading, or one from an earlier day) shows the days it has, marked so.
  const span = covered(from, to);
  const full = span?.days === days;
  const state: PerformanceView['analytics']['state'] =
    mode === 'off'
      ? 'not_available'
      : !conn
        ? 'not_connected'
        : conn.lastStatus && conn.lastStatus !== 'ok'
          ? 'error'
          : !conn.lastSyncedAt
            ? 'not_synced'
            : full
              ? 'ok'
              : 'partial';
  const counts = (t: { pageviews: number; visitors: number }) => ({ pageviews: t.pageviews, visitors: t.visitors });
  const totals = async (f: string, t: string) =>
    new Map((await analyticsTotals(tx, workspaceId, f, t)).map((r) => [r.ref, counts(r)]));
  const visits = span ? await totals(span.from, span.to) : null;
  // Periods are only compared when both are complete.
  const prevVisits = full && covered(prevFrom, prevTo)?.days === days ? await totals(prevFrom, prevTo) : null;
  // Event totals cover `days` days ending at the reading's last day. Stored totals show they were asked for,
  // even when the website's history is shorter. Without any, only a reading that reaches back that far counts
  // as read (an older 60-day one has none for 90 days).
  const eventRows = span ? await analyticsEventTotals(tx, workspaceId, days) : [];
  const eventsRead =
    span !== null && read !== null && (eventRows.length > 0 || read.from <= addDays(read.to, -(days - 1)));
  const series = span ? await analyticsDailySeries(tx, workspaceId, span.from, span.to) : [];
  const readCodes = span ? await mailboxesWithReadCodes(tx, workspaceId) : new Set<string>();

  const prevBy = new Map(previous.map((p) => [p.mailboxId, p]));
  const outBy = new Map(outcomes.map((o) => [o.mailboxId, o]));
  const prevOutBy = new Map(prevOutcomes.map((o) => [o.mailboxId, o]));
  const zero = { pageviews: 0, visitors: 0 };
  const visitsFor = (map: Map<string, { pageviews: number; visitors: number }> | null, used: Set<string>) =>
    map && used.size > 0
      ? [...used].reduce((sum, code) => {
          const t = map.get(code) ?? zero;
          return { pageviews: sum.pageviews + t.pageviews, visitors: sum.visitors + t.visitors };
        }, zero)
      : null;

  const mailboxes = current.map((m) => {
    const code = codes.get(m.mailboxId)?.code ?? null;
    const domain = codes.get(m.mailboxId)?.domain ?? m.email.split('@')[1] ?? '';
    const p = prevBy.get(m.mailboxId);
    const placement = placements.get(m.mailboxId) ?? null;
    // A code made after the last reading was never asked for: its visits are unknown, not zero.
    const used = readCodes.has(m.mailboxId) ? codesOf(m.mailboxId) : new Set<string>();
    const v = visitsFor(visits, used);
    return {
      key: m.mailboxId,
      label: m.email,
      domain,
      mailboxes: 1,
      connected: m.connected,
      code,
      sent: m.campaignMessages,
      confirmedSent: m.confirmedSent,
      refused: m.refused,
      accepted: m.accepted,
      uncertain: m.uncertain,
      manualReplies: m.manualReplies,
      placementTests: m.placementTests,
      automaticReplies: m.automaticReplies,
      deliveryReports: m.deliveryReports,
      humanReplies: m.humanReplies,
      bounces: outBy.get(m.mailboxId)?.bounces ?? 0,
      optOuts: outBy.get(m.mailboxId)?.optOuts ?? 0,
      visits: v,
      visitsMissing: visits && !v ? 1 : 0,
      previousVisits: visitsFor(prevVisits, used),
      events:
        used.size > 0 && eventsRead
          ? eventRows
              .filter((e) => used.has(e.ref))
              .reduce<{ event: string; total: number }[]>((acc, e) => {
                const hit = acc.find((x) => x.event === e.event);
                if (hit) hit.total += e.total;
                else acc.push({ event: e.event, total: e.total });
                return acc;
              }, [])
          : null,
      previous: {
        sent: p?.campaignMessages ?? 0,
        humanReplies: p?.humanReplies ?? 0,
        bounces: prevOutBy.get(m.mailboxId)?.bounces ?? 0,
      },
      placement: placement
        ? { folder: placement.folder, observedOn: placement.observedOn, createdAt: placement.createdAt }
        : null,
      notes: [] as PerformanceRowView['notes'],
    } satisfies PerformanceRowView;
  });

  const domainMap = new Map<string, PerformanceRowView>();
  for (const m of mailboxes) {
    const d = domainMap.get(m.domain);
    const add = (
      a: { pageviews: number; visitors: number } | null,
      b: { pageviews: number; visitors: number } | null,
    ) => (a && b ? { pageviews: a.pageviews + b.pageviews, visitors: a.visitors + b.visitors } : (a ?? b));
    if (!d) {
      domainMap.set(m.domain, {
        ...m,
        key: m.domain,
        label: m.domain,
        domain: null,
        code: null,
        placement: null,
        notes: [],
      });
      continue;
    }
    domainMap.set(m.domain, {
      ...d,
      mailboxes: d.mailboxes + 1,
      connected: d.connected || m.connected,
      sent: d.sent + m.sent,
      confirmedSent: d.confirmedSent + m.confirmedSent,
      refused: d.refused + m.refused,
      accepted: d.accepted + m.accepted,
      uncertain: d.uncertain + m.uncertain,
      manualReplies: d.manualReplies + m.manualReplies,
      placementTests: d.placementTests + m.placementTests,
      automaticReplies: d.automaticReplies + m.automaticReplies,
      deliveryReports: d.deliveryReports + m.deliveryReports,
      humanReplies: d.humanReplies + m.humanReplies,
      bounces: d.bounces + m.bounces,
      optOuts: d.optOuts + m.optOuts,
      visits: d.visits === null && m.visits === null ? null : add(d.visits, m.visits),
      visitsMissing: d.visitsMissing + m.visitsMissing,
      previousVisits:
        d.previousVisits === null && m.previousVisits === null ? null : add(d.previousVisits, m.previousVisits),
      events:
        d.events === null && m.events === null
          ? null
          : [...(d.events ?? []), ...(m.events ?? [])].reduce<{ event: string; total: number }[]>((acc, e) => {
              const hit = acc.find((x) => x.event === e.event);
              if (hit) hit.total += e.total;
              else acc.push({ ...e });
              return acc;
            }, []),
      previous: {
        sent: d.previous.sent + m.previous.sent,
        humanReplies: d.previous.humanReplies + m.previous.humanReplies,
        bounces: d.previous.bounces + m.previous.bounces,
      },
    });
  }
  const withNotes = (rows: PerformanceRowView[]) => {
    const total = rows.reduce(
      (s, r) => ({ sent: s.sent + r.sent, replies: s.replies + r.humanReplies, bounces: s.bounces + r.bounces }),
      { sent: 0, replies: 0, bounces: 0 },
    );
    // Notes about visits need the whole period and every mailbox of the row.
    const whole = (r: PerformanceRowView, v: PerformanceRowView['visits']) =>
      full && r.visitsMissing === 0 ? (v?.pageviews ?? null) : null;
    return rows.map((r) => ({
      ...r,
      notes: performanceNotes({
        sent: r.sent,
        replies: r.humanReplies,
        bounces: r.bounces,
        visits: whole(r, r.visits),
        previous: {
          sent: r.previous.sent,
          replies: r.previous.humanReplies,
          bounces: r.previous.bounces,
          visits: whole(r, r.previousVisits),
        },
        peers: {
          sent: total.sent - r.sent,
          replies: total.replies - r.humanReplies,
          bounces: total.bounces - r.bounces,
        },
      }).map((code) => ({ code, ...PERFORMANCE_NOTE_TEXT[code] })),
    }));
  };

  // Only codes whose visits were asked for: a code made after the reading is unknown, not zero.
  const codeSet = new Set([...owners].filter(([, mailboxId]) => readCodes.has(mailboxId)).map(([code]) => code));
  const trendDays: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) trendDays.push(d);
  const site = visits?.get('') ?? null;
  return {
    days,
    from,
    to,
    analytics: {
      state,
      lastStatus: conn?.lastStatus ?? null,
      lastSyncedAt: iso(conn?.lastSyncedAt ?? null),
      // Compose attribution (workspace website) or any mailbox's own website link turned on.
      attributionOn: (attribution?.enabled ?? false) || [...codes.values()].some((c) => c.enabled),
      siteHost: attribution?.siteHost ?? conn?.hostname ?? null,
      coveredDays: span?.days ?? 0,
      coveredFrom: span?.from ?? null,
      coveredTo: span?.to ?? null,
      eventsRead,
      siteVisits: visits ? (site ?? zero) : null,
      events: conn?.events ?? [],
      trend: span
        ? trendDays.map((day) => {
            if (day < span.from || day > span.to) return { day, attributed: null, site: null };
            const rows = series.filter((s) => s.day === day);
            return {
              day,
              attributed:
                codeSet.size > 0 ? rows.filter((s) => codeSet.has(s.ref)).reduce((n, s) => n + s.pageviews, 0) : null,
              site: rows.find((s) => s.ref === '')?.pageviews ?? 0,
            };
          })
        : [],
    },
    mailboxes: withNotes(mailboxes),
    domains: withNotes([...domainMap.values()]),
  };
}
