import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  createInvitationRequest,
  createdInvitation,
  errorBody,
  invitationAccepted,
  invitationDeclined,
  invitationList,
  invitationPreview,
  invitationSecretRequest,
  ownershipTransferRequest,
  roleChangeRequest,
  type Invitation,
  type InvitationPreview,
} from '@coldoutbox/contracts';
import {
  INVITATION_REFUSAL_MESSAGES,
  MAX_PENDING_INVITATIONS,
  MEMBERSHIP_REFUSAL_MESSAGES,
  activityReason,
  decideInvitationResponse,
  decideOwnershipTransfer,
  decideRemoval,
  decideRoleChange,
  defaultWorkspaceName,
  invitationState,
  isPlausibleEmail,
  maskEmail,
  normalizeEmail,
  type InvitationRefusal,
  type MembershipRefusal,
  type Role,
} from '@coldoutbox/core';
import {
  countOwners,
  countPendingInvitations,
  deleteMember,
  ensureOwnWorkspace,
  findMembership,
  getAccount,
  getMember,
  getWorkspaceSummary,
  insertInvitation,
  insertMembership,
  listInvitations,
  loadSession,
  findInvitationByToken,
  lockInvitationByToken,
  lockWorkspace,
  markInvitationAccepted,
  markInvitationDeclined,
  memberWithEmail,
  recordActivity,
  revokeInvitation,
  revokePendingFor,
  rotateSession,
  setDbContext,
  setMemberRole,
  withDbContext,
  type Database,
  type InvitationRow,
  type Transaction,
  type WorkspaceCreatedHook,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { ApiApp } from './app.ts';
import { sessionPayload } from './auth-routes.ts';
import type { ApiConfig } from './config.ts';
import { cookieNames, cookieOptions, newSecret, sha256Hex } from './security.ts';
import { signedOut, workspaceNotFound, type AuthState, type SessionTools } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const noContent = { type: 'null' } as const;
const errors = {
  400: errorSchema,
  401: errorSchema,
  403: errorSchema,
  404: errorSchema,
  409: errorSchema,
  410: errorSchema,
};

const memberParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, userId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'userId'],
} as const;
const invitationParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, invitationId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'invitationId'],
} as const;

function membershipError(reason: MembershipRefusal): AppError {
  const status = reason === 'permission_denied' ? 403 : reason === 'not_a_member' ? 404 : 409;
  return new AppError(reason, MEMBERSHIP_REFUSAL_MESSAGES[reason], status);
}

function invitationError(reason: InvitationRefusal): AppError {
  const status = reason === 'invitation_wrong_account' ? 403 : reason === 'already_member' ? 409 : 410;
  return new AppError(reason, INVITATION_REFUSAL_MESSAGES[reason], status);
}

const invitationNotFound = () =>
  new AppError('invitation_not_found', 'This invitation link is not valid. Check that you copied all of it.', 404);

