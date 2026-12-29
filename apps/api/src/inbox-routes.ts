import { z } from 'zod';
import {
  API_PREFIX,
  conversationDetail,
  conversationPage,
  errorBody,
  inboxSenderList,
  leadConversations,
  matchReviewList,
  resolveReviewRequest,
  type ConversationDetail,
  type ConversationPage,
  type ConversationSummary,
} from '@coldoutbox/contracts';
import { activityReason, addressKey, previewOf, sealingContext, subjectKey } from '@coldoutbox/core';
import {
  dismissHash,
  dismissReview,
  findOpenReview,
  getConversation,
  inboxCounts,
  inboxSenders,
  linkReview,
  listConversations,
  listMailboxOverview,
  listReviews,
  readableMailboxIds,
  recordActivity,
  type ConversationSummaryRow,
} from '@coldoutbox/db';
import { AppError, type Keyring } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import type { SessionTools } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);

export interface InboxRouteDeps {
  tools: SessionTools;
  keyring: Keyring | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Opaque page cursor: the last conversation's time and ID. */
export function encodeCursor(row: { lastMessageAt: Date; id: string }): string {
  return Buffer.from(`${row.lastMessageAt.toISOString()}|${row.id}`, 'utf8').toString('base64url');
}

export function decodeCursor(raw: string | undefined): { lastMessageAt: string; id: string } | null {
  if (!raw) return null;
  const [at, id] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  if (!at || !id || !UUID.test(id) || !Number.isFinite(Date.parse(at))) {
    throw new AppError('invalid_cursor', 'This page link is no longer valid. Start from the first page.', 422);
  }
  return { lastMessageAt: at, id };
}

const notFound = () =>
  new AppError('conversation_not_found', 'This conversation does not exist, or you cannot read its mailbox.', 404);

export function registerInboxRoutes(app: ApiApp, deps: InboxRouteDeps): void {
  const { tools, keyring } = deps;
  const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 422: errorSchema };

  /** Open a sealed body. A body sealed under a key this server no longer has is reported, not guessed. */
  const open = (
    workspaceId: string,
    mailboxId: string,
    providerMessageId: string,
    keyId: string | null,
    sealed: Buffer | null,
  ): string | null => {
    if (!sealed || !keyId || !keyring) return null;
    try {
      return keyring.openText(sealed, sealingContext.body(workspaceId, mailboxId, providerMessageId));
    } catch {
      return null;
    }
  };

  const toSummary = (workspaceId: string, row: ConversationSummaryRow): ConversationSummary => {
    const body =
      row.lastProviderMessageId === null
        ? null
        : open(workspaceId, row.mailboxId, row.lastProviderMessageId, row.lastBodyKeyId, row.lastBodySealed);
    return {
      id: row.id,
      mailbox: {
        id: row.mailboxId,
        email: row.mailboxEmail,
        provider: row.provider as ConversationSummary['mailbox']['provider'],
        status: row.mailboxStatus as ConversationSummary['mailbox']['status'],
      },
      subject: row.subject,
      participants: row.participants,
      messageCount: row.messageCount,
      unreadCount: row.unreadCount,
      lastMessageAt: row.lastMessageAt.toISOString(),
      lastInboundAt: row.lastInboundAt ? row.lastInboundAt.toISOString() : null,
      lastFrom: row.lastFromAddress ? { address: row.lastFromAddress, name: row.lastFromName } : null,
      lastDirection: row.lastDirection as ConversationSummary['lastDirection'],
      preview: body === null ? null : previewOf(body),
      leads: row.leads,
    };
  };

