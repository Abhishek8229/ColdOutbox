import { z } from 'zod';
import {
  API_PREFIX,
  addDoNotContactRequest,
  addressCheckRequest,
  addressCheckResponse,
  companyDetail,
  companyHoldRequest,
  companyPage,
  confirmOptOutRequest,
  errorBody,
  holdView,
  leadDetail,
  protectionOverview,
  releaseHoldRequest,
  suppressionPage,
  type AddressCheckResponse,
  type SuppressionReasonValue,
} from '@coldoutbox/contracts';
import {
  HOLD_SCOPE_LABELS,
  HOLD_TEXT,
  activityReason,
  can,
  canRelease,
  cleanNote,
  parseEmail,
  todayUtc,
} from '@coldoutbox/core';
import {
  activeSuppression,
  companyHeld,
  addSuppression,
  companyExists,
  confirmOptOut,
  emailHash,
  getCompany,
  getHold,
  getLeadDetail,
  getLeadRow,
  leadByHash,
  listCompanies,
  listHolds,
  listRecipientEvents,
  listSuppressions,
  placeHold,
  readableMailboxIds,
  recordActivity,
  releaseHold,
  suppressionCounts,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import { detailView, leadNotFound, leadParams } from './lead-routes.ts';
import { toEventView, toHoldView } from './protection-views.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema };

const holdParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, holdId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'holdId'],
} as const;

const suppressionQuery = z.object({
  state: z.enum(['active', 'withdrawn']).optional(),
  reason: z.enum(['manual', 'imported_refusal', 'recipient_request', 'delivery_failure']).optional(),
  q: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
});

const companyQuery = z.object({
  q: z.string().max(200).optional(),
  held: z.enum(['1']).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  pageSize: z.coerce.number().int().min(10).max(100).optional(),
});

const companyKeyQuery = z.object({ key: z.string().min(1).max(260) });
const companyHoldBody = companyHoldRequest.extend({ key: z.string().min(1).max(260) });

const PAGE_SIZE = 50;

const iso = (value: string | null): string | null => (value ? new Date(value).toISOString() : null);

const noteRequired = (value: string | undefined) => {
  const note = cleanNote(value);
  if (!note || note.length < 3) throw new AppError('reason_required', 'Say why, in a few words.', 422);
  return note;
};

const holdNotFound = () => new AppError('hold_not_found', 'This hold does not exist in this workspace.', 404);

async function readableFor(tx: Transaction, access: WorkspaceAccess): Promise<string[]> {
  return can(access.role, 'inbox.read') ? readableMailboxIds(tx, access.workspaceId, access.userId) : [];
}

