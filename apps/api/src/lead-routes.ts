import { z } from 'zod';
import {
  API_PREFIX,
  errorBody,
  leadDetail,
  leadFacets,
  leadPage,
  leadQuery,
  doNotContactRequest,
  domainCheckQueued,
  withdrawDoNotContactRequest,
  type LeadDetail,
  type LeadListItem,
} from '@coldoutbox/contracts';
import {
  LEAD_TEXT_FIELDS,
  activityReason,
  preservedNotes,
  type DomainState,
  type MailRoute,
  type Role,
  type SupplierClass,
} from '@coldoutbox/core';
import {
  addManualSuppressions,
  domainSummary,
  enqueueDomainChecks,
  getLeadRow,
  recordActivity,
  withdrawManualSuppression,
  type PgBoss,
  getLeadDetail,
  leadFacets as loadFacets,
  queryLeads,
  type LeadDetailData,
  type LeadFilter,
  type LeadListRow,
  type LeadQuery,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import { toEventView, toHoldView } from './protection-views.ts';
import { domainChecksEnabled, type ApiConfig } from './config.ts';
import type { SessionTools } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema };

export const leadParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, leadId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'leadId'],
} as const;

export const leadNotFound = () => new AppError('lead_not_found', 'This lead does not exist in this workspace.', 404);

/** PostgreSQL text timestamps ("2026-12-19 18:12:45.1+00") as ISO 8601. */
export const isoText = (value: string | null): string | null => (value ? new Date(value).toISOString() : null);

export function displayName(row: {
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
}): string | null {
  return row.full_name ?? ([row.first_name, row.last_name].filter(Boolean).join(' ') || null);
}

export function locationText(row: {
  location: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
}): string | null {
  const parts = [row.city, row.region, row.country].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : row.location;
}

export function listItem(row: LeadListRow): LeadListItem {
  return {
    id: row.id,
    email: row.email,
    name: displayName(row),
    title: row.title,
    company: row.company,
    companyDomain: row.company_domain,
    emailDomain: row.email_domain,
    location: locationText(row),
    country: row.country,
    industry: row.industry,
    category: row.category,
    phone: row.phone,
    linkedinUrl: row.linkedin_url,
    priority: row.priority,
    tags: row.tags ?? [],
    sources: row.sources ?? [],
    supplier:
      row.supplier && row.supplier_class
        ? { label: row.supplier, class: row.supplier_class as SupplierClass, checkedOn: row.supplier_checked_on }
        : null,
    checks: {
      shared: row.is_shared,
      disposable: row.is_disposable,
      companyMatch: row.company_match as LeadListItem['checks']['companyMatch'],
      suppressed: row.suppressed,
      onHold: row.on_hold,
      domain:
        row.domain_state && row.mail_route && row.domain_checked_at
          ? {
              state: row.domain_state as DomainState,
              route: row.mail_route as MailRoute,
              checkedAt: isoText(row.domain_checked_at) ?? '',
            }
          : null,
    },
    prior: {
      state: row.prior_state as LeadListItem['prior']['state'],
      emailsSent: row.prior_emails_sent,
      initialOn: row.prior_initial_on,
      followUp1On: row.prior_follow_up_1_on,
      followUp2On: row.prior_follow_up_2_on,
    },
    stage: row.stage_id && row.stage ? { id: row.stage_id, name: row.stage } : null,
    lists: row.lists ?? [],
    origin: { kind: row.origin_kind, label: row.origin_label, importId: row.origin_import_id },
    campaigns: row.campaigns ?? [],
    archived: row.archived_at !== null,
    archivedAt: isoText(row.archived_at),
    deleted: row.deleted_at !== null,
    deletedAt: isoText(row.deleted_at),
    createdAt: isoText(row.created_at) ?? '',
    updatedAt: isoText(row.updated_at) ?? '',
  };
}

