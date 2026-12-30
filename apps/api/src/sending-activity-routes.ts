import { z } from 'zod';
import {
  API_PREFIX,
  activityHistory,
  activityQuery,
  activityRecords as activityRecordsSchema,
  activityToday,
  activityUpcoming,
  errorBody,
  globalLimitsUpdate,
  globalLimitsView,
  reportingZoneUpdate,
  type ActivityQuery,
  type Allowance,
} from '@coldoutbox/contracts';
import {
  GLOBAL_LIMIT_CEILINGS,
  INTENT_STATUS_TEXT,
  activityReason,
  addDays,
  can,
  capacityState,
  domainLimitKey,
  effectiveGlobalLimit,
  globalLimitProblem,
  isLargeIncrease,
  isValidTimeZone,
  localToUtc,
  mailboxLimitKey,
  remainingCapacity,
  reportingDay,
  safeLimit,
} from '@coldoutbox/core';
import {
  StaleLimitsError,
  activityByMailbox,
  activityRecords,
  activityTimeline,
  campaignsWithActivity,
  currentStateCounts,
  loadGlobalLimits,
  recordActivity,
  reportingTimeZone,
  rollingUsage,
  saveGlobalLimits,
  sendingIdentities,
  setReportingTimeZone,
  upcomingSummary,
  followUpTimes,
  type ActivityFilter,
  type GlobalLimitsConfig,
  type RollingScopeUsage,
  type RollingUsage,
  type Transaction,
  readableMailboxIds,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import { reasonText } from './sending-routes.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * Global Sending Limits and Sending Activity. Limits are read and saved here and enforced by the
 * worker (the same counters, under the same lock); nothing here sends or reserves anything. Every
 * read is in the caller's workspace context and checks the permission on the server.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };
const PAGE_SIZE = 50;
const MAX_RANGE_DAYS = 400;
const actor = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';

type Params = { workspaceId: string };

// ---------------------------------------------------------------------------
// Shared figures
// ---------------------------------------------------------------------------

function allowanceOf(limit: number, inherited: boolean, usage: RollingScopeUsage | undefined): Allowance {
  const used = usage?.used ?? 0;
  const remaining = remainingCapacity(limit, used);
  return {
    limit,
    inherited,
    used,
    remaining,
    state: capacityState(limit, used),
    nextFreeAt: remaining === 0 ? (usage?.nextFreeAt ?? null) : null,
  };
}

interface Identity {
  email: string;
  domain: string;
  mailboxId: string | null;
  status: string | null;
  simulated: boolean;
  displayName: string | null;
}

export interface LimitsContext {
  config: GlobalLimitsConfig;
  zone: string;
  zoneChosen: boolean;
  usage: RollingUsage;
  mailboxes: Identity[];
  domains: string[];
  mailboxCount: (domain: string) => number;
  workspace: Allowance;
  domainAllowance: (domain: string) => Allowance;
  mailboxAllowance: (email: string) => Allowance;
  entry: (scope: 'domain' | 'mailbox', key: string) => GlobalLimitsConfig['entries'][number] | undefined;
}

/**
 * Everything the limits page and the activity breakdowns show about capacity: the configured limits,
 * every sending identity (current mailboxes, plus addresses that only remain in history while they
 * still use capacity or keep a limit), and the rolling usage counted as the worker counts it.
 */
export async function limitsContext(tx: Transaction, workspaceId: string): Promise<LimitsContext> {
  const config = await loadGlobalLimits(tx, workspaceId);
  const zoneChosen = config.reportingTimeZone !== null && isValidTimeZone(config.reportingTimeZone);
  const zone = zoneChosen ? (config.reportingTimeZone ?? 'UTC') : 'UTC';
  const entries = new Map(config.entries.map((e) => [`${e.scope}:${e.key}`, e]));
  const entry = (scope: 'domain' | 'mailbox', key: string) => entries.get(`${scope}:${key}`);
  const domainLimit = (k: string) => effectiveGlobalLimit('domain', entry('domain', k)?.dailyLimit ?? null);
  const mailboxLimit = (k: string) => effectiveGlobalLimit('mailbox', entry('mailbox', k)?.dailyLimit ?? null);
  const workspaceLimit = safeLimit(config.workspaceDaily, GLOBAL_LIMIT_CEILINGS.workspace);
  const usage = await rollingUsage(tx, workspaceId, {
    workspace: workspaceLimit,
    domain: domainLimit,
    mailbox: mailboxLimit,
  });
  // One row per address: a connected mailbox first, then the newest other row, then history.
  const rank = (i: Identity) => (i.status === 'connected' ? 0 : i.mailboxId ? 1 : 2);
  const byEmail = new Map<string, Identity>();
  for (const raw of await sendingIdentities(tx, workspaceId)) {
    const i: Identity = { ...raw, email: mailboxLimitKey(raw.email), domain: domainLimitKey(raw.domain) };
    const seen = byEmail.get(i.email);
    if (!seen || rank(i) < rank(seen)) byEmail.set(i.email, i);
  }
  for (const e of config.entries)
    if (e.scope === 'mailbox' && !byEmail.has(e.key))
      byEmail.set(e.key, {
        email: e.key,
        domain: domainLimitKey(e.key.split('@')[1] ?? ''),
        mailboxId: null,
        status: null,
        simulated: false,
        displayName: null,
      });
  const mailboxes = [...byEmail.values()]
    .filter((i) => i.mailboxId !== null || (usage.mailboxes.get(i.email)?.used ?? 0) > 0 || entry('mailbox', i.email))
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.email.localeCompare(b.email));
  const domains = [
    ...new Set([
      ...mailboxes.map((m) => m.domain),
      ...config.entries.filter((e) => e.scope === 'domain').map((e) => e.key),
      ...usage.domains.keys(),
    ]),
  ]
    .filter((d) => d.length > 0)
    .sort();
  return {
    config,
    zone,
    zoneChosen,
    usage,
    mailboxes,
    domains,
    mailboxCount: (d) => mailboxes.filter((m) => m.domain === d && m.mailboxId !== null).length,
    workspace: allowanceOf(workspaceLimit, false, usage.workspace),
    domainAllowance: (d) => allowanceOf(domainLimit(d), !entry('domain', d), usage.domains.get(d)),
    mailboxAllowance: (m) => allowanceOf(mailboxLimit(m), !entry('mailbox', m), usage.mailboxes.get(m)),
    entry,
  };
}