export function registerProtectionRoutes(app: ApiApp, deps: { tools: SessionTools }): void {
  const { tools } = deps;

  // Holds on recipients and companies, the do-not-contact counts and recent recipient history.
  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/protection`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(protectionOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const today = todayUtc();
        const active = await listHolds(tx, access.workspaceId, {
          scopes: ['lead', 'company'],
          active: true,
          limit: 300,
        });
        const released = await listHolds(tx, access.workspaceId, {
          scopes: ['lead', 'company'],
          active: false,
          limit: 50,
        });
        return {
          doNotContact: await suppressionCounts(tx, access.workspaceId),
          holds: [...active, ...released].map((h) => toHoldView(h, access.role, today)),
          events: (await listRecipientEvents(tx, access.workspaceId, { limit: 50 })).map(toEventView),
        };
      }),
  );

  app.get<{ Params: { workspaceId: string }; Querystring: Record<string, string> }>(
    `${API_PREFIX}/workspaces/:workspaceId/do-not-contact`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(suppressionPage), 422: errorSchema, ...errors } },
    },
    async (request) => {
      const parsed = suppressionQuery.safeParse(request.query);
      if (!parsed.success) throw new AppError('invalid_request', 'The list filter was not understood.', 422);
      const q = parsed.data;
      const page = q.page ?? 1;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const result = await listSuppressions(tx, access.workspaceId, {
          active: q.state !== 'withdrawn',
          ...(q.reason ? { reasons: [q.reason] } : {}),
          ...(q.q ? { search: q.q } : {}),
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE,
        });
        return {
          rows: result.rows.map((r) => ({
            ...r,
            reason: r.reason as SuppressionReasonValue,
            createdAt: iso(r.createdAt) ?? '',
            createdBy: r.createdByName,
            withdrawnAt: iso(r.withdrawnAt),
            withdrawnBy: r.withdrawnByName,
          })),
          total: result.total,
          page,
          pageSize: PAGE_SIZE,
          pageCount: Math.max(1, Math.ceil(result.total / PAGE_SIZE)),
        };
      });
    },
  );

  const checkAddress = async (
    tx: Transaction,
    workspaceId: string,
    raw: string,
  ): Promise<AddressCheckResponse & { hash: string | null }> => {
    const parsed = parseEmail(raw);
    if (!parsed.ok)
      return { valid: false, blocked: false, reason: null, since: null, lead: null, activeHolds: 0, hash: null };
    const hash = emailHash(workspaceId, parsed.key);
    const entry = await activeSuppression(tx, workspaceId, hash);
    const holds = await listHolds(tx, workspaceId, {
      targets: [{ scope: 'lead', keys: [hash] }],
      active: true,
      limit: 20,
    });
    return {
      valid: true,
      blocked: entry !== null,
      reason: (entry?.reason as SuppressionReasonValue | undefined) ?? null,
      since: iso(entry?.createdAt ?? null),
      lead: await leadByHash(tx, workspaceId, hash),
      activeHolds: holds.length + ((await companyHeld(tx, workspaceId, hash, parsed.key)) ? 1 : 0),
      hash,
    };
  };

  // Check an address against the list. POST keeps addresses out of URLs and logs.
  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/do-not-contact/check`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(addressCheckRequest),
        response: { 200: json(addressCheckResponse), ...errors },
      },
    },
    async (request) => {
      const { email } = addressCheckRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const { hash: _hash, ...result } = await checkAddress(tx, access.workspaceId, email);
        return result;
      });
    },
  );

  // Add any address to the list, lead or not, so a later import is blocked from the start (1.14).
  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/do-not-contact`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(addDoNotContactRequest),
        response: { 200: json(addressCheckResponse), 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const input = addDoNotContactRequest.parse(request.body);
      const note = cleanNote(input.note);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.suppress', async (tx, access) => {
        const before = await checkAddress(tx, access.workspaceId, input.email);
        if (!before.valid || !before.hash)
          throw new AppError('invalid_email', 'Enter a complete email address, such as name@example.com.', 422);
        let added: boolean;
        if (input.reason === 'recipient_request') {
          added = (
            await confirmOptOut(tx, {
              workspaceId: access.workspaceId,
              emailHash: before.hash,
              userId: access.userId,
              note,
            })
          ).added;
        } else {
          added = await addSuppression(tx, {
            workspaceId: access.workspaceId,
            emailHash: before.hash,
            reason: 'manual',
            note,
            createdBy: access.userId,
          });
        }
        if (added) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Member',
            action: input.reason === 'recipient_request' ? 'lead.opt_out_confirmed' : 'leads.do_not_contact',
            reason:
              input.reason === 'recipient_request' ? activityReason.optOutConfirmed() : activityReason.doNotContact(1),
            subjectType: before.lead ? 'lead' : 'leads',
            subjectId: before.lead?.id ?? access.workspaceId,
            subjectLabel: before.lead ? 'Lead' : 'Do-not-contact list',
            correlationId: request.id,
          });
        }
        const { hash: _hash, ...after } = await checkAddress(tx, access.workspaceId, input.email);
        return { ...after, added };
      });
    },
  );

  // Release a hold, with a reason. Sending holds need an owner; recipient and company holds an operator.
  app.post<{ Params: { workspaceId: string; holdId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/holds/:holdId/release`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: holdParams,
        body: jsonInput(releaseHoldRequest),
        response: { 200: json(holdView), 409: errorSchema, 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const note = noteRequired(releaseHoldRequest.parse(request.body).note);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'workspace.view', async (tx, access) => {
        const hold = await getHold(tx, access.workspaceId, request.params.holdId);
        if (!hold || (!can(access.role, 'leads.view') && hold.scope !== 'mailbox' && hold.scope !== 'domain'))
          throw holdNotFound();
        if (!canRelease(access.role, hold.scope, hold.reason))
          throw new AppError(
            'permission_denied',
            hold.scope === 'mailbox' || hold.scope === 'domain'
              ? 'Only an owner can release a hold on a sending mailbox or domain.'
              : 'Your role in this workspace does not allow this.',
            403,
          );
        const result = await releaseHold(tx, {
          workspaceId: access.workspaceId,
          holdId: hold.id,
          userId: access.userId,
          note,
        });
        if (result.kind === 'not_found') throw holdNotFound();
        if (result.kind === 'already_released')
          throw new AppError('already_released', 'Someone already released this hold.', 409);
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: actor?.session.displayName ?? 'Member',
          action: 'hold.released',
          reason: activityReason.holdReleased(HOLD_SCOPE_LABELS[hold.scope], HOLD_TEXT[hold.reason].label),
          subjectType: hold.scope === 'lead' && hold.lead ? 'lead' : 'hold',
          subjectId: hold.scope === 'lead' && hold.lead ? hold.lead.id : hold.id,
          subjectLabel: hold.scope === 'lead' ? 'Lead' : HOLD_SCOPE_LABELS[hold.scope],
          correlationId: request.id,
        });
        return toHoldView(result.hold, access.role);
      });
    },
  );

  // The recipient asked to stop (1.14): block the address for good and close a pending review.
  app.post<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/opt-out`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: leadParams,
        body: jsonInput(confirmOptOutRequest),
        response: { 200: json(leadDetail), ...errors },
      },
    },
    async (request) => {
      const note = cleanNote(confirmOptOutRequest.parse(request.body ?? {}).note);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.suppress', async (tx, access) => {
        const lead = await getLeadRow(tx, access.workspaceId, request.params.leadId);
        if (!lead) throw leadNotFound();
        const result = await confirmOptOut(tx, {
          workspaceId: access.workspaceId,
          emailHash: lead.emailHash,
          userId: access.userId,
          note,
        });
        if (result.added || result.released > 0) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Member',
            action: 'lead.opt_out_confirmed',
            reason: activityReason.optOutConfirmed(),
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

  // Hold one person by hand, with a reason.
  app.post<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/holds`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: leadParams,
        body: jsonInput(companyHoldRequest),
        response: { 200: json(leadDetail), 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const note = noteRequired(companyHoldRequest.parse(request.body).note);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'holds.manage', async (tx, access) => {
        const lead = await getLeadRow(tx, access.workspaceId, request.params.leadId);
        if (!lead) throw leadNotFound();
        const placed = await placeHold(tx, {
          workspaceId: access.workspaceId,
          scope: 'lead',
          targetKey: lead.emailHash,
          reason: 'manual',
          source: 'person',
          note,
          createdBy: access.userId,
        });
        if (placed.created) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Member',
            action: 'hold.created',
            reason: activityReason.holdCreated(HOLD_SCOPE_LABELS.lead, HOLD_TEXT.manual.label),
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

  // Company profiles (1.31).
  app.get<{ Params: { workspaceId: string }; Querystring: Record<string, string> }>(
    `${API_PREFIX}/workspaces/:workspaceId/companies`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(companyPage), 422: errorSchema, ...errors } },
    },
    async (request) => {
      const parsed = companyQuery.safeParse(request.query);
      if (!parsed.success) throw new AppError('invalid_request', 'The company filter was not understood.', 422);
      const q = parsed.data;
      const page = q.page ?? 1;
      const pageSize = q.pageSize ?? 50;
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const readable = await readableFor(tx, access);
        const result = await listCompanies(tx, access.workspaceId, readable, {
          ...(q.q ? { search: q.q } : {}),
          held: q.held === '1',
          page,
          pageSize,
        });
        return {
          ...result,
          page,
          pageSize,
          pageCount: Math.max(1, Math.ceil(result.total / pageSize)),
          noMailAccess: readable.length === 0,
        };
      });
    },
  );

  const companyView = async (tx: Transaction, access: WorkspaceAccess, key: string) => {
    const readable = await readableFor(tx, access);
    const company = await getCompany(tx, access.workspaceId, key, readable);
    if (!company) throw new AppError('company_not_found', 'No lead in this workspace belongs to this company.', 404);
    const today = todayUtc();
    return {
      key: company.key,
      name: company.name,
      domain: company.domain,
      contacts: company.contacts.map(({ emailHash: _h, ...c }) => ({ ...c, lastMessageAt: iso(c.lastMessageAt) })),
      conversations: company.conversations.map((c) => ({ ...c, lastMessageAt: iso(c.lastMessageAt) })),
      noMailAccess: readable.length === 0,
      holds: company.holds.map((h) => toHoldView(h, access.role, today)),
      events: company.events.map(toEventView),
      canHold: can(access.role, 'holds.manage'),
    };
  };

  app.get<{ Params: { workspaceId: string }; Querystring: Record<string, string> }>(
    `${API_PREFIX}/workspaces/:workspaceId/company`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(companyDetail), 422: errorSchema, ...errors } },
    },
    async (request) => {
      const parsed = companyKeyQuery.safeParse(request.query);
      if (!parsed.success) throw new AppError('invalid_request', 'Choose a company from the list.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'leads.view', (tx, access) =>
        companyView(tx, access, parsed.data.key),
      );
    },
  );

  // Put a whole company on hold, for example while a conversation with one person there is open.
  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/company/holds`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(companyHoldBody),
        response: { 200: json(companyDetail), 422: errorSchema, ...errors },
      },
    },
    async (request) => {
      const input = companyHoldBody.parse(request.body);
      const note = noteRequired(input.note);
      const actor = request.auth;
      return tools.inWorkspace(request, request.params.workspaceId, 'holds.manage', async (tx, access) => {
        if (!(await companyExists(tx, access.workspaceId, input.key)))
          throw new AppError('company_not_found', 'No lead in this workspace belongs to this company.', 404);
        const placed = await placeHold(tx, {
          workspaceId: access.workspaceId,
          scope: 'company',
          targetKey: input.key,
          reason: 'manual',
          source: 'person',
          note,
          createdBy: access.userId,
        });
        if (placed.created) {
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor?.session.displayName ?? 'Member',
            action: 'hold.created',
            reason: activityReason.holdCreated(HOLD_SCOPE_LABELS.company, HOLD_TEXT.manual.label),
            subjectType: 'company',
            subjectId: placed.id,
            subjectLabel: (input.key.startsWith('name:') ? input.key.slice(5) : input.key).slice(0, 200),
            correlationId: request.id,
          });
        }
        return companyView(tx, access, input.key);
      });
    },
  );
}
