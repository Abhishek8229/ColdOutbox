import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyRequest,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault,
} from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  diagnosticRun as diagnosticRunSchema,
  diagnosticRunList,
  diagnosticRunRequest,
  errorBody,
  liveResponse,
  readyResponse,
  systemStatus,
  type DiagnosticRun,
  type ReadyResponse,
  type SystemStatus,
} from '@coldoutbox/contracts';
import {
  DIAGNOSTIC_QUEUE,
  checkDatabase,
  classifyWorker,
  createDiagnosticRun,
  getDiagnosticRun,
  getMigrationStatus,
  latestHeartbeat,
  listRecentDiagnosticRuns,
  queueCounts,
  type Database,
  type DiagnosticRunView,
  type MigrationStatus,
  type PgBoss,
  type WorkspaceCreatedHook,
  recordActivity,
  useGenuineRecordsOnly,
} from '@coldoutbox/db';
import { activityReason } from '@coldoutbox/core';
import {
  createGoogleIdTokenVerifier,
  createMailProviders,
  razorpayPayments,
  type GoogleIdTokenVerifier,
  type PaymentProvider,
} from '@coldoutbox/providers';
import {
  AppError,
  aiSettings,
  blocklistSettings,
  analyticsSettings,
  isAppError,
  mailboxSettings,
  genuineRecordsOnly,
  paymentSettings,
  type Logger,
  type PaymentSettings,
} from '@coldoutbox/runtime';
import type pg from 'pg';
import { registerAiRoutes } from './ai-routes.ts';
import { registerAuthRoutes } from './auth-routes.ts';
import { registerBillingRoutes } from './billing-routes.ts';
import { registerResultsRoutes } from './results-routes.ts';
import { registerCampaignRoutes } from './campaign-routes.ts';
import { registerWritingRoutes } from './writing-routes.ts';
import { registerSendingActivityRoutes } from './sending-activity-routes.ts';
import { registerOutreachResumeRoutes } from './outreach-resume-routes.ts';
import { registerRestoreReleaseRoutes } from './restore-release-routes.ts';
import { registerSendingRoutes } from './sending-routes.ts';
import { registerComposeRoutes } from './compose-routes.ts';
import { registerDeliverabilityRoutes } from './deliverability-routes.ts';
import { postmasterFromConfig, registerPostmasterRoutes, type PostmasterRuntime } from './postmaster-routes.ts';
import { registerProtectionRoutes } from './protection-routes.ts';
import {
  diagnosticsEnabled,
  isLoopbackHost,
  signInState,
  testIdentityKeys,
  trustedProxies,
  type ApiConfig,
} from './config.ts';
import { checkOrigin, isUnsafeMethod } from './security.ts';
import { sessionTools } from './session.ts';
import { registerImportRoutes } from './import-routes.ts';
import { registerInboxRoutes } from './inbox-routes.ts';
import { registerMailboxRoutes, type MailboxRuntime } from './mailbox-routes.ts';
import { registerLeadRoutes } from './lead-routes.ts';
import { registerTeamRoutes } from './team-routes.ts';
import { registerTrackerRoutes } from './tracker-routes.ts';
import { registerWorkspaceRoutes } from './workspace-routes.ts';
import { registerWebsiteRoutes } from './website-routes.ts';

export interface AppDependencies {
  config: ApiConfig;
  logger: Logger;
  pool: pg.Pool;
  db: Database;
  boss: PgBoss;
  /** Directory with the built web app, or null to serve the API only. */
  webDist: string | null;
  /** Google ID token verifier. Omit to build it from configuration; null turns sign-in off. */
  identity?: GoogleIdTokenVerifier | null;
  /** Mailbox providers. Omit to build them from configuration. */
  mail?: MailboxRuntime;
  /** S08 payment provider. Omit to build it from configuration; null turns purchases off. */
  payments?: PaymentRuntime | null;
  /** S10 Google Postmaster Tools. Omit to build it from configuration. */
  postmaster?: PostmasterRuntime;
}

export interface PaymentRuntime {
  settings: PaymentSettings;
  provider: PaymentProvider;
}

/** The payment adapter the configuration asks for (the simulator speaks the same API), or null when off. */
export function paymentsFromConfig(config: ApiConfig): PaymentRuntime | null {
  const settings = paymentSettings(config);
  if (!settings) return null;
  return {
    settings,
    provider: razorpayPayments({
      name: settings.mode === 'razorpay' ? 'razorpay' : 'simulated',
      apiBase: settings.apiBase,
      keyId: settings.keyId,
      keySecret: settings.keySecret,
      webhookSecret: settings.webhookSecret,
      accountId: settings.accountId,
      environment: settings.environment,
    }),
  };
}