function limitsView(ctx: LimitsContext, access: WorkspaceAccess) {
  return {
    version: ctx.config.limitsVersion,
    reportingTimeZone: ctx.zone,
    reportingTimeZoneChosen: ctx.zoneChosen,
    ceilings: { ...GLOBAL_LIMIT_CEILINGS },
    workspace: ctx.workspace,
    domains: ctx.domains.map((domain) => {
      const e = ctx.entry('domain', domain);
      return {
        domain,
        mailboxCount: ctx.mailboxCount(domain),
        allowance: ctx.domainAllowance(domain),
        updatedAt: e?.updatedAt ?? null,
        updatedBy: e?.updatedByName ?? null,
      };
    }),
    mailboxes: ctx.mailboxes.map((m) => {
      const e = ctx.entry('mailbox', m.email);
      return {
        email: m.email,
        domain: m.domain,
        mailboxId: m.mailboxId,
        displayName: m.displayName,
        status: m.status,
        simulated: m.simulated,
        allowance: ctx.mailboxAllowance(m.email),
        updatedAt: e?.updatedAt ?? null,
        updatedBy: e?.updatedByName ?? null,
      };
    }),
    can: { edit: can(access.role, 'sending.limits') },
  };
}

function parseQuery(query: unknown): ActivityQuery {
  const parsed = activityQuery.safeParse(query ?? {});
  if (!parsed.success)
    throw new AppError('invalid_query', 'Some filters are not valid. Check the dates and choices.', 422);
  return parsed.data;
}

const filterOf = (q: ActivityQuery): ActivityFilter => ({
  ...(q.campaign ? { campaignId: q.campaign } : {}),
  ...(q.domain ? { domain: domainLimitKey(q.domain) } : {}),
  ...(q.mailbox ? { mailbox: mailboxLimitKey(q.mailbox) } : {}),
  ...(q.type ? { type: q.type } : {}),
});

/** Local dates [from, to] in the reporting zone as UTC instants [start, end). */
function dateRange(zone: string, from: string, to: string): { start: number; end: number } {
  if (to < from) throw new AppError('invalid_query', 'The end date is before the start date.', 422);
  if (addDays(from, MAX_RANGE_DAYS) < to)
    throw new AppError('invalid_query', `Choose at most ${String(MAX_RANGE_DAYS)} days.`, 422);
  return { start: localToUtc(from, 0, zone).at, end: localToUtc(addDays(to, 1), 0, zone).at };
}

