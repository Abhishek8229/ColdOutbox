import { z } from 'zod';
import { ACTIVITY_SUBJECTS, ALL_PERMISSIONS, ROLES, type Permission } from '@coldoutbox/core';

/**
 * S01 contracts: sign-in, sessions and workspaces. Responses never contain
 * credentials, cookies or invitation tokens, except the one-time invitation
 * link returned to the owner who created it.
 */

const isoDateTime = z.iso.datetime({ offset: true });

export const role = z.enum(ROLES);
export const permission = z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]]);

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

/** The public settings the browser needs: the sign-in client ID and how to reach the operator. */
export const authConfig = z.object({
  signIn: z.enum(['available', 'not_configured', 'misconfigured']),
  googleClientId: z.string().nullable(),
  /** OPERATOR_CONTACT, the address the operator publishes, or null when none is set. */
  operatorContact: z.string().nullable(),
});
export type AuthConfig = z.infer<typeof authConfig>;

export const loginAttempt = z.object({
  nonce: z.string(),
  expiresAt: isoDateTime,
});
export type LoginAttempt = z.infer<typeof loginAttempt>;

export const googleSignInRequest = z.object({
  /** The ID token from Google Identity Services' callback. */
  credential: z.string().min(1).max(4096),
  /** Started from an invitation link: do not create a private workspace yet. */
  deferWorkspace: z.boolean().default(false),
});
export type GoogleSignInRequest = z.input<typeof googleSignInRequest>;

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export const workspaceMembership = z.object({
  id: z.uuid(),
  name: z.string(),
  role,
});
export type WorkspaceMembership = z.infer<typeof workspaceMembership>;

export const session = z.object({
  user: z.object({ id: z.uuid(), displayName: z.string(), email: z.string() }),
  /** Send back in the x-csrf-token header on every change. Kept in memory only. */
  csrfToken: z.string(),
  workspaces: z.array(workspaceMembership),
  /** The workspace to open: the last one used if still a member, otherwise the first. */
  activeWorkspaceId: z.uuid().nullable(),
  /** False for a new account that signed in from an invitation and has not accepted or declined yet. */
  provisioned: z.boolean(),
  idleExpiresAt: isoDateTime,
  absoluteExpiresAt: isoDateTime,
});
export type Session = z.infer<typeof session>;

/** GET /session always answers 200, so a signed-out visit causes no failed request in the browser. */
export const sessionStatus = z.object({
  session: session.nullable(),
  /**
   * Why there is no session: never signed in (or signed out), expired, or replaced by a newer session in
   * this browser (rotation). After `session_replaced` the browser should simply ask again.
   */
  signedOutReason: z.enum(['signed_out', 'session_expired', 'session_replaced']).nullable(),
});
export type SessionStatus = z.infer<typeof sessionStatus>;

export const activeWorkspaceRequest = z.object({ workspaceId: z.uuid() });

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export const workspaceDetail = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: isoDateTime,
  memberCount: z.number().int().nonnegative(),
  role,
  permissions: z.array(permission),
});
export type WorkspaceDetail = z.infer<typeof workspaceDetail>;

export const member = z.object({
  userId: z.uuid(),
  displayName: z.string(),
  email: z.string(),
  role,
  joinedAt: isoDateTime,
  isYou: z.boolean(),
});
export type Member = z.infer<typeof member>;

export const memberList = z.object({ members: z.array(member) });
export type MemberList = z.infer<typeof memberList>;

export const createdWorkspace = z.object({ workspaceId: z.uuid() });

// ---------------------------------------------------------------------------
// Team: invitations, roles, removal and ownership
// ---------------------------------------------------------------------------

export const invitableRole = z.enum(['operator', 'reviewer', 'viewer']);
export const invitationState = z.enum(['pending', 'accepted', 'declined', 'revoked', 'expired']);

/** An invitation as its workspace's owners see it. Never includes the link or its secret. */
export const invitation = z.object({
  id: z.uuid(),
  email: z.string(),
  role: invitableRole,
  state: invitationState,
  invitedBy: z.string(),
  createdAt: isoDateTime,
  expiresAt: isoDateTime,
});
export type Invitation = z.infer<typeof invitation>;

export const invitationList = z.object({ invitations: z.array(invitation) });

export const createInvitationRequest = z.object({
  email: z.string().trim().min(3).max(254),
  role: invitableRole,
});
export type CreateInvitationRequest = z.input<typeof createInvitationRequest>;

/**
 * Returned once, to the owner who created the invitation. The secret goes into
 * the link's fragment (/invite#...), which browsers never send to servers.
 */
export const createdInvitation = z.object({ invitation, secret: z.string() });
export type CreatedInvitation = z.infer<typeof createdInvitation>;

/** The invited person sends the secret from the link in the body, never in a URL. */
export const invitationSecretRequest = z.object({ secret: z.string().min(43).max(43) });

/** What the invited person may see before choosing. */
export const invitationPreview = z.object({
  workspaceName: z.string(),
  invitedBy: z.string(),
  role: invitableRole,
  state: invitationState,
  expiresAt: isoDateTime,
  /** The intended address, masked (j•••@example.com). */
  intendedFor: z.string(),
  forThisAccount: z.boolean(),
  alreadyMember: z.boolean(),
});
export type InvitationPreview = z.infer<typeof invitationPreview>;

export const invitationAccepted = z.object({ workspaceId: z.uuid(), session });
export const invitationDeclined = z.object({ workspaceId: z.uuid().nullable() });

export const roleChangeRequest = z.object({ role });
export const ownershipTransferRequest = z.object({
  userId: z.uuid(),
  /** Your role after the hand-over. */
  newRole: z.enum(['operator', 'reviewer', 'viewer']),
});

// ---------------------------------------------------------------------------
// Activity history
// ---------------------------------------------------------------------------

export const activityEntry = z.object({
  id: z.uuid(),
  occurredAt: isoDateTime,
  actor: z.string(),
  action: z.string(),
  actionLabel: z.string(),
  reason: z.string(),
  subjectType: z.enum(ACTIVITY_SUBJECTS),
  subjectLabel: z.string(),
  subjectId: z.uuid(),
  correlationId: z.string(),
});
export type ActivityEntry = z.infer<typeof activityEntry>;

export const activityPage = z.object({
  entries: z.array(activityEntry),
  /** Pass as `before` for the next, older page. Null when there is nothing older. */
  nextCursor: z.number().int().positive().nullable(),
});
export type ActivityPage = z.infer<typeof activityPage>;

/** The server trims and checks the name (1 to 80 characters after tidying spaces). */
export const renameWorkspaceRequest = z.object({ name: z.string().max(500) });
export type RenameWorkspaceRequest = z.infer<typeof renameWorkspaceRequest>;