export function detailView(data: LeadDetailData, role: Role | null = null): LeadDetail {
  const { lead } = data;
  const fields = Object.fromEntries(LEAD_TEXT_FIELDS.map((f) => [f, lead[f]])) as LeadDetail['fields'];
  return {
    id: lead.id,
    email: lead.email,
    emailDomain: lead.emailDomain,
    fields,
    priority: lead.priority,
    customFields: lead.customFields,
    tags: data.tags,
    checks: {
      format: 'valid',
      formatCheckedAt: lead.formatCheckedAt.toISOString(),
      shared: lead.isShared,
      disposable: lead.isDisposable,
      disposableList: lead.disposableList,
      companyMatch: lead.companyMatch,
      companyKey: lead.companyKey,
    },
    prior: {
      state: lead.priorState,
      emailsSent: lead.priorEmailsSent,
      initialOn: lead.priorInitialOn,
      followUp1On: lead.priorFollowUp1On,
      followUp2On: lead.priorFollowUp2On,
      lastContactOn: lead.priorLastContactOn,
    },
    suppressed: data.suppressions.some((s) => s.withdrawnAt === null),
    suppressions: data.suppressions.map((s) => ({
      id: s.id,
      reason: s.reason as LeadDetail['suppressions'][number]['reason'],
      note: s.note,
      createdAt: isoText(s.createdAt) ?? '',
      createdBy: s.createdByName,
      withdrawnAt: isoText(s.withdrawnAt),
      withdrawnBy: s.withdrawnByName,
      withdrawnNote: s.withdrawnNote,
    })),
    sources: data.sources.map((s) => ({
      ...s,
      supplierClass: s.supplierClass as SupplierClass,
      addedAt: isoText(s.addedAt) ?? '',
    })),
    stageId: lead.stageId,
    lists: data.lists,
    colleagues: data.colleagues,
    possibleDuplicates: data.possibleDuplicates,
    history: data.history.map((h) => ({ ...h, occurredAt: isoText(h.occurredAt) ?? '' })),
    domain: data.domain
      ? {
          state: data.domain.domainState as DomainState,
          route: data.domain.mailRoute as MailRoute,
          mxHosts: data.domain.mxHosts,
          failure: data.domain.failure,
          method: data.domain.method as 'dns' | 'fixture' | 'none',
          checkedAt: isoText(data.domain.checkedAt) ?? '',
          expiresAt: isoText(data.domain.expiresAt) ?? '',
        }
      : null,
    archived: lead.archivedAt !== null,
    archivedAt: lead.archivedAt ? lead.archivedAt.toISOString() : null,
    deleted: lead.deletedAt !== null,
    deletedAt: lead.deletedAt ? lead.deletedAt.toISOString() : null,
    createdVia: lead.createdVia,
    createdAt: lead.createdAt.toISOString(),
    updatedAt: lead.updatedAt.toISOString(),
    version: lead.version,
    protection: {
      companyGroup: data.companyGroup,
      holds: data.holds.map((h) => toHoldView(h, role)),
      events: data.events.map(toEventView),
    },
    additionalNotes: preservedNotes(lead.notes, data.sources).map(({ text, source }) => ({
      text,
      sourceName: source.sourceName,
      importFileName: source.importFileName,
      addedAt: isoText(source.addedAt) ?? '',
    })),
  };
}

/** A validated filter from the browser, in the database layer's shape. */
export function toLeadQuery(input: z.infer<typeof leadQuery>): LeadQuery {
  return { ...input } as LeadQuery;
}

export function toLeadFilter(input: z.infer<typeof leadQuery>): LeadFilter {
  const { sort: _s, direction: _d, page: _p, pageSize: _ps, ...filter } = input;
  return filter as LeadFilter;
}

export interface LeadRouteDeps {
  tools: SessionTools;
  config: ApiConfig;
  boss: PgBoss;
}