/** Mailbox settings and providers from configuration (off unless configured). */
export function mailFromConfig(config: ApiConfig): MailboxRuntime {
  const settings = mailboxSettings(config);
  return { settings, providers: createMailProviders(settings) };
}

/**
 * The verifier the configuration asks for, or null when sign-in is not
 * configured. Test keys replace Google's only when APP_ENV is test (the
 * configuration refuses them anywhere else).
 */
export function identityFromConfig(config: ApiConfig, logger: Logger): GoogleIdTokenVerifier | null {
  const state = signInState(config);
  if (state !== 'available' || config.GOOGLE_CLIENT_ID === undefined) {
    if (state === 'misconfigured')
      logger.warn('GOOGLE_CLIENT_ID does not look like a Google web client ID; sign-in is turned off');
    else logger.info('GOOGLE_CLIENT_ID is not set; sign-in is turned off');
    return null;
  }
  const keys = config.APP_ENV === 'test' ? testIdentityKeys(config) : null;
  return createGoogleIdTokenVerifier({
    clientId: config.GOOGLE_CLIENT_ID,
    ...(keys ? { keys: { mode: 'test-keys' as const, load: () => Promise.resolve(keys) } } : {}),
  });
}

/** Google Identity Services endpoints the sign-in page loads (developers.google.com/identity/gsi/web/guides/get-google-api-clientid). */
const GIS = {
  script: 'https://accounts.google.com/gsi/client',
  frame: 'https://accounts.google.com/gsi/',
  connect: 'https://accounts.google.com/gsi/',
  style: 'https://accounts.google.com/gsi/style',
};

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

function migrationState(status: MigrationStatus | null): ReadyResponse['checks']['migrations'] {
  if (status === null) return 'unknown';
  if (!status.consistent) return 'mismatch';
  return status.pending > 0 ? 'pending' : 'current';
}

function toRunResponse(view: DiagnosticRunView): DiagnosticRun {
  return {
    id: view.run.id,
    outcome: view.run.outcome,
    holdMs: view.run.holdMs,
    status: view.run.status,
    effectCount: view.run.effectCount,
    requestedAt: view.run.requestedAt.toISOString(),
    completedAt: iso(view.run.completedAt),
    job: view.job,
  };
}

export type ApiApp = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, Logger>;

/**
 * Build the Fastify application. Separated from main.ts so tests can inject
 * requests without opening a port.
 */
