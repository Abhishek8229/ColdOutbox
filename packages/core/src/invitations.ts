import { sameEmail } from './identity.ts';

/**
 * Invitations by private link. An invitation is for one verified address and
 * one role, works once, expires, and can be revoked. Membership is never
 * granted from an email domain.
 */

export const INVITATION_STATES = ['pending', 'accepted', 'declined', 'revoked', 'expired'] as const;
export type InvitationState = (typeof INVITATION_STATES)[number];

export interface InvitationFacts {
  acceptedAt: Date | null;
  declinedAt: Date | null;
  revokedAt: Date | null;
  expiresAt: Date;
}

export function invitationState(invitation: InvitationFacts, now: Date): InvitationState {
  if (invitation.acceptedAt) return 'accepted';
  if (invitation.declinedAt) return 'declined';
  if (invitation.revokedAt) return 'revoked';
  return invitation.expiresAt.getTime() <= now.getTime() ? 'expired' : 'pending';
}

export type InvitationRefusal =
  'invitation_expired' | 'invitation_used' | 'invitation_revoked' | 'invitation_wrong_account' | 'already_member';

export type InvitationDecision = { allowed: true } | { allowed: false; reason: InvitationRefusal };

/** May this signed-in account accept (or decline) the invitation now? */
export function decideInvitationResponse(
  invitation: InvitationFacts & { email: string },
  account: { email: string; isMember: boolean },
  now: Date,
): InvitationDecision {
  const state = invitationState(invitation, now);
  if (state === 'accepted' || state === 'declined') return { allowed: false, reason: 'invitation_used' };
  if (state === 'revoked') return { allowed: false, reason: 'invitation_revoked' };
  if (state === 'expired') return { allowed: false, reason: 'invitation_expired' };
  if (!sameEmail(invitation.email, account.email)) return { allowed: false, reason: 'invitation_wrong_account' };
  if (account.isMember) return { allowed: false, reason: 'already_member' };
  return { allowed: true };
}

export const INVITATION_REFUSAL_MESSAGES: Record<InvitationRefusal, string> = {
  invitation_expired: 'This invitation has expired. Ask the workspace owner for a new link.',
  invitation_used: 'This invitation has already been used. Ask the workspace owner for a new link if you need one.',
  invitation_revoked: 'This invitation was withdrawn by the workspace owner.',
  invitation_wrong_account:
    'This invitation is for a different Google account. Sign out, then sign in with the account it was sent to.',
  already_member: 'You are already a member of this workspace.',
};

/** Default and maximum lifetime of an invitation link. */
export const INVITATION_DEFAULT_HOURS = 168;
/** Pending invitations one workspace may hold at once. */
export const MAX_PENDING_INVITATIONS = 50;
