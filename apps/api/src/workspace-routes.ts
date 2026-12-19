import type { ApiApp } from './app.ts';
import { z } from 'zod';
import { API_PREFIX, errorBody, memberList, workspaceDetail, type WorkspaceDetail } from '@coldoutbox/contracts';
import { permissionsFor } from '@coldoutbox/core';
import { getWorkspaceSummary, listMembers } from '@coldoutbox/db';
import { workspaceNotFound, type SessionTools } from './session.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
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
      tools.inWorkspace(request, request.params.workspaceId, 'workspace.view', async (tx, access) => {
        const summary = await getWorkspaceSummary(tx, access.workspaceId);
        if (!summary) throw workspaceNotFound();
        return {
          id: summary.id,
          name: summary.name,
          createdAt: summary.createdAt.toISOString(),
          memberCount: summary.memberCount,
          role: access.role,
          permissions: permissionsFor(access.role),
        };
      }),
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
}
