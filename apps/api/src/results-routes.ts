import { z } from 'zod';
import {
  API_PREFIX,
  contactFilterValue,
  errorBody,
  activityTrendView,
  mailboxActivityView,
  resultContactsPage,
  resultsView,
  type ResultsView,
} from '@coldoutbox/contracts';
import {
  COMPARISON_MINIMUMS,
  OUTCOME_TEXT,
  REPLY_LABEL_TEXT,
  VARIANT_VERDICT_TEXT,
  addDays,
  can,
  compareVariants,
  normalizeSettings,
  rate,
  todayUtc,
} from '@coldoutbox/core';
import {
  getCampaign,
  listCampaigns,
  mailboxActivity,
  activityByDay,
  resultContacts,
  resultsSummary,
  senderMailboxes,
  variantResults,
  type ResultsScope,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import type { SessionTools } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * S07 results (1.55, 1.06, 2.12): campaign results, activity per mailbox and
 * the people behind each number. Read-only. Every count comes from recorded
 * events in this workspace; there are no opens, clicks or pixels to count.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 422: errorSchema };

const query = z.object({
  campaignId: z.uuid().optional(),
  mailboxId: z.uuid().optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  filter: contactFilterValue.optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
});

function parse(raw: unknown) {
  const q = query.safeParse(raw);
  if (!q.success) throw new AppError('invalid_request', 'The filter was not understood.', 422);
  if (q.data.from && q.data.to && q.data.to < q.data.from)
    throw new AppError('invalid_range', 'The end date is before the start date.', 422);
  return q.data;
}

const startOf = (date: string) => `${date}T00:00:00.000Z`;
const endOf = (date: string) => `${addDays(date, 1)}T00:00:00.000Z`;

