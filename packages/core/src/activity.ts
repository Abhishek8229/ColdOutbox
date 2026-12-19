import { ROLE_LABELS, type Role } from './roles.ts';

/**
 * Activity history vocabulary (1.57). Each important change writes one entry in
 * the same transaction as the change: actor, action, time, reason, affected
 * record and correlation ID. Entries hold names and roles only. Never email
 * addresses, invitation links or tokens, credentials or message content.
 */

export const ACTIVITY_ACTIONS = [
  'workspace.created',
  'workspace.renamed',
  'invitation.created',
  'invitation.revoked',
  'invitation.accepted',
  'invitation.declined',
  'member.role_changed',
  'member.removed',
  'member.left',
  'ownership.transferred',
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export const ACTIVITY_SUBJECTS = ['workspace', 'invitation', 'member'] as const;
export type ActivitySubject = (typeof ACTIVITY_SUBJECTS)[number];

export const ACTIVITY_LABELS: Record<ActivityAction, string> = {
  'workspace.created': 'Workspace created',
  'workspace.renamed': 'Workspace renamed',
  'invitation.created': 'Invitation created',
  'invitation.revoked': 'Invitation withdrawn',
  'invitation.accepted': 'Invitation accepted',
  'invitation.declined': 'Invitation declined',
  'member.role_changed': 'Role changed',
  'member.removed': 'Member removed',
  'member.left': 'Member left',
  'ownership.transferred': 'Ownership transferred',
};

/** Fixed reasons, so no free text from a person or a provider ever reaches the history. */
export const activityReason = {
  workspaceCreatedAtSignIn: () => 'Private workspace created at first sign-in.',
  workspaceCreatedOnRequest: () => 'Private workspace created by its owner.',
  renamed: (from: string, to: string) => `Renamed from "${from}" to "${to}" by an owner.`,
  invited: (role: Role) => `Invited by private link as ${ROLE_LABELS[role]}.`,
  replacedByNewInvitation: () => 'Replaced by a new invitation for the same person.',
  withdrawnByOwner: () => 'Withdrawn by an owner before it was used.',
  accepted: (role: Role) => `Joined as ${ROLE_LABELS[role]} by accepting an invitation.`,
  declined: () => 'The invited person declined.',
  roleChanged: (from: Role, to: Role) => `Changed from ${ROLE_LABELS[from]} to ${ROLE_LABELS[to]} by an owner.`,
  removed: (role: Role) => `Removed by an owner. Previous role: ${ROLE_LABELS[role]}.`,
  left: (role: Role) => `Left the workspace. Previous role: ${ROLE_LABELS[role]}.`,
  transferred: (newRoleForPrevious: Role) =>
    `Ownership handed over. The previous owner is now ${ROLE_LABELS[newRoleForPrevious]}.`,
};