function invitationView(row: InvitationRow, now: Date): Invitation {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    state: invitationState(row, now),
    invitedBy: row.inviterName,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

async function dbNow(tx: Transaction): Promise<Date> {
  const result = await tx.execute<{ now: Date }>('select now() as now');
  const value = result.rows[0]?.now;
  return value ? new Date(value) : new Date();
}

export interface TeamRouteDeps {
  config: ApiConfig;
  db: Database;
  tools: SessionTools;
  workspaceCreated: (request: FastifyRequest, actorName: string, how: 'sign-in' | 'request') => WorkspaceCreatedHook;
}

export function registerTeamRoutes(app: ApiApp, deps: TeamRouteDeps): void {
  const { config, db, tools } = deps;
  const names = cookieNames(config);
  const idleSeconds = config.SESSION_IDLE_MINUTES * 60;

  const authOf = (request: FastifyRequest): AuthState => {
    if (!request.auth) throw signedOut();
    return request.auth;
  };

  /**
   * Replace the caller's session after a change to their own privileges. The
   * old cookie stops working. Runs inside the change's transaction; the new
   * cookie is sent only after that transaction commits (setRotatedCookie).
   */
  async function rotate(tx: Transaction, auth: AuthState): Promise<string> {
    const token = newSecret();
    const rotated = await rotateSession(tx, {
      userId: auth.session.userId,
      oldTokenHash: auth.tokenHash,
      newTokenHash: sha256Hex(token),
      idleSeconds,
    });
    if (!rotated) throw signedOut();
    return token;
  }

  function setRotatedCookie(reply: FastifyReply, auth: AuthState, token: string): void {
    const remaining = Math.max(1, Math.floor((auth.session.absoluteExpiresAt.getTime() - Date.now()) / 1000));
    reply.setCookie(names.session, token, cookieOptions(config, remaining));
  }

  // -------------------------------------------------------------------------
  // Invitations, owner side
  // -------------------------------------------------------------------------

  app.get<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/invitations`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(invitationList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'members.manage', async (tx, access) => {
        const now = await dbNow(tx);
        const rows = await listInvitations(tx, access.workspaceId);
        return { invitations: rows.map((row) => invitationView(row, now)) };
      }),
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/invitations`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(createInvitationRequest),
        response: { 201: json(createdInvitation), 422: errorSchema, 429: errorSchema, ...errors },
      },
    },
    async (request, reply) => {
      const auth = authOf(request);
      const input = createInvitationRequest.parse(request.body);
      const email = normalizeEmail(input.email);
      if (!isPlausibleEmail(email)) {
        throw new AppError('invalid_email', 'Enter the full email address of the Google account to invite.', 422);
      }
      const secret = newSecret();
      const created = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'members.manage',
        async (tx, access) => {
          if (await memberWithEmail(tx, access.workspaceId, email)) {
            throw new AppError('already_member', 'Someone with this address is already a member.', 409);
          }
          const replaced = await revokePendingFor(tx, {
            workspaceId: access.workspaceId,
            email,
            revokedBy: access.userId,
          });
          if ((await countPendingInvitations(tx, access.workspaceId)) >= MAX_PENDING_INVITATIONS) {
            throw new AppError(
              'too_many_invitations',
              `A workspace can hold ${String(MAX_PENDING_INVITATIONS)} unused invitations. Withdraw some first.`,
              429,
            );
          }
          const summary = await getWorkspaceSummary(tx, access.workspaceId);
          if (!summary) throw workspaceNotFound();
          for (const id of replaced) {
            await recordActivity(tx, {
              workspaceId: access.workspaceId,
              actorUserId: access.userId,
              actorName: auth.session.displayName,
              action: 'invitation.revoked',
              reason: activityReason.replacedByNewInvitation(),
              subjectType: 'invitation',
              subjectId: id,
              subjectLabel: 'Invitation',
              correlationId: request.id,
            });
          }
          const row = await insertInvitation(tx, {
            workspaceId: access.workspaceId,
            email,
            role: input.role,
            tokenHash: sha256Hex(secret),
            workspaceName: summary.name,
            inviterName: auth.session.displayName,
            createdBy: access.userId,
            ttlHours: config.INVITATION_TTL_HOURS,
          });
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: auth.session.displayName,
            action: 'invitation.created',
            reason: activityReason.invited(input.role),
            subjectType: 'invitation',
            subjectId: row.id,
            subjectLabel: `Invitation (${input.role})`,
            details: { role: input.role },
            correlationId: request.id,
          });
          return invitationView(row, await dbNow(tx));
        },
        { lock: true },
      );
      request.log.info({ workspaceId: request.params.workspaceId, invitationId: created.id }, 'invitation created');
      return reply.status(201).send({ invitation: created, secret });
    },
  );

  app.delete<{ Params: { workspaceId: string; invitationId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/invitations/:invitationId`,
    { preHandler: tools.requireSession, schema: { params: invitationParams, response: { 204: noContent, ...errors } } },
    async (request, reply) => {
      const auth = authOf(request);
      await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'members.manage',
        async (tx, access) => {
          const result = await revokeInvitation(tx, {
            workspaceId: access.workspaceId,
            invitationId: request.params.invitationId,
            revokedBy: access.userId,
          });
          if (!result) throw new AppError('invitation_not_found', 'This invitation does not exist.', 404);
          if (!result.changed) {
            throw new AppError('invitation_not_pending', 'This invitation was already used or withdrawn.', 409);
          }
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: auth.session.displayName,
            action: 'invitation.revoked',
            reason: activityReason.withdrawnByOwner(),
            subjectType: 'invitation',
            subjectId: result.row.id,
            subjectLabel: `Invitation (${result.row.role})`,
            correlationId: request.id,
          });
        },
        { lock: true },
      );
      return reply.status(204).send();
    },
  );

  // -------------------------------------------------------------------------
  // Invitations, invited person's side. The secret travels in the body only.
  // -------------------------------------------------------------------------

  /**
   * Open the invitation by its secret, with the caller's account facts. With
   * `lock`, the workspace is locked before the invitation (the same order as
   * withdrawing and re-inviting) and the workspace context is set: the secret
   * is what entitles a non-member to join this one workspace.
   */
  async function withInvitation<T>(
    auth: AuthState,
    secret: string,
    options: { lock: boolean },
    fn: (
      tx: Transaction,
      invitation: InvitationRow,
      account: { email: string; displayName: string; provisioned: boolean },
      isMember: boolean,
      now: Date,
    ) => Promise<T>,
  ): Promise<T> {
    const userId = auth.session.userId;
    const tokenHash = sha256Hex(secret);
    return withDbContext(db, { userId, invitationTokenHash: tokenHash }, async (tx) => {
      const found = await findInvitationByToken(tx, tokenHash);
      if (!found) throw invitationNotFound();
      let invitation = found;
      if (options.lock) {
        await setDbContext(tx, { workspaceId: found.workspaceId });
        if (!(await lockWorkspace(tx, found.workspaceId))) throw invitationNotFound();
        const locked = await lockInvitationByToken(tx, tokenHash);
        if (!locked) throw invitationNotFound();
        invitation = locked;
      }
      const account = await getAccount(tx, userId);
      if (!account) throw signedOut();
      const isMember = (await findMembership(tx, invitation.workspaceId, userId)) !== null;
      return fn(tx, invitation, account, isMember, await dbNow(tx));
    });
  }

  const tokenLimit = { rateLimit: { max: config.AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: 60_000 } };

  app.post(
    `${API_PREFIX}/invitations/preview`,
    {
      config: tokenLimit,
      preHandler: tools.requireSession,
      schema: { body: jsonInput(invitationSecretRequest), response: { 200: json(invitationPreview), ...errors } },
    },
    async (request): Promise<InvitationPreview> => {
      const { secret } = invitationSecretRequest.parse(request.body);
      return withInvitation(authOf(request), secret, { lock: false }, (_tx, invitation, account, isMember, now) =>
        Promise.resolve({
          workspaceName: invitation.workspaceName,
          invitedBy: invitation.inviterName,
          role: invitation.role,
          state: invitationState(invitation, now),
          expiresAt: invitation.expiresAt.toISOString(),
          intendedFor: maskEmail(invitation.email),
          forThisAccount: normalizeEmail(account.email) === invitation.email,
          alreadyMember: isMember,
        }),
      );
    },
  );

  app.post(
    `${API_PREFIX}/invitations/accept`,
    {
      config: tokenLimit,
      preHandler: tools.requireSession,
      schema: { body: jsonInput(invitationSecretRequest), response: { 200: json(invitationAccepted), ...errors } },
    },
    async (request, reply) => {
      const auth = authOf(request);
      const { secret } = invitationSecretRequest.parse(request.body);
      const { workspaceId, token } = await withInvitation(
        auth,
        secret,
        { lock: true },
        async (tx, invitation, account, isMember, now) => {
          const decision = decideInvitationResponse(invitation, { email: account.email, isMember }, now);
          if (!decision.allowed) throw invitationError(decision.reason);
          await insertMembership(tx, {
            workspaceId: invitation.workspaceId,
            userId: auth.session.userId,
            role: invitation.role,
          });
          await markInvitationAccepted(tx, invitation.id, auth.session.userId);
          await recordActivity(tx, {
            workspaceId: invitation.workspaceId,
            actorUserId: auth.session.userId,
            actorName: account.displayName,
            action: 'invitation.accepted',
            reason: activityReason.accepted(invitation.role),
            subjectType: 'member',
            subjectId: auth.session.userId,
            subjectLabel: account.displayName,
            details: { role: invitation.role, invitationId: invitation.id },
            correlationId: request.id,
          });
          // New privileges, new session.
          const newToken = await rotate(tx, auth);
          return { workspaceId: invitation.workspaceId, token: newToken };
        },
      );
      setRotatedCookie(reply, auth, token);
      request.log.info({ workspaceId, userId: auth.session.userId }, 'invitation accepted');
      const loaded = await loadSession(db, sha256Hex(token), { idleSeconds, touchAfterSeconds: 60 });
      if (loaded.status !== 'active') throw signedOut();
      return { workspaceId, session: await sessionPayload(db, { token, session: loaded.session }) };
    },
  );

  app.post(
    `${API_PREFIX}/invitations/decline`,
    {
      config: tokenLimit,
      preHandler: tools.requireSession,
      schema: { body: jsonInput(invitationSecretRequest), response: { 200: json(invitationDeclined), ...errors } },
    },
    async (request) => {
      const auth = authOf(request);
      const { secret } = invitationSecretRequest.parse(request.body);
      const provisioned = await withInvitation(
        auth,
        secret,
        { lock: true },
        async (tx, invitation, account, isMember, now) => {
          const decision = decideInvitationResponse(invitation, { email: account.email, isMember }, now);
          if (!decision.allowed) throw invitationError(decision.reason);
          await markInvitationDeclined(tx, invitation.id);
          await recordActivity(tx, {
            workspaceId: invitation.workspaceId,
            actorUserId: auth.session.userId,
            actorName: account.displayName,
            action: 'invitation.declined',
            reason: activityReason.declined(),
            subjectType: 'invitation',
            subjectId: invitation.id,
            subjectLabel: `Invitation (${invitation.role})`,
            correlationId: request.id,
          });
          return account.provisioned;
        },
      );
      // A new account that declined still gets its own private workspace.
      if (provisioned) return { workspaceId: null };
      const result = await ensureOwnWorkspace(
        db,
        { userId: auth.session.userId, name: defaultWorkspaceName({ name: auth.session.displayName }) },
        deps.workspaceCreated(request, auth.session.displayName, 'request'),
      );
      return { workspaceId: result.workspaceId };
    },
  );

  // -------------------------------------------------------------------------
  // Members
  // -------------------------------------------------------------------------

  app.patch<{ Params: { workspaceId: string; userId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/members/:userId`,
    {
      preHandler: tools.requireSession,
      schema: { params: memberParams, body: jsonInput(roleChangeRequest), response: { 204: noContent, ...errors } },
    },
    async (request, reply) => {
      const auth = authOf(request);
      const { role } = roleChangeRequest.parse(request.body);
      const rotated = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'members.manage',
        async (tx, access) => {
          const target = await getMember(tx, access.workspaceId, request.params.userId);
          const decision = decideRoleChange({ userId: access.userId, role: access.role }, target, role, {
            ownerCount: await countOwners(tx, access.workspaceId),
          });
          if (!decision.allowed) throw membershipError(decision.reason);
          if (!target) throw membershipError('not_a_member');
          await setMemberRole(tx, { workspaceId: access.workspaceId, userId: target.userId, role });
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: auth.session.displayName,
            action: 'member.role_changed',
            reason: activityReason.roleChanged(target.role, role),
            subjectType: 'member',
            subjectId: target.userId,
            subjectLabel: target.displayName,
            details: { from: target.role, to: role },
            correlationId: request.id,
          });
          return target.userId === access.userId ? rotate(tx, auth) : null;
        },
        { lock: true },
      );
      if (rotated) setRotatedCookie(reply, auth, rotated);
      return reply.status(204).send();
    },
  );

  app.delete<{ Params: { workspaceId: string; userId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/members/:userId`,
    { preHandler: tools.requireSession, schema: { params: memberParams, response: { 204: noContent, ...errors } } },
    async (request, reply) => {
      const auth = authOf(request);
      await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'workspace.view',
        async (tx, access) => {
          const target = await getMember(tx, access.workspaceId, request.params.userId);
          const decision = decideRemoval({ userId: access.userId, role: access.role }, target, {
            ownerCount: await countOwners(tx, access.workspaceId),
          });
          if (!decision.allowed) throw membershipError(decision.reason);
          if (!target) throw membershipError('not_a_member');
          const leaving = target.userId === access.userId;
          await deleteMember(tx, { workspaceId: access.workspaceId, userId: target.userId });
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: auth.session.displayName,
            action: leaving ? 'member.left' : 'member.removed',
            reason: leaving ? activityReason.left(target.role) : activityReason.removed(target.role),
            subjectType: 'member',
            subjectId: target.userId,
            subjectLabel: target.displayName,
            details: { role: target.role },
            correlationId: request.id,
          });
        },
        { lock: true },
      );
      return reply.status(204).send();
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/ownership-transfer`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(ownershipTransferRequest),
        response: { 204: noContent, ...errors },
      },
    },
    async (request, reply) => {
      const auth = authOf(request);
      const input = ownershipTransferRequest.parse(request.body);
      const rotated = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'ownership.transfer',
        async (tx, access) => {
          const target = await getMember(tx, access.workspaceId, input.userId);
          const newRole: Role = input.newRole;
          const decision = decideOwnershipTransfer({ userId: access.userId, role: access.role }, target, newRole);
          if (!decision.allowed) throw membershipError(decision.reason);
          if (!target) throw membershipError('not_a_member');
          await setMemberRole(tx, { workspaceId: access.workspaceId, userId: target.userId, role: 'owner' });
          await setMemberRole(tx, { workspaceId: access.workspaceId, userId: access.userId, role: newRole });
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: auth.session.displayName,
            action: 'ownership.transferred',
            reason: activityReason.transferred(newRole),
            subjectType: 'member',
            subjectId: target.userId,
            subjectLabel: target.displayName,
            details: { from: target.role, to: 'owner', previousOwnerRole: newRole },
            correlationId: request.id,
          });
          return rotate(tx, auth);
        },
        { lock: true },
      );
      setRotatedCookie(reply, auth, rotated);
      return reply.status(204).send();
    },
  );
}