function breakdown(
  ctx: LimitsContext,
  rows: Awaited<ReturnType<typeof activityByMailbox>>['rows'],
  filter: ActivityFilter,
) {
  const byEmail = new Map(rows.map((r) => [r.mailbox, r]));
  const emails = new Set([
    ...ctx.mailboxes.filter((m) => m.mailboxId !== null).map((m) => m.email),
    ...rows.map((r) => r.mailbox),
  ]);
  const identities = new Map(ctx.mailboxes.map((m) => [m.email, m]));
  const domains = new Map<string, ReturnType<typeof mailboxRow>[]>();
  function mailboxRow(email: string) {
    const r = byEmail.get(email);
    const id = identities.get(email);
    return {
      email,
      domain: id?.domain ?? r?.domain ?? domainLimitKey(email.split('@')[1] ?? ''),
      status: id?.status ?? null,
      simulated: id?.simulated ?? false,
      sent: r?.sent ?? 0,
      scheduled: r?.scheduled ?? 0,
      failed: r?.failed ?? 0,
      uncertain: r?.uncertain ?? 0,
      nextPlannedAt: r?.nextPlannedAt ?? null,
      nextPlannedEstimated: r?.nextPlannedEstimated ?? false,
      allowance: ctx.mailboxAllowance(email),
    };
  }
  for (const email of emails) {
    const row = mailboxRow(email);
    if (filter.domain && row.domain !== filter.domain) continue;
    if (filter.mailbox && row.email !== filter.mailbox) continue;
    domains.set(row.domain, [...(domains.get(row.domain) ?? []), row]);
  }
  return [...domains.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([domain, boxes]) => ({
      domain,
      mailboxCount: ctx.mailboxCount(domain),
      sent: boxes.reduce((s, b) => s + b.sent, 0),
      scheduled: boxes.reduce((s, b) => s + b.scheduled, 0),
      failed: boxes.reduce((s, b) => s + b.failed, 0),
      uncertain: boxes.reduce((s, b) => s + b.uncertain, 0),
      allowance: ctx.domainAllowance(domain),
      mailboxes: boxes.sort((a, b) => a.email.localeCompare(b.email)),
    }));
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerSendingActivityRoutes(app: ApiApp, deps: { tools: SessionTools }): void {
  const { tools } = deps;
  const ws = `${API_PREFIX}/workspaces/:workspaceId`;
  const read = { preHandler: tools.requireSession };

  app.get<{ Params: Params }>(
    `${ws}/sending/limits`,
    { ...read, schema: { params: workspaceParams, response: { 200: json(globalLimitsView), ...errors } } },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) =>
        limitsView(await limitsContext(tx, access.workspaceId), access),
      ),
  );

  app.put<{ Params: Params }>(
    `${ws}/sending/limits`,
    {
      ...read,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(globalLimitsUpdate),
        response: { 200: json(globalLimitsView), ...errors },
      },
    },
    async (request) => {
      const input = globalLimitsUpdate.parse(request.body);
      // The same rules as the screen, again on the server: whole numbers within the platform ceilings.
      const problems = [
        ...(input.workspace === undefined ? [] : [globalLimitProblem('workspace', input.workspace)]),
        ...input.domains.map((d) => (d.limit === null ? null : globalLimitProblem('domain', d.limit))),
        ...input.mailboxes.map((m) => (m.limit === null ? null : globalLimitProblem('mailbox', m.limit))),
      ].filter((p): p is string => p !== null);
      if (problems.length > 0) throw new AppError('invalid_limit', problems[0] ?? 'A limit is not valid.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.limits', async (tx, access) => {
        const before = await limitsContext(tx, access.workspaceId);
        const large =
          (input.workspace !== undefined && isLargeIncrease(before.workspace.limit, input.workspace)) ||
          input.domains.some((d) =>
            isLargeIncrease(
              before.domainAllowance(domainLimitKey(d.domain)).limit,
              d.limit ?? GLOBAL_LIMIT_CEILINGS.domain,
            ),
          ) ||
          input.mailboxes.some((m) =>
            isLargeIncrease(
              before.mailboxAllowance(mailboxLimitKey(m.email)).limit,
              m.limit ?? GLOBAL_LIMIT_CEILINGS.mailbox,
            ),
          );
        if (large && input.confirmIncrease !== true)
          throw new AppError(
            'confirm_increase',
            'This raises a limit a lot. Confirm the increase to save it; nothing was changed.',
            409,
          );
        let saved: Awaited<ReturnType<typeof saveGlobalLimits>>;
        try {
          saved = await saveGlobalLimits(tx, {
            workspaceId: access.workspaceId,
            userId: access.userId,
            expectedVersion: input.expectedVersion,
            ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
            domains: input.domains.map((d) => ({ key: d.domain, limit: d.limit })),
            mailboxes: input.mailboxes.map((m) => ({ key: m.email, limit: m.limit })),
          });
        } catch (error) {
          if (error instanceof StaleLimitsError)
            throw new AppError(
              'stale_limits',
              'Someone changed the global limits after you opened this page. Reload to see their values; nothing was saved.',
              409,
            );
          throw error;
        }
        const ids = new Map(before.mailboxes.map((m) => [m.email, m.mailboxId]));
        for (const change of saved.changes) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor(request),
            action: 'sending.global_limit_changed',
            reason: activityReason.globalLimitChanged(change.scope, change.from, change.to),
            subjectType: change.scope,
            subjectId: change.scope === 'mailbox' ? (ids.get(change.key) ?? access.workspaceId) : access.workspaceId,
            subjectLabel: (change.scope === 'workspace' ? 'Workspace sending limit' : change.key).slice(0, 200),
            correlationId: request.id,
          });
        }
        return limitsView(await limitsContext(tx, access.workspaceId), access);
      });
    },
  );

  app.put<{ Params: Params }>(
    `${ws}/sending/reporting-time-zone`,
    {
      ...read,
      schema: {
        params: workspaceParams,
        body: jsonInput(reportingZoneUpdate),
        response: { 200: json(globalLimitsView), ...errors },
      },
    },
    async (request) => {
      const input = reportingZoneUpdate.parse(request.body);
      if (!isValidTimeZone(input.timeZone))
        throw new AppError('invalid_time_zone', 'Choose a time zone from the list.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.limits', async (tx, access) => {
        await setReportingTimeZone(tx, access.workspaceId, input.timeZone);
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: actor(request),
          action: 'sending.reporting_zone_changed',
          reason: activityReason.reportingZoneChanged(input.timeZone),
          subjectType: 'workspace',
          subjectId: access.workspaceId,
          subjectLabel: 'Reporting time zone',
          correlationId: request.id,
        });
        return limitsView(await limitsContext(tx, access.workspaceId), access);
      });
    },
  );

  app.get<{ Params: Params }>(
    `${ws}/sending/activity/today`,
    { ...read, schema: { params: workspaceParams, response: { 200: json(activityToday), ...errors } } },
    async (request) => {
      const q = parseQuery(request.query);
      const filter = filterOf(q);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => {
        const ctx = await limitsContext(tx, access.workspaceId);
        const now = Date.now();
        const day = reportingDay(ctx.zone, now);
        const times = await followUpTimes(tx, access.workspaceId);
        // Remaining work counts from the day's start, so a message overdue by a few minutes is still "today".
        const all = await activityByMailbox(tx, access.workspaceId, {
          from: day.from,
          to: day.to,
          scheduledFrom: day.from,
          filter: {},
          times,
        });
        const scoped =
          filter.domain || filter.mailbox || filter.type || filter.campaignId
            ? await activityByMailbox(tx, access.workspaceId, {
                from: day.from,
                to: day.to,
                scheduledFrom: day.from,
                filter,
                times,
              })
            : all;
        const state = await currentStateCounts(tx, access.workspaceId, filter);
        const timeline = await activityTimeline(tx, access.workspaceId, {
          from: day.from,
          to: day.to,
          plannedFrom: day.from,
          timeZone: ctx.zone,
          bucket: 'hour',
          filter,
          times,
        });
        const remaining = scoped.rows.reduce((s, r) => s + r.scheduled, 0);
        return {
          generatedAt: new Date(now).toISOString(),
          date: day.date,
          timeZone: ctx.zone,
          dayStart: new Date(day.from).toISOString(),
          dayEnd: new Date(day.to).toISOString(),
          summary: {
            sent: scoped.totals.sent,
            remainingScheduled: remaining,
            totalPlanned: scoped.totals.sent + remaining,
            failed: scoped.totals.failed,
            held: state.held,
            uncertain: scoped.totals.uncertain,
            inFlight: state.inFlight,
            paused: state.paused,
            byType: scoped.totals.byType,
          },
          workspace: ctx.workspace,
          timeline: Array.from({ length: 24 }, (_, h) => {
            const b = timeline.find((t) => t.bucket === String(h));
            return (
              b ?? {
                bucket: String(h),
                sent: 0,
                planned: 0,
                failed: 0,
                uncertain: 0,
                byType: { initial: 0, follow_up_1: 0, follow_up_2: 0, reply: 0, placement_test: 0, manual: 0 },
              }
            );
          }),
          domains: breakdown(ctx, scoped.rows, filter),
        };
      });
    },
  );

  app.get<{ Params: Params }>(
    `${ws}/sending/activity/history`,
    { ...read, schema: { params: workspaceParams, response: { 200: json(activityHistory), ...errors } } },
    async (request) => {
      const q = parseQuery(request.query);
      const filter = filterOf(q);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => {
        const ctx = await limitsContext(tx, access.workspaceId);
        const today = reportingDay(ctx.zone, Date.now()).date;
        const to = q.to ?? addDays(today, -1);
        const from = q.from ?? addDays(to, -6);
        const range = dateRange(ctx.zone, from, to);
        const groups = await activityByMailbox(tx, access.workspaceId, {
          from: range.start,
          to: range.end,
          // History reports what happened; scheduled work belongs to Today and Upcoming.
          scheduledFrom: range.end,
          filter,
        });
        const days = await activityTimeline(tx, access.workspaceId, {
          from: range.start,
          to: range.end,
          plannedFrom: range.end,
          timeZone: ctx.zone,
          bucket: 'day',
          filter,
        });
        const campaigns = await campaignsWithActivity(tx, access.workspaceId);
        const domains = breakdown(ctx, groups.rows, filter)
          .map(({ allowance: _a, mailboxes, ...d }) => ({
            ...d,
            mailboxes: mailboxes
              .filter((m) => m.sent + m.failed + m.uncertain > 0)
              .map(({ allowance: _b, nextPlannedAt: _c, nextPlannedEstimated: _e, scheduled: _d, ...m }) => m),
          }))
          .filter((d) => d.sent + d.failed + d.uncertain > 0);
        return {
          from,
          to,
          timeZone: ctx.zone,
          totals: groups.totals,
          days: days.sort((a, b) => a.bucket.localeCompare(b.bucket)),
          domains,
          // Deleted campaigns keep their history under a neutral name, never shown as active.
          campaigns: campaigns.map((c) => ({
            id: c.id,
            name: c.deleted ? 'Deleted campaign' : c.name,
            deleted: c.deleted,
          })),
        };
      });
    },
  );

  app.get<{ Params: Params }>(
    `${ws}/sending/activity/upcoming`,
    { ...read, schema: { params: workspaceParams, response: { 200: json(activityUpcoming), ...errors } } },
    async (request) => {
      const q = parseQuery(request.query);
      const filter = filterOf(q);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => {
        const ctx = await limitsContext(tx, access.workspaceId);
        const now = Date.now();
        const today = reportingDay(ctx.zone, now).date;
        const from = q.from ?? addDays(today, 1);
        const to = q.to ?? addDays(from, 6);
        if (from < today) throw new AppError('invalid_query', 'Upcoming starts today or later.', 422);
        const range = dateRange(ctx.zone, from, to);
        const s = await upcomingSummary(tx, access.workspaceId, {
          from: Math.max(range.start, from === today ? now : range.start),
          to: range.end,
          timeZone: ctx.zone,
          filter,
          times: await followUpTimes(tx, access.workspaceId),
        });
        const state = await currentStateCounts(tx, access.workspaceId, filter);
        const sum = (t: Record<string, number>) => Object.values(t).reduce((a, b) => a + b, 0);
        const days = s.days
          .sort((a, b) => a.date.localeCompare(b.date))
          .map((d) => {
            const total = sum(d.byType);
            const overLimit: {
              scope: 'workspace' | 'domain' | 'mailbox';
              key: string;
              planned: number;
              limit: number;
            }[] = [];
            if (!filter.domain && !filter.mailbox && total > ctx.workspace.limit)
              overLimit.push({ scope: 'workspace', key: 'Workspace', planned: total, limit: ctx.workspace.limit });
            for (const dom of s.domains.filter((x) => x.date === d.date)) {
              const limit = ctx.domainAllowance(dom.domain).limit;
              if (dom.n > limit) overLimit.push({ scope: 'domain', key: dom.domain, planned: dom.n, limit });
            }
            for (const box of s.mailboxes.filter((x) => x.date === d.date)) {
              const limit = ctx.mailboxAllowance(box.mailbox).limit;
              if (box.n > limit) overLimit.push({ scope: 'mailbox', key: box.mailbox, planned: box.n, limit });
            }
            return { ...d, total, overLimit: overLimit.slice(0, 20) };
          });
        const total = <T extends { n: number }>(rows: T[], key: (r: T) => string) => {
          const m = new Map<string, number>();
          for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + r.n);
          return m;
        };
        const domainTotals = total(s.domains, (r) => r.domain);
        const mailboxTotals = total(s.mailboxes, (r) => `${r.mailbox}|${r.domain}`);
        return {
          from,
          to,
          timeZone: ctx.zone,
          days,
          domains: [...domainTotals.entries()]
            .map(([domain, n]) => {
              const a = ctx.domainAllowance(domain);
              return { domain, total: n, limit: a.limit, inherited: a.inherited };
            })
            .sort((a, b) => a.domain.localeCompare(b.domain)),
          mailboxes: [...mailboxTotals.entries()]
            .map(([k, n]) => {
              const [email = '', domain = ''] = k.split('|');
              const a = ctx.mailboxAllowance(email);
              return { email, domain, total: n, limit: a.limit, inherited: a.inherited };
            })
            .sort((a, b) => a.email.localeCompare(b.email)),
          campaigns: s.campaigns.map((c) => ({
            id: c.id,
            name: c.id === null ? 'Replies and inbox tests' : c.deleted ? 'Deleted campaign' : (c.name ?? 'Campaign'),
            deleted: c.deleted,
            scheduled: c.n,
            conditional: c.waiting,
          })),
          conditionalFollowUps: state.waiting,
          held: state.held,
          paused: state.paused,
          laterThanRange: s.later,
          undated: s.undated,
        };
      });
    },
  );

  app.get<{ Params: Params }>(
    `${ws}/sending/activity/records`,
    { ...read, schema: { params: workspaceParams, response: { 200: json(activityRecordsSchema), ...errors } } },
    async (request) => {
      const q = parseQuery(request.query);
      const filter = filterOf(q);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => {
        // A page of records needs only the reporting zone, not the capacity figures.
        const chosen = await reportingTimeZone(tx, access.workspaceId);
        const zone = chosen && isValidTimeZone(chosen) ? chosen : 'UTC';
        const today = reportingDay(zone, Date.now()).date;
        const from = q.from ?? today;
        const to = q.to ?? from;
        const range = dateRange(zone, from, to);
        const page = q.page ?? 1;
        const res = await activityRecords(tx, access.workspaceId, {
          readableMailboxIds: await readableMailboxIds(tx, access.workspaceId, access.userId),
          from: range.start,
          to: range.end,
          status: q.status ?? null,
          filter,
          order: q.status === 'scheduled' || from > today ? 'soonest' : 'newest',
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE,
          times: await followUpTimes(tx, access.workspaceId),
        });
        return {
          total: res.total,
          page,
          pageSize: PAGE_SIZE,
          rows: res.rows.map((r) => ({
            id: r.id,
            at: r.at,
            atEstimated: r.atEstimated,
            mailbox: r.mailbox,
            domain: r.domain,
            campaignId: r.campaignDeleted ? null : r.campaignId,
            campaignName: r.campaignDeleted ? 'Deleted campaign' : r.campaignName,
            campaignDeleted: r.campaignDeleted,
            type: r.type,
            status: r.status,
            statusLabel: (INTENT_STATUS_TEXT as Record<string, string | undefined>)[r.status] ?? r.status,
            reasonText: reasonText(r.reason),
            recipient: r.recipient,
            simulated: r.simulated,
          })),
        };
      });
    },
  );
}
