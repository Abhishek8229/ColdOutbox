import { z } from 'zod';
import {
  API_PREFIX,
  errorBody,
  leadDetail,
  leadFacets,
  leadPage,
  leadQuery,
  type LeadDetail,
  type LeadListItem,
} from '@coldoutbox/contracts';
import { LEAD_TEXT_FIELDS, type SupplierClass } from '@coldoutbox/core';
import {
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
      row.supplier && row.supplier_class ? { label: row.supplier, class: row.supplier_class as SupplierClass } : null,
    checks: {
      shared: row.is_shared,
      disposable: row.is_disposable,
      companyMatch: row.company_match as LeadListItem['checks']['companyMatch'],
      suppressed: row.suppressed,
    },
    prior: {
      state: row.prior_state as LeadListItem['prior']['state'],
      emailsSent: row.prior_emails_sent,
      initialOn: row.prior_initial_on,
      followUp1On: row.prior_follow_up_1_on,
      followUp2On: row.prior_follow_up_2_on,
    },
    archived: row.archived_at !== null,
    createdAt: isoText(row.created_at) ?? '',
    updatedAt: isoText(row.updated_at) ?? '',
  };
}

export function detailView(data: LeadDetailData): LeadDetail {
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
      reason: s.reason as 'manual' | 'imported_refusal',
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
    colleagues: data.colleagues,
    possibleDuplicates: data.possibleDuplicates,
    history: data.history.map((h) => ({ ...h, occurredAt: isoText(h.occurredAt) ?? '' })),
    archived: lead.archivedAt !== null,
    archivedAt: lead.archivedAt ? lead.archivedAt.toISOString() : null,
    createdVia: lead.createdVia,
    createdAt: lead.createdAt.toISOString(),
    updatedAt: lead.updatedAt.toISOString(),
    version: lead.version,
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
}

export function registerLeadRoutes(app: ApiApp, deps: LeadRouteDeps): void {
  const { tools } = deps;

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
        const facets = await loadFacets(tx, access.workspaceId);
        return { ...facets, imports: facets.imports.map((i) => ({ ...i, createdAt: isoText(i.createdAt) ?? '' })) };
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
        return detailView(data);
      }),
  );
}