export async function buildApp(deps: AppDependencies): Promise<ApiApp> {
  const { config, logger, pool, db, boss } = deps;
  const startedAt = Date.now();
  const production = config.APP_ENV === 'production';
  const identity = deps.identity === undefined ? identityFromConfig(config, logger) : deps.identity;
  if (production && !config.TRUST_PROXY) {
    logger.warn('TRUST_PROXY is not set: behind a reverse proxy, every client shares one rate limit');
  }
  if (production && identity?.mode === 'test-keys') {
    throw new Error('A test identity verifier cannot be used in production.');
  }

  const app = Fastify({
    loggerInstance: logger,
    // Incoming request IDs are not trusted; every request gets a fresh one.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    bodyLimit: 16 * 1024,
    // Off unless TRUST_PROXY names the reverse proxies; then the client address comes from X-Forwarded-For.
    trustProxy: trustedProxies(config),
    return503OnClosing: true,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, allErrors: false } },
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", GIS.script],
        styleSrc: ["'self'", GIS.style],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'", GIS.connect],
        frameSrc: [GIS.frame],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        ...(production ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    hsts: production ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    // Google Identity Services needs the page origin as referrer, and popups that can message back.
    // Google recommends no-referrer-when-downgrade when testing over http://localhost.
    referrerPolicy: { policy: production ? 'strict-origin-when-cross-origin' : 'no-referrer-when-downgrade' },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginEmbedderPolicy: false,
  });

  await app.register(cookie, { hook: 'onRequest' });
  await app.register(rateLimit, {
    global: true,
    max: config.API_RATE_LIMIT_PER_MINUTE,
    timeWindow: 60_000,
    // Health checks and static files are not limited.
    allowList: (request) => !request.url.startsWith('/api/') || request.url.startsWith(`${API_PREFIX}/health/`),
    errorResponseBuilder: (_request, context) =>
      new AppError('rate_limited', 'Too many requests. Wait a minute and try again.', context.statusCode),
  });

  // Every change must come from this app's own page. Fetch Metadata and Origin
  // block cross-site requests before any handler, signed in or not.
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/') || !isUnsafeMethod(request.method)) return;
    // S06: a recipient's one-click opt-out comes from their mail provider, without a session; the token is the authority.
    if (request.url.startsWith(`${API_PREFIX}/opt-out/`)) return;
    // S08: a payment provider's notice comes server to server; its signature over the original body is the authority.
    if (request.url.startsWith(`${API_PREFIX}/payments/webhooks/`)) return;
    const problem = checkOrigin(config, request.headers);
    if (problem) {
      request.log.info({ problem }, 'request from another origin refused');
      return reply.status(403).send({
        error: {
          code: 'origin_rejected',
          message: 'This request did not come from ColdOutbox.',
          requestId: request.id,
        },
      });
    }
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation) {
      // The validator's text names fields and rules; it belongs in the diagnostic log, not on screen.
      request.log.info({ validation: error.message, route: request.routeOptions.url }, 'request failed validation');
      return reply.status(422).send({
        error: {
          code: 'invalid_request',
          message: 'Some of the details sent were not accepted. Check them and try again.',
          requestId: request.id,
        },
      });
    }
    if (isAppError(error)) {
      return reply
        .status(error.statusCode)
        .send({ error: { code: error.code, message: error.message, requestId: request.id } });
    }
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
      // Framework errors (FST_*) describe parser internals ("Unsupported Media Type: text/plain").
      // Their code stays for diagnosis; the person gets a plain reason. The detail goes to the log.
      const framework = typeof error.code === 'string' && error.code.startsWith('FST_');
      request.log.info({ code: error.code, detail: error.message, statusCode: error.statusCode }, 'request refused');
      const message =
        error.statusCode === 413
          ? 'That was more than ColdOutbox accepts in one request.'
          : error.statusCode === 415 || error.statusCode === 400
            ? 'ColdOutbox could not read that request. Reload the page and try again.'
            : 'The request could not be completed. Reload the page and try again.';
      return reply.status(error.statusCode).send({
        error: { code: framework ? error.code.toLowerCase() : 'request_error', message, requestId: request.id },
      });
    }
    request.log.error({ err: error }, 'request failed');
    return reply.status(500).send({
      error: {
        code: 'internal_error',
        message: 'Something went wrong on the ColdOutbox server. Try again in a moment.',
        requestId: request.id,
      },
    });
  });

  // -------------------------------------------------------------------------
  // Health. Available in every environment; reveals no internals.
  // -------------------------------------------------------------------------

  app.get(`${API_PREFIX}/health/live`, { schema: { response: { 200: json(liveResponse) } } }, () => ({
    status: 'ok' as const,
  }));

  app.get(
    `${API_PREFIX}/health/ready`,
    { schema: { response: { 200: json(readyResponse), 503: json(readyResponse) } } },
    async (_request, reply) => {
      const database = await checkDatabase(pool);
      const migrations = database.reachable ? await getMigrationStatus(pool).catch(() => null) : null;
      const body: ReadyResponse = {
        status: 'not-ready',
        checks: { database: database.reachable ? 'ok' : 'unavailable', migrations: migrationState(migrations) },
      };
      if (body.checks.database === 'ok' && body.checks.migrations === 'current') body.status = 'ready';
      return reply.status(body.status === 'ready' ? 200 : 503).send(body);
    },
  );

  // -------------------------------------------------------------------------
  // Development diagnostics. Never registered in production.
  // -------------------------------------------------------------------------

  if (diagnosticsEnabled(config)) {
    const environment = config.APP_ENV as SystemStatus['environment'];

    // DNS rebinding protection: a page on another site must not reach these
    // endpoints through a hostname that resolves to 127.0.0.1.
    app.addHook('onRequest', async (request, reply) => {
      if (!request.url.startsWith(`${API_PREFIX}/system/`) && !request.url.startsWith(`${API_PREFIX}/diagnostics/`))
        return;
      const host = (request.headers.host ?? '').replace(/:\d+$/, '');
      if (!isLoopbackHost(host)) {
        return reply.status(403).send({
          error: {
            code: 'forbidden_host',
            message: 'Development diagnostics only answer loopback hosts.',
            requestId: request.id,
          },
        });
      }
    });

    app.get(`${API_PREFIX}/system/status`, { schema: { response: { 200: json(systemStatus) } } }, async () => {
      const database = await checkDatabase(pool);
      const [migrations, heartbeat, counts] = database.reachable
        ? await Promise.all([
            getMigrationStatus(pool).catch(() => null),
            latestHeartbeat(db, 'worker', config.WORKER_STALE_AFTER_SECONDS).catch(() => undefined),
            queueCounts(pool, DIAGNOSTIC_QUEUE).catch(() => null),
          ])
        : [null, undefined, null];

      const status: SystemStatus = {
        environment,
        checkedAt: new Date().toISOString(),
        api: {
          status: 'ok',
          version: config.COLDOUTBOX_VERSION,
          nodeVersion: process.versions.node,
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        },
        database: {
          status: database.reachable ? 'ok' : 'unavailable',
          latencyMs: database.latencyMs,
          serverVersion: database.serverVersion,
        },
        migrations: {
          status: migrationState(migrations),
          applied: migrations?.applied ?? null,
          expected: migrations?.expected ?? 0,
        },
        worker: {
          status: heartbeat === undefined ? 'unknown' : classifyWorker(heartbeat, config.WORKER_STALE_AFTER_SECONDS),
          lastSeenAt: iso(heartbeat?.lastSeenAt ?? null),
          ageSeconds: heartbeat ? Math.round(heartbeat.ageSeconds) : null,
          version: heartbeat?.version ?? null,
          staleAfterSeconds: config.WORKER_STALE_AFTER_SECONDS,
        },
        queue: {
          name: DIAGNOSTIC_QUEUE,
          status: counts ? 'ok' : 'unknown',
          waiting: counts?.waiting ?? null,
          active: counts?.active ?? null,
          completed: counts?.completed ?? null,
          failed: counts?.failed ?? null,
        },
      };
      return status;
    });

    app.post(
      `${API_PREFIX}/diagnostics/runs`,
      {
        schema: {
          body: jsonInput(diagnosticRunRequest),
          response: { 200: json(diagnosticRunSchema), 202: json(diagnosticRunSchema), 409: errorSchema },
        },
      },
      async (request, reply) => {
        const input = diagnosticRunRequest.parse(request.body);
        const result = await createDiagnosticRun(db, boss, input);
        if (result.kind === 'conflict') {
          throw new AppError('request_key_conflict', 'This request key was already used with different settings.', 409);
        }
        const view = await getDiagnosticRun(db, result.run.id);
        if (!view) throw new Error('A diagnostic run disappeared right after it was created.');
        request.log.info(
          { runId: result.run.id, outcome: input.outcome, kind: result.kind },
          'diagnostic run requested',
        );
        return reply.status(result.kind === 'created' ? 202 : 200).send(toRunResponse(view));
      },
    );

    app.get(`${API_PREFIX}/diagnostics/runs`, { schema: { response: { 200: json(diagnosticRunList) } } }, async () => {
      const views = await listRecentDiagnosticRuns(db, 5);
      return { runs: views.map(toRunResponse) };
    });

    app.get<{ Params: { id: string } }>(
      `${API_PREFIX}/diagnostics/runs/:id`,
      {
        schema: {
          params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, required: ['id'] },
          response: { 200: json(diagnosticRunSchema), 404: errorSchema },
        },
      },
      async (request) => {
        const view = await getDiagnosticRun(db, request.params.id);
        if (!view) throw new AppError('not_found', 'No diagnostic run has this ID.', 404);
        return toRunResponse(view);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Sign-in, sessions and workspaces.
  // -------------------------------------------------------------------------

  const tools = sessionTools({ config, db });
  // Every new workspace is recorded in its own history, in the same transaction.
  const workspaceCreated =
    (request: FastifyRequest, actorName: string, how: 'sign-in' | 'request'): WorkspaceCreatedHook =>
    async (tx, workspace) => {
      await recordActivity(tx, {
        workspaceId: workspace.id,
        actorUserId: workspace.ownerId,
        actorName,
        action: 'workspace.created',
        reason:
          how === 'sign-in' ? activityReason.workspaceCreatedAtSignIn() : activityReason.workspaceCreatedOnRequest(),
        subjectType: 'workspace',
        subjectId: workspace.id,
        subjectLabel: workspace.name,
        correlationId: request.id,
      });
    };
  registerAuthRoutes(app, { config, db, identity, tools, onWorkspaceCreated: workspaceCreated });
  registerWorkspaceRoutes(app, { tools });
  registerTeamRoutes(app, { config, db, tools, workspaceCreated });
  registerImportRoutes(app, { config, boss, tools });
  registerLeadRoutes(app, { tools, config, boss });
  registerTrackerRoutes(app, {
    tools,
    exportStallSeconds: config.EXPORT_STALL_SECONDS,
    maxLeads: config.WORKSPACE_MAX_LEADS,
  });
  const mail = deps.mail ?? mailFromConfig(config);
  if (production && mail.settings.mode === 'simulated')
    throw new Error('Simulated mailbox providers cannot be used in production.');
  // Production and live servers report and read no record a simulator made.
  useGenuineRecordsOnly(db, genuineRecordsOnly(config.APP_ENV, mail.settings.mode));
  registerMailboxRoutes(app, { config, db, boss, tools, mail });
  registerInboxRoutes(app, { tools, keyring: mail.settings.keyring });
  const blocklist = blocklistSettings(config);
  if (production && blocklist.mode === 'simulated')
    throw new Error('Simulated blocklist results cannot be used in production.');
  registerDeliverabilityRoutes(app, { tools, config, boss, blocklist });
  // S10: Google Postmaster Tools, read-only and off unless configured. Its problems never stop the rest.
  const postmaster = deps.postmaster ?? postmasterFromConfig(config);
  if (production && postmaster.settings.mode === 'simulated')
    throw new Error('Simulated Postmaster Tools cannot be used in production.');
  registerPostmasterRoutes(app, { config, db, boss, tools, postmaster });
  registerProtectionRoutes(app, { tools });
  registerCampaignRoutes(app, { tools, outbound: mail.settings.outbound });
  registerWritingRoutes(app, { tools });
  registerSendingRoutes(app, { tools, db, outbound: mail.settings.outbound });
  registerOutreachResumeRoutes(app, { tools, outbound: mail.settings.outbound });
  registerRestoreReleaseRoutes(app, {
    tools,
    outbound: mail.settings.outbound,
    lookbackDays: mail.settings.lookbackDays,
  });
  registerSendingActivityRoutes(app, { tools });
  registerComposeRoutes(app, { tools, outbound: mail.settings.outbound, maxLeads: config.WORKSPACE_MAX_LEADS });
  // S07: optional AI, research, labels and outcomes, and results. All AI is off unless configured.
  const ai = aiSettings(config);
  if (production && (ai.mode === 'simulated' || ai.research === 'simulated' || ai.hosted.mode === 'simulated'))
    throw new Error('Simulated AI and research cannot be used in production.');
  registerAiRoutes(app, { tools, boss, ai });
  registerResultsRoutes(app, { tools });
  // Website attribution and Simple Analytics: off unless configured; never in the sending path.
  const analytics = analyticsSettings(config);
  if (production && analytics.mode === 'simulated')
    throw new Error('Simulated website analytics cannot be used in production.');
  registerWebsiteRoutes(app, { tools, db, analytics });
  // S08: the free trial, drafting units, purchases and payment notices. Off unless configured.
  const payments = deps.payments === undefined ? paymentsFromConfig(config) : deps.payments;
  if (production && payments?.settings.mode === 'simulated')
    throw new Error('The payment simulator cannot be used in production.');
  registerBillingRoutes(app, { tools, db, boss, ai, config, payments });

  // -------------------------------------------------------------------------
  // Built web app, with client-side routing fallback for HTML navigations.
  // -------------------------------------------------------------------------

  const webDist = deps.webDist && existsSync(deps.webDist) ? deps.webDist : null;
  if (webDist) {
    await app.register(fastifyStatic, {
      root: webDist,
      wildcard: false,
      index: ['index.html'],
      setHeaders(res, path) {
        res.header(
          'cache-control',
          path.includes('/assets/') || path.includes('\\assets\\') ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    });
    // The public policy pages answer any client, including link checkers that do not ask for HTML.
    for (const path of ['/privacy', '/terms'])
      app.get(path, (_request, reply) => reply.header('cache-control', 'no-cache').sendFile('index.html'));
  } else {
    logger.warn('web app build not found; serving the API only');
  }

  app.setNotFoundHandler((request, reply) => {
    const wantsHtml =
      request.method === 'GET' &&
      !request.url.startsWith('/api/') &&
      (request.headers.accept ?? '').includes('text/html');
    if (webDist && wantsHtml) return reply.header('cache-control', 'no-cache').sendFile('index.html');
    return reply.status(404).send({
      error: { code: 'not_found', message: 'ColdOutbox has nothing at this address.', requestId: request.id },
    });
  });

  return app;
}