export function registerLeadRoutes(app: ApiApp, deps: LeadRouteDeps): void {
  const { tools, config, boss } = deps;
  const checksOn = domainChecksEnabled(config);

  // A read with a structured filter. POST keeps long filters out of URLs and logs.
  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/query`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 64 * 1024,
      schema: {
        params: workspaceParams,
        body: jsonInput(leadQuery),
        response: { 200: json(leadPage), 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const input = leadQuery.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const page = await queryLeads(tx, access.workspaceId, toLeadQuery(input));
        return {
          rows: page.rows.map(listItem),
          total: page.total,
          page: page.page,
          pageSize: page.pageSize,
          pageCount: Math.max(1, Math.ceil(page.total / page.pageSize)),
        };
      });
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/facets`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(leadFacets), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        // Domains first: each later statement sees at least these checks, so the counts never lag the summary.
        const domains = await domainSummary(tx, access.workspaceId);
        const facets = await loadFacets(tx, access.workspaceId);
        return {
          ...facets,
          imports: facets.imports.map((i) => ({ ...i, createdAt: isoText(i.createdAt) ?? '' })),
          domains: { enabled: checksOn, ...domains, lastCheckedAt: isoText(domains.lastCheckedAt) },
        };
      }),
  );

  app.get<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId`,
    {
      preHandler: tools.requireSession,
      schema: { params: leadParams, response: { 200: json(leadDetail), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const data = await getLeadDetail(tx, access.workspaceId, request.params.leadId);
        if (!data) throw leadNotFound();
        return detailView(data, access.role);
      }),
  );

  // Queue domain checks for every email domain without a current result.
  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/domain-checks`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: { params: workspaceParams, response: { 202: json(domainCheckQueued), 409: errorSchema, ...errors } },
    },
    async (request, reply) => {
      if (!checksOn) {
        throw new AppError(
          'domain_checks_off',
          'Domain checks are turned off on this ColdOutbox server. The operator turns them on with DOMAIN_CHECKS=dns.',
          409,
        );
      }
      const actor = request.auth;
      const result = await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', async (tx, access) => {
        const summary = await domainSummary(tx, access.workspaceId);
        const queued = summary.dueDomains > 0 ? await enqueueDomainChecks(tx, boss, access.workspaceId) : false;
        if (summary.dueDomains > 0) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Member',
            action: 'leads.domain_checks_requested',
            reason: activityReason.domainChecksRequested(summary.dueDomains),
            subjectType: 'leads',
            subjectId: access.workspaceId,
            subjectLabel: 'Domain checks',
            correlationId: request.id,
          });
        }
        return { queued, dueDomains: summary.dueDomains };
      });
      return reply.status(202).send(result);
    },
  );

  // Put one lead's address on the do-not-contact list. Any operator may stop contact.
  app.post<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/do-not-contact`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: leadParams,
        body: jsonInput(doNotContactRequest),
        response: { 200: json(leadDetail), ...errors },
      },
    },
    async (request) => {
      const note =
        doNotContactRequest
          .parse(request.body ?? {})
          .note?.replace(/\s+/g, ' ')
          .trim() || null;
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.suppress', async (tx, access) => {
        const lead = await getLeadRow(tx, access.workspaceId, request.params.leadId);
        if (!lead) throw leadNotFound();
        const added = await addManualSuppressions(tx, {
          workspaceId: access.workspaceId,
          emailHashes: [lead.emailHash],
          note,
          createdBy: access.userId,
        });
        if (added.length > 0) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Member',
            action: 'leads.do_not_contact',
            reason: activityReason.doNotContact(1),
            subjectType: 'lead',
            subjectId: lead.id,
            subjectLabel: 'Lead',
            correlationId: request.id,
          });
        }
        const data = await getLeadDetail(tx, access.workspaceId, lead.id);
        if (!data) throw leadNotFound();
        return detailView(data, access.role);
      });
    },
  );

  // Withdraw a mistaken manual entry (owners only, with a reason). Imported refusals stay.
  app.post<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/do-not-contact/withdraw`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: leadParams,
        body: jsonInput(withdrawDoNotContactRequest),
        response: { 200: json(leadDetail), 409: errorSchema, 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const note = withdrawDoNotContactRequest.parse(request.body).note.replace(/\s+/g, ' ').trim();
      if (note.length < 3) throw new AppError('reason_required', 'Say why this entry was a mistake.', 422);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.unsuppress', async (tx, access) => {
        const lead = await getLeadRow(tx, access.workspaceId, request.params.leadId);
        if (!lead) throw leadNotFound();
        const result = await withdrawManualSuppression(tx, {
          workspaceId: access.workspaceId,
          emailHash: lead.emailHash,
          withdrawnBy: access.userId,
          note,
        });
        if (result === 'not_suppressed') {
          throw new AppError('not_suppressed', 'This address is not on the do-not-contact list.', 409);
        }
        if (result === 'imported_refusal') {
          throw new AppError(
            'imported_refusal',
            'A refusal recorded in an imported file cannot be withdrawn here. It stays on the do-not-contact list.',
            409,
          );
        }
        if (result === 'recipient_request') {
          throw new AppError(
            'recipient_request',
            'The recipient asked to stop contact. Their request cannot be withdrawn and stays on the do-not-contact list.',
            409,
          );
        }
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: actor?.session.displayName ?? 'Owner',
          action: 'lead.do_not_contact_withdrawn',
          reason: activityReason.doNotContactWithdrawn(),
          subjectType: 'lead',
          subjectId: lead.id,
          subjectLabel: 'Lead',
          correlationId: request.id,
        });
        const data = await getLeadDetail(tx, access.workspaceId, lead.id);
        if (!data) throw leadNotFound();
        return detailView(data, access.role);
      });
    },
  );
}
