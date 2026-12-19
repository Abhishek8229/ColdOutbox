import type { ApiApp } from './app.ts';
import { z } from 'zod';
import {
  API_PREFIX,
  activityPage,
  renameWorkspaceRequest,
  errorBody,
  memberList,
  workspaceDetail,
  type ActivityPage,
  type WorkspaceDetail,
} from '@coldoutbox/contracts';
import {
  ACTIVITY_LABELS,
  WORKSPACE_NAME_MESSAGES,
  activityReason,
  checkWorkspaceName,
  type ActivitySubject,
  permissionsFor,
  type Role,
} from '@coldoutbox/core';
import {
  getWorkspaceSummary,
  listActivity,
  listMembers,
  recordActivity,
  renameWorkspace,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import { workspaceNotFound, type SessionTools } from './session.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);

export const workspaceParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId'],
} as const;

export interface WorkspaceRouteDeps {
  tools: SessionTools;
}

/** Workspace reads. Every handler rechecks membership and role in the same transaction as its query. */
async function workspaceView(tx: Transaction, workspaceId: string, role: Role): Promise<WorkspaceDetail> {
  const summary = await getWorkspaceSummary(tx, workspaceId);
  if (!summary) throw workspaceNotFound();
  return {
    id: summary.id,
    name: summary.name,
    createdAt: summary.createdAt.toISOString(),
    memberCount: summary.memberCount,
    role,
    permissions: permissionsFor(role),
  };
}

export function registerWorkspaceRoutes(app: ApiApp, deps: WorkspaceRouteDeps): void {
  const { tools } = deps;
  const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema };

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(workspaceDetail), ...errors } },
    },
    async (request): Promise<WorkspaceDetail> =>
      tools.inWorkspace(request, request.params.workspaceId, 'workspace.view', (tx, access) =>
        workspaceView(tx, access.workspaceId, access.role),
      ),
  );

  // Rename (owners only). Recorded in the history with the old and new name.
  app.patch<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(renameWorkspaceRequest),
        response: { 200: json(workspaceDetail), 422: errorSchema, ...errors },
      },
    },
    async (request): Promise<WorkspaceDetail> => {
      const checked = checkWorkspaceName(renameWorkspaceRequest.parse(request.body).name);
      if (!checked.ok) {
        throw new AppError('invalid_workspace_name', WORKSPACE_NAME_MESSAGES[checked.problem], 422);
      }
      const auth = request.auth;
      return tools.inWorkspace(
        request,
        request.params.workspaceId,
        'workspace.rename',
        async (tx, access) => {
          const before = await getWorkspaceSummary(tx, access.workspaceId);
          if (!before) throw workspaceNotFound();
          if (before.name !== checked.name) {
            await renameWorkspace(tx, access.workspaceId, checked.name);
            await recordActivity(tx, {
              workspaceId: access.workspaceId,
              actorUserId: access.userId,
              actorName: auth?.session.displayName ?? 'Owner',
              action: 'workspace.renamed',
              reason: activityReason.renamed(before.name, checked.name),
              subjectType: 'workspace',
              subjectId: access.workspaceId,
              subjectLabel: checked.name,
              correlationId: request.id,
            });
          }
          return workspaceView(tx, access.workspaceId, access.role);
        },
        { lock: true },
      );
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/members`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(memberList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'members.view', async (tx, access) => {
        const members = await listMembers(tx, access.workspaceId);
        return {
          members: members.map((m) => ({
            userId: m.userId,
            displayName: m.displayName,
            email: m.email,
            role: m.role,
            joinedAt: m.joinedAt.toISOString(),
            isYou: m.userId === access.userId,
          })),
        };
      }),
  );

  // Activity history (1.57), newest first, cursor-paginated by sequence number.
  app.get<{ Params: { workspaceId: string }; Querystring: { before?: string; limit?: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/activity`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        querystring: {
          type: 'object',
          properties: {
            // Query values arrive as text; type coercion is off, so digits are checked here and parsed below.
            before: { type: 'string', pattern: '^[1-9][0-9]{0,14}$' },
            limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' },
          },
          additionalProperties: false,
        },
        response: { 200: json(activityPage), ...errors },
      },
    },
    async (request): Promise<ActivityPage> =>
      tools.inWorkspace(request, request.params.workspaceId, 'activity.view', async (tx, access) => {
        const limit = request.query.limit === undefined ? 50 : Number(request.query.limit);
        const rows = await listActivity(tx, {
          workspaceId: access.workspaceId,
          ...(request.query.before === undefined ? {} : { before: Number(request.query.before) }),
          limit: limit + 1,
        });
        const page = rows.slice(0, limit);
        return {
          entries: page.map((row) => ({
            id: row.id,
            occurredAt: row.occurredAt.toISOString(),
            actor: row.actorName,
            action: row.action,
            // An action from a newer release falls back to its stable code.
            actionLabel: (ACTIVITY_LABELS as Record<string, string | undefined>)[row.action] ?? row.action,
            reason: row.reason,
            subjectType: row.subjectType as ActivitySubject,
            subjectLabel: row.subjectLabel,
            subjectId: row.subjectId,
            correlationId: row.correlationId,
          })),
          nextCursor: rows.length > limit ? (page.at(-1)?.seq ?? null) : null,
        };
      }),
  );
}