  app.get<{
    Params: { workspaceId: string };
    Querystring: {
      mailbox?: string;
      domain?: string;
      sender?: string;
      q?: string;
      unread?: string;
      lead?: string;
      warmup?: string;
      cursor?: string;
      limit?: string;
    };
  }>(
    `${API_PREFIX}/workspaces/:workspaceId/inbox/conversations`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        querystring: {
          type: 'object',
          properties: {
            mailbox: { type: 'string', format: 'uuid' },
            domain: { type: 'string', maxLength: 253 },
            sender: { type: 'string', maxLength: 320 },
            q: { type: 'string', maxLength: 200 },
            unread: { type: 'string', enum: ['1', '0'] },
            lead: { type: 'string', format: 'uuid' },
            warmup: { type: 'string', enum: ['1', '0'] },
            cursor: { type: 'string', maxLength: 200 },
            limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' },
          },
          additionalProperties: false,
        },
        response: { 200: json(conversationPage), ...errors },
      },
    },
    async (request): Promise<ConversationPage> =>
      tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', async (tx, access) => {
        const q = request.query;
        const limit = q.limit ? Number(q.limit) : 30;
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        const sender = q.sender ? addressKey(q.sender) : null;
        const search = q.q?.trim() ? q.q.trim() : null;
        const rows = await listConversations(tx, {
          workspaceId: access.workspaceId,
          readable,
          mailboxId: q.mailbox ?? null,
          domain: q.domain ?? null,
          // An unusable address matches nobody (no stored participant is a bare @).
          sender: q.sender ? (sender ?? '@') : null,
          search,
          unreadOnly: q.unread === '1',
          leadId: q.lead ?? null,
          warmup: q.warmup === '1',
          cursor: decodeCursor(q.cursor),
          limit: limit + 1,
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        const mailboxes = await listMailboxOverview(tx, access.workspaceId);
        const readableSet = new Set(readable);
        return {
          conversations: page.map((r) => toSummary(access.workspaceId, r)),
          nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
          counts: await inboxCounts(tx, access.workspaceId, readable, q.warmup === '1'),
          readableMailboxes: mailboxes
            .filter((m) => readableSet.has(m.id))
            .map((m) => ({
              id: m.id,
              email: m.email,
              domain: m.domain,
              provider: m.provider,
              status: m.status,
              coverage: m.coverage as 'none' | 'partial' | 'complete',
              lastSuccessAt: m.lastSuccessAt ? m.lastSuccessAt.toISOString() : null,
            })),
          hiddenMailboxes: mailboxes.filter((m) => !readableSet.has(m.id)).length,
        };
      }),
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/inbox/senders`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(inboxSenderList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        return { senders: await inboxSenders(tx, access.workspaceId, readable) };
      }),
  );

  app.get<{ Params: { workspaceId: string; conversationId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/inbox/conversations/:conversationId`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string', format: 'uuid' },
            conversationId: { type: 'string', format: 'uuid' },
          },
          required: ['workspaceId', 'conversationId'],
        },
        response: { 200: json(conversationDetail), ...errors },
      },
    },
    async (request): Promise<ConversationDetail> =>
      tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        const detail = await getConversation(tx, access.workspaceId, readable, request.params.conversationId);
        if (!detail) throw notFound();
        const mailboxId = detail.summary.mailboxId;
        return {
          conversation: toSummary(access.workspaceId, detail.summary),
          olderHidden: Math.max(0, detail.summary.messageCount - detail.messages.filter((m) => !m.removed).length),
          messages: detail.messages.map((m) => {
            const body =
              m.bodyState === 'stored'
                ? open(access.workspaceId, mailboxId, m.providerMessageId, m.bodyKeyId, m.bodySealed)
                : null;
            return {
              id: m.id,
              direction: m.direction,
              from: m.fromAddress ? { address: m.fromAddress, name: m.fromName } : null,
              to: m.to,
              cc: m.cc,
              subject: m.subject,
              sentAt: m.sentAt ? m.sentAt.toISOString() : null,
              receivedAt: m.receivedAt.toISOString(),
              unread: m.unread,
              folder: m.folder,
              body,
              bodyState: m.bodyState === 'stored' && body === null ? 'unreadable' : m.bodyState,
              bodyTruncated: m.bodyTruncated,
              removed: m.removed,
              autoKind: m.autoKind,
            };
          }),
        };
      }),
  );

  // Possible matches held for review (subject only, never matched automatically).
  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/inbox/reviews`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(matchReviewList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        const reviews = await listReviews(tx, access.workspaceId, readable);
        return {
          reviews: reviews.map((r) => ({
            id: r.id,
            mailbox: { id: r.mailboxId, email: r.mailboxEmail },
            from: r.fromAddress ? { address: r.fromAddress, name: r.fromName } : null,
            subject: r.subject,
            receivedAt: r.receivedAt.toISOString(),
            candidate: {
              conversationId: r.candidateConversationId,
              subject: r.candidateSubject,
              leads: r.candidateLeads,
            },
          })),
        };
      }),
  );

  app.post<{ Params: { workspaceId: string; reviewId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/inbox/reviews/:reviewId`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: {
          type: 'object',
          properties: { workspaceId: { type: 'string', format: 'uuid' }, reviewId: { type: 'string', format: 'uuid' } },
          required: ['workspaceId', 'reviewId'],
        },
        body: jsonInput(resolveReviewRequest),
        response: { 204: { type: 'null' }, ...errors },
      },
    },
    async (request, reply) => {
      const { decision } = resolveReviewRequest.parse(request.body);
      await tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        const review = await findOpenReview(tx, access.workspaceId, readable, request.params.reviewId);
        if (!review) throw new AppError('review_not_found', 'This possible match was already handled.', 404);
        let subjectId = review.candidateConversationId;
        if (decision === 'link') {
          subjectId = await linkReview(tx, access.workspaceId, review, access.userId, subjectKey(review.subject));
        } else {
          await dismissReview(tx, access.workspaceId, review, dismissHash(review.mailboxId, review.providerMessageId));
        }
        await recordActivity(tx, {
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          actorName: request.auth?.session.displayName ?? 'Member',
          action: decision === 'link' ? 'conversation.match_linked' : 'conversation.match_dismissed',
          reason: decision === 'link' ? activityReason.matchLinked() : activityReason.matchDismissed(),
          subjectType: 'conversation',
          subjectId,
          subjectLabel: 'Possible match',
          correlationId: request.id,
        });
      });
      return reply.status(204).send();
    },
  );

  // Previous conversations on a lead's profile (1.30), from mailboxes the person may read.
  app.get<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/conversations`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: {
          type: 'object',
          properties: { workspaceId: { type: 'string', format: 'uuid' }, leadId: { type: 'string', format: 'uuid' } },
          required: ['workspaceId', 'leadId'],
        },
        response: { 200: json(leadConversations), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', async (tx, access) => {
        const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
        const rows = await listConversations(tx, {
          workspaceId: access.workspaceId,
          readable,
          leadId: request.params.leadId,
          limit: 50,
        });
        return { conversations: rows.map((r) => toSummary(access.workspaceId, r)), noAccess: readable.length === 0 };
      }),
  );
}