export function registerResultsRoutes(app: ApiApp, deps: { tools: SessionTools }): void {
  const { tools } = deps;
  const base = `${API_PREFIX}/workspaces/:workspaceId/results`;

  app.get<{ Params: { workspaceId: string } }>(
    base,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(resultsView), ...errors } },
    },
    async (request) => {
      const q = parse(request.query);
      return tools.inWorkspace(
        request,
        request.params.workspaceId,
        'results.view',
        async (tx, access): Promise<ResultsView> => {
          const campaign = q.campaignId ? await getCampaign(tx, access.workspaceId, q.campaignId) : null;
          if (q.campaignId && !campaign)
            throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
          const seeMailboxes = can(access.role, 'sending.view') || can(access.role, 'mailboxes.view');
          const scope: ResultsScope = {
            workspaceId: access.workspaceId,
            campaignId: campaign?.id ?? null,
            mailboxId: seeMailboxes ? (q.mailboxId ?? null) : null,
            from: q.from ? startOf(q.from) : null,
            to: q.to ? endOf(q.to) : null,
          };
          const s = await resultsSummary(tx, scope);
          let variants: ResultsView['variants'] = null;
          const settings = campaign ? normalizeSettings(campaign.settings) : null;
          if (campaign && settings?.experiment) {
            const e = settings.experiment;
            const rows = await variantResults(tx, { ...scope, campaignId: campaign.id }, e.id, e.observationDays);
            const [a, b] = rows;
            const cmp = compareVariants(
              { people: a?.closed ?? 0, replies: a?.repliedInWindow ?? 0 },
              { people: b?.closed ?? 0, replies: b?.repliedInWindow ?? 0 },
            );
            variants = {
              experimentName: e.name || 'A/B test',
              observationDays: e.observationDays,
              variants: rows.map((r) => ({
                variant: r.variant,
                accepted: r.accepted,
                closed: r.closed,
                repliedInWindow: r.repliedInWindow,
                positiveInWindow: r.positiveInWindow,
                replyRate: rate(r.repliedInWindow, r.closed),
                positiveRate: rate(r.positiveInWindow, r.closed),
              })),
              verdict: cmp.verdict,
              verdictText: VARIANT_VERDICT_TEXT[cmp.verdict],
              minimumPerVariant: COMPARISON_MINIMUMS.perVariant,
            };
          }
          const stepTotal = s.steps.reduce(
            (n, x) => n + x.upcoming + x.held + x.submitting + x.accepted + x.uncertain + x.refused + x.cancelled,
            0,
          );
          const planned = s.steps.reduce((n, x) => n + x.planned, 0);
          const notes: string[] = [];
          if (stepTotal !== planned) notes.push('Some messages are in a state not shown in the table.');
          if (s.replied > s.acceptedInitial) notes.push('More replies than accepted initial emails: check the data.');
          if (s.contacted > s.peopleInScope) notes.push('More people contacted than in scope: check the data.');
          if (s.acceptedInitial === 0)
            notes.push('No initial email has been accepted by a provider yet, so rates show No data.');
          const campaigns = (await listCampaigns(tx, access.workspaceId, false))
            .concat(await listCampaigns(tx, access.workspaceId, true))
            .map((c) => ({ id: c.id, name: c.name, runState: c.runState }));
          const mailboxes = seeMailboxes
            ? (await senderMailboxes(tx, access.workspaceId)).map((m) => ({ id: m.id, email: m.email }))
            : [];
          return {
            generatedAt: new Date().toISOString(),
            scope: {
              campaignId: campaign?.id ?? null,
              campaignName: campaign?.name ?? null,
              mailboxId: scope.mailboxId,
              from: q.from ?? null,
              to: q.to ?? null,
            },
            campaigns,
            mailboxes,
            people: {
              audience: s.audience,
              inScope: s.peopleInScope,
              uniqueContacted: s.uniqueContacted,
              contacted: s.contacted,
              acceptedInitial: s.acceptedInitial,
              replied: s.replied,
              positive: s.positive,
              bounced: s.bounced,
              automatic: s.automatic,
              optedOut: s.optedOut,
            },
            rates: { reply: rate(s.replied, s.acceptedInitial), positive: rate(s.positive, s.acceptedInitial) },
            steps: s.steps,
            labels: s.labels.map((l) => ({
              label: l.label,
              text: (REPLY_LABEL_TEXT as Record<string, { label: string } | undefined>)[l.label]?.label ?? l.label,
              people: l.people,
            })),
            outcomes: s.outcomes.map((o) => ({
              outcome: o.outcome,
              text: (OUTCOME_TEXT as Record<string, string | undefined>)[o.outcome] ?? o.outcome,
              people: o.people,
            })),
            variants,
            reconciliation: {
              sendRecords: s.sendRecords,
              attempts: s.attempts,
              stepTotal,
              consistent: notes.filter((x) => x.includes('check the data') || x.includes('not shown')).length === 0,
              notes,
            },
            firstSubmittedAt: s.firstSubmittedAt,
            lastSubmittedAt: s.lastSubmittedAt,
            can: { contacts: can(access.role, 'leads.view'), mailboxes: seeMailboxes },
          };
        },
      );
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${base}/mailboxes`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(mailboxActivityView), ...errors } },
    },
    async (request) => {
      const q = parse(request.query);
      const to = q.to ?? todayUtc();
      const from = q.from ?? addDays(to, -29);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => ({
        from,
        to,
        mailboxes: await mailboxActivity(tx, {
          workspaceId: access.workspaceId,
          from: startOf(from),
          to: endOf(to),
          mailboxId: q.mailboxId ?? null,
        }),
      }));
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${base}/trend`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(activityTrendView), ...errors } },
    },
    async (request) => {
      const q = parse(request.query);
      const to = q.to ?? todayUtc();
      const from = q.from ?? addDays(to, -29);
      return tools.inWorkspace(request, request.params.workspaceId, 'sending.view', async (tx, access) => ({
        from,
        to,
        days: await activityByDay(tx, {
          workspaceId: access.workspaceId,
          from: startOf(from),
          to: endOf(to),
          mailboxId: q.mailboxId ?? null,
        }),
      }));
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${base}/contacts`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(resultContactsPage), ...errors } },
    },
    async (request) => {
      const q = parse(request.query);
      const page = q.page ?? 1;
      const pageSize = 50;
      return tools.inWorkspace(request, request.params.workspaceId, 'results.view', async (tx, access) => {
        if (!can(access.role, 'leads.view'))
          throw new AppError('permission_denied', 'Your role can see results but not the people behind them.', 403);
        if (q.campaignId && !(await getCampaign(tx, access.workspaceId, q.campaignId)))
          throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
        const out = await resultContacts(
          tx,
          {
            workspaceId: access.workspaceId,
            campaignId: q.campaignId ?? null,
            mailboxId: q.mailboxId ?? null,
            from: q.from ? startOf(q.from) : null,
            to: q.to ? endOf(q.to) : null,
          },
          q.filter ?? 'all',
          page,
          pageSize,
        );
        return { ...out, page, pageSize, pageCount: Math.max(1, Math.ceil(out.total / pageSize)) };
      });
    },
  );
}
