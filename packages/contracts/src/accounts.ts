import { z } from 'zod';
import { ALL_PERMISSIONS, ROLES, type Permission } from '@coldoutbox/core';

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

/** The narrow runtime setting the browser needs: only the public client ID, when sign-in is configured. */
export const authConfig = z.object({
  signIn: z.enum(['available', 'not_configured', 'misconfigured']),
  googleClientId: z.string().nullable(),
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
  /** Why there is no session: never signed in (or signed out), or the session expired. */
  signedOutReason: z.enum(['signed_out', 'session_expired']).nullable(),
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
